import {
  commandOutput,
  pkgSpec,
  REPO_ROOT,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { readSnapshot, withOutputLocks, type Snapshot } from '@ashfox/asset-build';
import { acquireWriterLock } from '../../../../packages/asset-build/src/node/outputLock';

const failureCode = (res: { stdout: string }): string =>
  JSON.parse(res.stdout).diagnostics[0]!.code;
const deadPid = (): number =>
  Number(
    spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
      encoding: 'utf8',
    }).stdout,
  );
const assertLocked = (dir: string) =>
  assert.throws(() => acquireWriterLock(dir), { code: 'output.locked' });

const assertWriteRollback = (dir: string, failAt: (file: string) => boolean) => {
  const write = fs.writeFileSync;
  const fault = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    if (typeof args[0] === 'string' && failAt(args[0])) {
      write(args[0], 'partial owner record', { flag: 'wx' });
      throw new Error('injected owner write failure');
    }
    write(...args);
  });
  try {
    assert.throws(() => acquireWriterLock(dir), /injected owner write failure/);
  } finally {
    fault.mock.restore();
  }
};

const exerciseLockLifecycleAndRaces = (build: string): void => {
  const lock = path.join(build, '.writer');
  const mutex = path.join(build, '.writer-transition');
  const ownerFile = path.join(lock, 'owner.json');
  const pointer = path.join(build, 'current.json');
  const before = fs.readFileSync(pointer, 'utf8');
  const entries = fs.readdirSync(build).sort();
  const noResidue = () => {
    assert.deepEqual(fs.readdirSync(build).sort(), entries);
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
  };

  // Partial owner write rollback + stale recovery rollback + contending writer at commit point.
  assertWriteRollback(build, (f) => path.basename(f) === 'owner.json');
  noResidue();
  const stale = JSON.stringify({
    pid: deadPid(),
    host: os.hostname(),
    token: 'faulted',
  });
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerFile, stale);
  assertWriteRollback(build, (f) => path.dirname(f) === build);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), stale);
  const rename = fs.renameSync;
  const commitFail = mock.method(fs, 'renameSync', (s: fs.PathLike, t: fs.PathLike) => {
    if (t === ownerFile) throw new Error('injected recovery commit failure');
    rename(s, t);
  });
  try {
    assert.throws(() => acquireWriterLock(build), /injected recovery commit failure/);
    assert.equal(fs.readFileSync(ownerFile, 'utf8'), stale);
  } finally {
    commitFail.mock.restore();
  }
  let raced = false;
  const contend = mock.method(fs, 'renameSync', (s: fs.PathLike, t: fs.PathLike) => {
    if (t === ownerFile) {
      raced = true;
      assertLocked(build);
    }
    rename(s, t);
  });
  try {
    const release = acquireWriterLock(build);
    assert.ok(raced);
    assertLocked(build);
    release();
  } finally {
    contend.mock.restore();
  }
  noResidue();

  // Transition retirement failure & stale-owner cleanup failure preserve committed ownership.
  let failed = false;
  const retireSpy = mock.method(fs, 'renameSync', (s: fs.PathLike, t: fs.PathLike) => {
    if (s === mutex) {
      failed = true;
      throw new Error('injected transition retirement failure');
    }
    rename(s, t);
  });
  let rel: (() => void) | undefined;
  try {
    rel = acquireWriterLock(build);
    assert.ok(failed && fs.existsSync(mutex));
  } finally {
    retireSpy.mock.restore();
  }
  assertLocked(build);
  rel();
  noResidue();

  // Token-checked release, ownerless lock age threshold, and remote host refusal.
  const prev = acquireWriterLock(build);
  fs.rmSync(lock, { recursive: true });
  const curr = acquireWriterLock(build);
  const rec = fs.readFileSync(ownerFile, 'utf8');
  prev();
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), rec);
  curr();
  noResidue();
  fs.mkdirSync(lock);
  assertLocked(build);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  acquireWriterLock(build)();
  fs.mkdirSync(lock);
  fs.writeFileSync(
    ownerFile,
    JSON.stringify({
      pid: deadPid(),
      host: 'other-host.invalid',
      token: 'remote',
    }),
  );
  assertLocked(build);
  fs.rmSync(lock, { recursive: true });
  noResidue();

  // Competing transition reclaimer race.
  const token = 'a'.repeat(32);
  const marker = path.join(mutex, `owner-${token}.json`);
  fs.mkdirSync(mutex);
  fs.writeFileSync(marker, JSON.stringify({ pid: deadPid(), host: os.hostname(), token }));
  const unlink = fs.unlinkSync;
  let winner: (() => void) | undefined;
  let entered = false;
  const unlinkSpy = mock.method(fs, 'unlinkSync', (f: fs.PathLike) => {
    if (f === marker && !entered) {
      entered = true;
      winner = acquireWriterLock(build);
    }
    unlink(f);
  });
  try {
    assertLocked(build);
    assert.ok(winner);
  } finally {
    unlinkSpy.mock.restore();
    winner?.();
  }
  noResidue();
};

const exerciseOutputLocksAndRetirement = async (base: Snapshot): Promise<void> => {
  const dirs = ['dist/locks-a', 'dist/locks-b', 'dist/locks-c'];
  const snapshot: Snapshot = {
    ...base,
    config: {
      ...base.config,
      build: { directory: dirs[0]! },
      exports: dirs
        .slice(1)
        .reverse()
        .map((directory, i) => ({
          name: `mirror-${i}`,
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory,
        })),
    },
  };
  const outputs = dirs.map((d) => path.join(snapshot.root, d));
  const assertReleased = () =>
    outputs.forEach((o) => assert.deepEqual(fs.readdirSync(o), ['owner.json'], o));

  // Competing live transition in last-acquired dir cannot block release.
  const mutex = path.join(outputs[2]!, '.writer-transition');
  const marker = path.join(mutex, `owner-${'b'.repeat(32)}.json`);
  const record = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    token: 'b'.repeat(32),
  });
  assert.equal(
    await withOutputLocks(snapshot, async () => {
      fs.mkdirSync(mutex);
      fs.writeFileSync(marker, record);
      assertLocked(outputs[2]!);
      return 'published';
    }),
    'published',
  );
  assert.equal(fs.readFileSync(marker, 'utf8'), record);
  fs.rmSync(mutex, { recursive: true });
  assertReleased();

  // Multi-directory release errors aggregate with primary error and still release all locks.
  const failures = [new Error('release c failed'), new Error('release b failed')];
  const injected: Error[] = [];
  const rename = fs.renameSync;
  const rm = fs.rmSync;
  const retireSpy = mock.method(fs, 'renameSync', (s: fs.PathLike, t: fs.PathLike) => {
    if (s === path.join(outputs[2]!, '.writer') && !injected.includes(failures[0]!)) {
      injected.push(failures[0]!);
      throw failures[0];
    }
    rename(s, t);
  });
  const rmSpy = mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    const [f] = args;
    if (
      typeof f === 'string' &&
      path.basename(f).startsWith('.writer-stage-') &&
      path.dirname(f) === outputs[1] &&
      !injected.includes(failures[1]!) &&
      fs.existsSync(path.join(f, 'owner.json'))
    ) {
      injected.push(failures[1]!);
      throw failures[1];
    }
    rm(...args);
  });
  const primary = new Error('publication failed');
  try {
    await assert.rejects(
      withOutputLocks(snapshot, async () => {
        throw primary;
      }),
      (err: unknown) =>
        err instanceof AggregateError && err.errors.length === 3 && err.errors[0] === primary,
    );
    assertReleased();
  } finally {
    retireSpy.mock.restore();
    rmSpy.mock.restore();
  }

  // Persistent retirement failure on normal release & rollback recovers on next lock acquisition.
  const last = outputs.at(-1)!;
  const writer = path.join(last, '.writer');
  const transition = path.join(last, '.writer-transition');
  for (const rollback of [false, true]) {
    const fault = mock.method(fs, 'renameSync', (s: fs.PathLike, t: fs.PathLike) => {
      if (rollback && t === writer) throw new Error('injected acquisition failure');
      if (s === writer || s === transition) throw new Error('persistent retirement failure');
      rename(s, t);
    });
    try {
      await assert.rejects(
        withOutputLocks(snapshot, async () => {}),
        AggregateError,
      );
      assert.ok(fs.existsSync(transition));
    } finally {
      fault.mock.restore();
    }
    await withOutputLocks(snapshot, async () => assertLocked(last));
    assertReleased();
  }
};

void withTempDir('ashfox-output-integrity-', async (temp) => {
  const ws = path.join(temp, 'ws');
  const cfg = writeWorkspace(ws, {
    name: 'output_integrity',
    packages: [
      pkgSpec({
        name: 'models',
        root: 'assets/models',
        entries: ['tideline_heron'],
      }),
    ],
    showcaseCopies: ['models/tideline_heron.ashfox'],
  });
  const build = path.join(ws, 'dist/build');
  const listing = (d: string) => (fs.existsSync(d) ? fs.readdirSync(d).sort() : []);

  // SDK narrowing & retirement + domain-separated bundle hash + pointer version check.
  assert.equal((await commandOutput(['build', cfg, '--json', '--sdk', 'three,unity'])).status, 0);
  assert.ok(listing(path.join(build, 'sdk')).includes('AshfoxRuntime.cs'));
  assert.equal((await commandOutput(['build', cfg, '--json', '--sdk', 'three'])).status, 0);
  assert.deepEqual(listing(path.join(build, 'sdk')), ['ashfox-three.ts']);
  assert.equal((await commandOutput(['build', cfg, '--json'])).status, 0);
  assert.equal(fs.existsSync(path.join(build, 'sdk')), false);

  const pointerPath = path.join(build, 'current.json');
  const pointerText = fs.readFileSync(pointerPath, 'utf8');
  const current = JSON.parse(pointerText);
  const receiptText = fs.readFileSync(
    path.join(build, 'bundles', current.bundleHash, 'receipt.json'),
    'utf8',
  );
  assert.equal(
    current.bundleHash,
    createHash('sha256').update(`ashfox-bundle:1\n${receiptText}`).digest('hex'),
  );
  assert.equal((await commandOutput(['check', build, '--json'])).status, 0);
  fs.writeFileSync(pointerPath, pointerText.replace('"version":1', '"version":2'));
  assert.notEqual((await commandOutput(['check', build, '--json'])).status, 0);
  fs.writeFileSync(pointerPath, pointerText);

  // Dead PID lock reclaimed; live PID lock refused.
  const lock = path.join(build, '.writer');
  fs.mkdirSync(lock);
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: deadPid(), host: os.hostname(), token: 'crashed' }),
  );
  assert.equal((await commandOutput(['build', cfg, '--json'])).status, 0);
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live' }),
  );
  const locked = await commandOutput(['build', cfg, '--json']);
  assert.equal(failureCode(locked), 'output.locked');
  fs.rmSync(lock, { recursive: true });

  exerciseLockLifecycleAndRaces(build);
  await exerciseOutputLocksAndRetirement(readSnapshot(cfg));

  // Metadata index stays bounded and ASHFOX_CACHE_BUDGET_MB=0 prunes cache.
  const cache = path.join(ws, '.ashfox-cache');
  const metaSize = () =>
    Object.keys(
      JSON.parse(
        fs.readFileSync(
          path.join(
            cache,
            fs.readdirSync(cache).find((n) => /^meta-[0-9a-f]+\.json$/.test(n))!,
          ),
          'utf8',
        ),
      ),
    ).length;
  const sizeBefore = metaSize();
  fs.appendFileSync(path.join(ws, 'assets/models/tideline_heron.ashfox'), '\n');
  assert.equal((await commandOutput(['check', cfg, '--json'])).status, 0);
  assert.equal(metaSize(), sizeBefore);
  assert.equal(
    (
      await commandOutput(['check', cfg, '--json'], {
        env: { ...process.env, ASHFOX_CACHE_BUDGET_MB: '0' },
      })
    ).status,
    0,
  );
  assert.deepEqual(
    fs.readdirSync(cache).filter((n) => /\.(json|bin)$/.test(n)),
    [],
  );

  // Two standalone sources declaring one asset id cannot share dist/<id> (output.collision).
  const solo = path.join(temp, 'solo/assets/models');
  fs.mkdirSync(solo, { recursive: true });
  const first = path.join(solo, 'tideline_heron.ashfox');
  const copy = path.join(solo, 'tideline_heron_copy.ashfox');
  fs.copyFileSync(path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'), first);
  fs.copyFileSync(first, copy);
  assert.equal((await commandOutput(['build', first, '--json'])).status, 0);
  const soloPtr = path.join(temp, 'solo/assets/dist/tideline_heron/build/current.json');
  const beforePtr = fs.readFileSync(soloPtr, 'utf8');
  const clash = await commandOutput(['build', copy, '--json']);
  assert.equal(failureCode(clash), 'output.collision');
  assert.equal(fs.readFileSync(soloPtr, 'utf8'), beforePtr);
  console.log('build output integrity: generated dirs, writer lock, cache bounds, ownership ok');
}).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
