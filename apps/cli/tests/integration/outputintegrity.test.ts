import { commandOutput, pkgSpec, REPO_ROOT } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { readSnapshot, withOutputLocks, type Snapshot } from '@ashfox/asset-build';
import { acquireWriterLock } from '../../../../packages/asset-build/src/node/outputLock';

const exercisePendingRetirement = async (
  snapshot: Snapshot,
  outputs: readonly string[],
): Promise<void> => {
  const last = outputs.at(-1)!;
  const writer = path.join(last, '.writer');
  const transition = path.join(last, '.writer-transition');
  const rename = fs.renameSync;
  for (const rollback of [false, true]) {
    const attempts = { writer: 0, transition: 0 };
    const fault = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
      if (rollback && target === writer) throw new Error('injected writer acquisition failure');
      if (source === writer) {
        attempts.writer++;
        throw new Error('persistent writer retirement failure');
      }
      if (source === transition) {
        attempts.transition++;
        throw new Error('persistent transition retirement failure');
      }
      rename(source, target);
    });
    let acted = false;
    try {
      await assert.rejects(
        withOutputLocks(snapshot, async () => {
          acted = true;
          for (const output of outputs) assert.ok(fs.existsSync(path.join(output, '.writer')));
        }),
        AggregateError,
      );
      assert.equal(acted, !rollback);
      assert.deepEqual(
        attempts,
        rollback ? { writer: 0, transition: 2 } : { writer: 2, transition: 4 },
      );
      assert.equal(fs.existsSync(writer), !rollback);
      assert.ok(fs.existsSync(transition));
      for (const output of outputs.slice(0, -1)) {
        assert.deepEqual(fs.readdirSync(output), ['owner.json'], output);
      }
    } finally {
      fault.mock.restore();
    }
    await withOutputLocks(snapshot, async () => {
      for (const output of outputs) assert.ok(fs.existsSync(path.join(output, '.writer')));
      assert.throws(() => acquireWriterLock(last), { code: 'output.locked' });
    });
    for (const output of outputs) assert.deepEqual(fs.readdirSync(output), ['owner.json'], output);
  }
};
const failureCode = (result: Pick<Awaited<ReturnType<typeof commandOutput>>, 'stdout'>): string =>
  (JSON.parse(result.stdout) as { diagnostics: { code: string }[] }).diagnostics[0]!.code;

const workspace = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'output_integrity',
    packages: [pkgSpec({ name: 'models', root: 'assets/models', entries: ['tideline_heron'] })],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });

const deadPid = (): number => {
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], {
    encoding: 'utf8',
  });
  return Number(child.stdout);
};

const assertLocked = (directory: string): void => {
  assert.throws(() => acquireWriterLock(directory), { code: 'output.locked' });
};

const assertWriteRollback = (directory: string, failAt: (file: string) => boolean): void => {
  const write = fs.writeFileSync;
  const fault = mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    const [file] = args;
    if (typeof file === 'string' && failAt(file)) {
      write(file, 'partial owner record', { flag: 'wx' });
      throw new Error('injected owner write failure');
    }
    write(...args);
  });
  try {
    assert.throws(() => acquireWriterLock(directory), /injected owner write failure/);
  } finally {
    fault.mock.restore();
  }
};

const exerciseLockLifecycle = (build: string): void => {
  const lock = path.join(build, '.writer');
  const ownerFile = path.join(lock, 'owner.json');
  const pointer = path.join(build, 'current.json');
  const before = fs.readFileSync(pointer, 'utf8');
  const entries = fs.readdirSync(build).sort();
  const noResidue = (): void => {
    assert.deepEqual(fs.readdirSync(build).sort(), entries);
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
  };

  // A partial owner record must never become a live lock.
  assertWriteRollback(build, (file) => path.basename(file) === 'owner.json');
  noResidue();

  const stale = JSON.stringify({ pid: deadPid(), host: os.hostname(), token: 'faulted' });
  fs.mkdirSync(lock);
  fs.writeFileSync(ownerFile, stale);
  assertWriteRollback(build, (file) => path.dirname(file) === build);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), stale);
  assert.deepEqual(fs.readdirSync(lock), ['owner.json']);

  const rename = fs.renameSync;
  const fault = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (target === ownerFile) throw new Error('injected recovery commit failure');
    rename(source, target);
  });
  try {
    assert.throws(() => acquireWriterLock(build), /injected recovery commit failure/);
    assert.equal(fs.readFileSync(ownerFile, 'utf8'), stale);
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
  } finally {
    fault.mock.restore();
  }

  // Pause stale recovery at its commit point while another writer competes.
  let raced = false;
  const contend = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (target === ownerFile) {
      raced = true;
      assertLocked(build);
      assert.equal(fs.readFileSync(ownerFile, 'utf8'), stale);
    }
    rename(source, target);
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
};

const exerciseTransitionCleanup = (build: string): void => {
  const lock = path.join(build, '.writer');
  const mutex = path.join(build, '.writer-transition');
  const ownerFile = path.join(lock, 'owner.json');
  const entries = fs.readdirSync(build).sort();
  const pointer = fs.readFileSync(path.join(build, 'current.json'), 'utf8');
  const assertCommitted = (): void => {
    const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8')) as { pid: number };
    assert.equal(owner.pid, process.pid);
  };
  const assertRecovered = (): void => {
    assert.deepEqual(fs.readdirSync(build).sort(), entries);
    assert.equal(fs.readFileSync(path.join(build, 'current.json'), 'utf8'), pointer);
    acquireWriterLock(build)();
    assert.deepEqual(fs.readdirSync(build).sort(), entries);
  };

  // Fresh ownership commits before retiring the transition pathname.
  const rename = fs.renameSync;
  let failed = false;
  const retire = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (source === mutex) {
      assertCommitted();
      failed = true;
      throw new Error('injected transition retirement failure');
    }
    rename(source, target);
  });
  let release: (() => void) | undefined;
  try {
    release = acquireWriterLock(build);
    assert.ok(failed);
    assertCommitted();
    assert.ok(fs.existsSync(mutex));
  } finally {
    retire.mock.restore();
  }
  assertLocked(build);
  release();
  assertRecovered();

  // Stale-owner recovery commits before cleaning the private retired transition.
  fs.mkdirSync(lock);
  fs.writeFileSync(
    ownerFile,
    JSON.stringify({ pid: deadPid(), host: os.hostname(), token: 'stale' }),
  );
  const remove = fs.rmSync;
  failed = false;
  const clean = mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    const [file] = args;
    if (
      typeof file === 'string' &&
      path.basename(file).startsWith('.writer-stage-') &&
      fs.existsSync(file) &&
      fs.readdirSync(file).some((name) => name.startsWith('owner-'))
    ) {
      assertCommitted();
      assert.ok(!fs.existsSync(mutex));
      failed = true;
      throw new Error('injected transition cleanup failure');
    }
    remove(...args);
  });
  try {
    release = acquireWriterLock(build);
    assert.ok(failed);
    assertCommitted();
  } finally {
    clean.mock.restore();
  }
  assertLocked(build);
  release();
  assertRecovered();
};

const exerciseLockOwnership = (build: string): void => {
  const lock = path.join(build, '.writer');
  const ownerFile = path.join(lock, 'owner.json');
  const entries = fs.readdirSync(build).sort();
  const noResidue = (): void => assert.deepEqual(fs.readdirSync(build).sort(), entries);

  // Even a first release attempt must verify its token, not just track whether it ran before.
  const previous = acquireWriterLock(build);
  fs.rmSync(lock, { recursive: true }); // Fixture: the previous acquisition has been retired.
  const current = acquireWriterLock(build);
  const record = fs.readFileSync(ownerFile, 'utf8');
  previous();
  previous();
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), record);
  assertLocked(build);
  current();
  current();
  noResidue();

  // Fresh ownerless locks and remote owners fail closed; old ownerless locks recover.
  fs.mkdirSync(lock);
  assertLocked(build);
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lock, old, old);
  acquireWriterLock(build)();
  noResidue();
  fs.mkdirSync(lock);
  const remote = JSON.stringify({ pid: deadPid(), host: 'other-host.invalid', token: 'remote' });
  fs.writeFileSync(ownerFile, remote);
  assertLocked(build);
  assert.equal(fs.readFileSync(ownerFile, 'utf8'), remote);
  fs.rmSync(lock, { recursive: true });
  noResidue();
};

const exerciseTransitionRace = (build: string): void => {
  const mutex = path.join(build, '.writer-transition');
  const token = 'a'.repeat(32);
  const marker = path.join(mutex, `owner-${token}.json`);
  fs.mkdirSync(mutex);
  fs.writeFileSync(marker, JSON.stringify({ pid: deadPid(), host: os.hostname(), token }));
  const unlink = fs.unlinkSync;
  let winner: (() => void) | undefined;
  let entered = false;
  const contend = mock.method(fs, 'unlinkSync', (file: fs.PathLike) => {
    if (file === marker && !entered) {
      entered = true;
      winner = acquireWriterLock(build);
    }
    unlink(file);
  });
  try {
    assertLocked(build);
    assert.ok(winner, 'the competing reclaimer obtained the writer lock');
    assertLocked(build);
  } finally {
    contend.mock.restore();
    winner?.();
  }
  assert.ok(!fs.existsSync(path.join(build, '.writer')));
  assert.ok(!fs.existsSync(mutex));
};

const exerciseOutputCleanup = async (base: Snapshot): Promise<void> => {
  const directories = ['dist/locks-a', 'dist/locks-b', 'dist/locks-c'];
  const snapshot: Snapshot = {
    ...base,
    config: {
      ...base.config,
      build: { directory: directories[0]! },
      exports: directories
        .slice(1)
        .reverse()
        .map((directory, index) => ({
          name: `mirror-${index}`,
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory,
        })),
    },
  };
  const outputs = directories.map((directory) => path.join(snapshot.root, directory));
  const assertHeld = (): void => {
    for (const output of outputs) assert.ok(fs.existsSync(path.join(output, '.writer')));
  };
  const assertReleased = (): void => {
    for (const output of outputs) assert.deepEqual(fs.readdirSync(output), ['owner.json'], output);
  };

  // A live competing transition in the last-acquired directory cannot block release.
  const mutex = path.join(outputs[2]!, '.writer-transition');
  const token = 'b'.repeat(32);
  const marker = path.join(mutex, `owner-${token}.json`);
  const record = JSON.stringify({ pid: process.pid, host: os.hostname(), token });
  assert.equal(
    await withOutputLocks(snapshot, async () => {
      assertHeld();
      fs.mkdirSync(mutex);
      fs.writeFileSync(marker, record);
      assertLocked(outputs[2]!);
      return 'published';
    }),
    'published',
  );
  assert.equal(fs.readFileSync(marker, 'utf8'), record, 'the competing transition stays owned');
  for (const output of outputs) assert.ok(!fs.existsSync(path.join(output, '.writer')));
  fs.rmSync(mutex, { recursive: true });
  assertReleased();
  await withOutputLocks(snapshot, async () => assertHeld());
  assertReleased();
  // Fail cleanup in two directories, including the first release in reverse lock order.
  const failures = [new Error('release c failed'), new Error('release b failed')];
  const injected: Error[] = [];
  const rename = fs.renameSync;
  const retire = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (source === path.join(outputs[2]!, '.writer') && !injected.includes(failures[0]!)) {
      injected.push(failures[0]!);
      throw failures[0];
    }
    rename(source, target);
  });
  const rm = fs.rmSync;
  const fault = mock.method(fs, 'rmSync', (...args: Parameters<typeof fs.rmSync>) => {
    const [file] = args;
    if (typeof file === 'string' && path.basename(file).startsWith('.writer-stage-')) {
      if (
        path.dirname(file) === outputs[1] &&
        !injected.includes(failures[1]!) &&
        fs.existsSync(path.join(file, 'owner.json'))
      ) {
        injected.push(failures[1]!);
        throw failures[1];
      }
    }
    rm(...args);
  });
  const actionFailure = new Error('publication failed');
  try {
    for (const primary of [undefined, actionFailure]) {
      injected.length = 0;
      await assert.rejects(
        withOutputLocks(snapshot, async () => {
          assertHeld();
          if (primary) throw primary;
        }),
        (error: unknown) => {
          assert.ok(error instanceof AggregateError);
          assert.deepEqual(error.errors, primary ? [primary, ...failures] : failures);
          return true;
        },
      );
      assert.deepEqual(injected, failures);
      assertReleased();
    }
  } finally {
    retire.mock.restore();
    fault.mock.restore();
  }
  await withOutputLocks(snapshot, async () => assertHeld());
  assertReleased();
  await exercisePendingRetirement(snapshot, outputs);
};
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-output-integrity-'));
const main = async (): Promise<void> => {
  const ws = path.join(temp, 'ws');
  fs.mkdirSync(path.join(ws, 'assets/models'), { recursive: true });
  const lantern = path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox');
  fs.copyFileSync(lantern, path.join(ws, 'assets/models/tideline_heron.ashfox'));
  const cfg = path.join(ws, '.ashfoxworkspace');
  fs.writeFileSync(cfg, workspace());
  const build = path.join(ws, 'dist/build');
  const listing = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  const full = await commandOutput(['build', cfg, '--json', '--sdk', 'three,unity']);
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.deepEqual(listing(path.join(build, 'sdk')), [
    'AshfoxAssetActor.cs',
    'AshfoxParticles.shader',
    'AshfoxPointDepth.shader',
    'AshfoxRuntime.cs',
    ...['FoliageMask', 'LeafBlock', 'TerrainArray', 'Water'].map(
      (name) => 'AshfoxWorld' + name + '.shader',
    ),
    'ashfox-three.ts',
  ]);
  const narrowed = await commandOutput(['build', cfg, '--json', '--sdk', 'three']);
  assert.equal(narrowed.status, 0, narrowed.stdout + narrowed.stderr);
  assert.deepEqual(listing(path.join(build, 'sdk')), ['ashfox-three.ts']);
  const bare = await commandOutput(['build', cfg, '--json']);
  assert.equal(bare.status, 0, bare.stdout + bare.stderr);
  assert.equal(fs.existsSync(path.join(build, 'sdk')), false, 'stale sdk removed');
  assert.ok(!listing(build).some((name) => name.startsWith('.pending-')));

  // #300 P2: publish and verify share one bundle envelope and digest-domain contract.
  const pointerPath = path.join(build, 'current.json');
  const pointerText = fs.readFileSync(pointerPath, 'utf8');
  const current = JSON.parse(pointerText) as Record<string, unknown>;
  assert.equal(current.format, 'ashfox-current');
  assert.equal(current.version, 1);
  const bundleDir = path.join(build, 'bundles', String(current.bundleHash));
  const receiptText = fs.readFileSync(path.join(bundleDir, 'receipt.json'), 'utf8');
  const domainHash = createHash('sha256').update(`ashfox-bundle:1\n${receiptText}`).digest('hex');
  assert.equal(
    current.bundleHash,
    domainHash,
    'bundle hash is the domain-separated receipt digest',
  );
  assert.equal(
    (await commandOutput(['check', build, '--json'])).status,
    0,
    'published bundle verifies',
  );
  fs.writeFileSync(pointerPath, pointerText.replace('"version":1', '"version":2'));
  const stalePointer = await commandOutput(['check', build, '--json']);
  assert.notEqual(stalePointer.status, 0, 'unsupported pointer version is refused');
  assert.match(stalePointer.stdout + stalePointer.stderr, /Invalid pointer/);
  fs.writeFileSync(pointerPath, pointerText);

  // R4-23: a lock left by a dead process is reclaimed; a live owner is reported, not stolen.
  const lock = path.join(build, '.writer');
  fs.mkdirSync(lock);
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: deadPid(), host: os.hostname(), token: 'crashed' }),
  );
  const reclaimed = await commandOutput(['build', cfg, '--json']);
  assert.equal(reclaimed.status, 0, reclaimed.stdout + reclaimed.stderr);
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live' }),
  );
  const locked = await commandOutput(['build', cfg, '--json']);
  assert.notEqual(locked.status, 0);
  assert.equal(failureCode(locked), 'output.locked');
  assert.match(locked.stdout, new RegExp(`pid ${process.pid}`));
  assert.ok(fs.existsSync(lock), 'a live writer lock is never removed');
  fs.rmSync(lock, { recursive: true });
  exerciseLockLifecycle(build);
  exerciseTransitionCleanup(build);
  exerciseLockOwnership(build);
  exerciseTransitionRace(build);
  await exerciseOutputCleanup(readSnapshot(cfg));

  // R4-25: the metadata index tracks only the current snapshot, and the cache honours its budget.
  const cache = path.join(ws, '.ashfox-cache');
  const metaIndex = (): Record<string, unknown> => {
    const name = fs.readdirSync(cache).find((n) => /^meta-[0-9a-f]+\.json$/u.test(n))!;
    return JSON.parse(fs.readFileSync(path.join(cache, name), 'utf8'));
  };
  const sizeBefore = Object.keys(metaIndex()).length;
  const source = path.join(ws, 'assets/models/tideline_heron.ashfox');
  fs.appendFileSync(source, '\n');
  assert.equal((await commandOutput(['check', cfg, '--json'])).status, 0);
  assert.equal(Object.keys(metaIndex()).length, sizeBefore, 'index does not grow per edit');
  const pruned = await commandOutput(['check', cfg, '--json'], {
    env: { ...process.env, ASHFOX_CACHE_BUDGET_MB: '0' },
  });
  assert.equal(pruned.status, 0, pruned.stdout + pruned.stderr);
  assert.deepEqual(
    fs.readdirSync(cache).filter((n) => /\.(json|bin)$/u.test(n)),
    [],
    'cache pruned to its budget',
  );

  // R4-26: two standalone sources declaring one asset id cannot share dist/<id>.
  const solo = path.join(temp, 'solo/assets/models');
  fs.mkdirSync(solo, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'docs/showcase/assets'), path.join(temp, 'solo/assets'), {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}dist`),
  });
  const first = path.join(solo, 'tideline_heron.ashfox');
  const copy = path.join(solo, 'tideline_heron_copy.ashfox');
  fs.copyFileSync(first, copy);
  const firstBuild = await commandOutput(['build', first, '--json']);
  assert.equal(firstBuild.status, 0, firstBuild.stdout + firstBuild.stderr);
  const pointer = path.join(temp, 'solo/assets/dist/tideline_heron/build/current.json');
  const before = fs.readFileSync(pointer, 'utf8');
  const clash = await commandOutput(['build', copy, '--json']);
  assert.notEqual(clash.status, 0, clash.stdout);
  assert.equal(failureCode(clash), 'output.collision');
  assert.equal(fs.readFileSync(pointer, 'utf8'), before, 'the owner keeps its publication');
  assert.equal((await commandOutput(['build', first, '--json'])).status, 0);
  console.log('build output integrity: generated dirs, writer lock, cache bounds, ownership ok');
};
void main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
