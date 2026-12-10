import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { acquireWriterLock } from '../../../../packages/asset-build/src/node/outputLock';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: readonly string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
const failureCode = (result: ReturnType<typeof runCli>): string =>
  (JSON.parse(result.stdout) as { diagnostics: { code: string }[] }).diagnostics[0]!.code;

const workspace = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'output_integrity',
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'wall_lantern', path: 'wall_lantern.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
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

const exerciseLockLifecycle = (build: string, cfg: string): void => {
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

  // Pause stale recovery at its commit point while an independent CLI publisher competes.
  let raced = false;
  const contend = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (target === ownerFile) {
      raced = true;
      const competing = runCli(['build', cfg, '--json']);
      assert.notEqual(competing.status, 0);
      assert.equal(failureCode(competing), 'output.locked');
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

const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-output-integrity-'));
try {
  const ws = path.join(temp, 'ws');
  fs.mkdirSync(path.join(ws, 'assets/models'), { recursive: true });
  const lantern = path.join(REPO_ROOT, 'showcase/assets/models/wall_lantern.ashfox');
  fs.copyFileSync(lantern, path.join(ws, 'assets/models/wall_lantern.ashfox'));
  const cfg = path.join(ws, '.ashfoxworkspace');
  fs.writeFileSync(cfg, workspace());
  const build = path.join(ws, 'dist/build');
  const listing = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

  // R4-22: generated SDK directory holds exactly the selected targets.
  const full = runCli(['build', cfg, '--json', '--sdk', 'three,unity']);
  assert.equal(full.status, 0, full.stdout + full.stderr);
  assert.deepEqual(listing(path.join(build, 'sdk')), [
    'AshfoxAssetActor.cs',
    'AshfoxRuntime.cs',
    'AshfoxWorldFoliageMask.shader',
    'AshfoxWorldLeafBlock.shader',
    'AshfoxWorldSky.shader',
    'AshfoxWorldWater.shader',
    'ashfox-three.ts',
  ]);
  const narrowed = runCli(['build', cfg, '--json', '--sdk', 'three']);
  assert.equal(narrowed.status, 0, narrowed.stdout + narrowed.stderr);
  assert.deepEqual(listing(path.join(build, 'sdk')), ['ashfox-three.ts']);
  const bare = runCli(['build', cfg, '--json']);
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
  assert.equal(runCli(['check', build, '--json']).status, 0, 'published bundle verifies');
  fs.writeFileSync(pointerPath, pointerText.replace('"version":1', '"version":2'));
  const stalePointer = runCli(['check', build, '--json']);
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
  const reclaimed = runCli(['build', cfg, '--json']);
  assert.equal(reclaimed.status, 0, reclaimed.stdout + reclaimed.stderr);
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.writeFileSync(
    path.join(lock, 'owner.json'),
    JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'live' }),
  );
  const locked = runCli(['build', cfg, '--json']);
  assert.notEqual(locked.status, 0);
  assert.equal(failureCode(locked), 'output.locked');
  assert.match(locked.stdout, new RegExp(`pid ${process.pid}`));
  assert.ok(fs.existsSync(lock), 'a live writer lock is never removed');
  fs.rmSync(lock, { recursive: true });
  exerciseLockLifecycle(build, cfg);
  exerciseLockOwnership(build);
  exerciseTransitionRace(build);

  // R4-25: the metadata index tracks only the current snapshot, and the cache honours its budget.
  const cache = path.join(ws, '.ashfox-cache');
  const metaIndex = (): Record<string, unknown> => {
    const name = fs.readdirSync(cache).find((n) => /^meta-[0-9a-f]+\.json$/u.test(n))!;
    return JSON.parse(fs.readFileSync(path.join(cache, name), 'utf8'));
  };
  const sizeBefore = Object.keys(metaIndex()).length;
  const source = path.join(ws, 'assets/models/wall_lantern.ashfox');
  fs.appendFileSync(source, '\n');
  assert.equal(runCli(['check', cfg, '--json']).status, 0);
  assert.equal(Object.keys(metaIndex()).length, sizeBefore, 'index does not grow per edit');
  const pruned = runCli(['check', cfg, '--json'], { ASHFOX_CACHE_BUDGET_MB: '0' });
  assert.equal(pruned.status, 0, pruned.stdout + pruned.stderr);
  assert.deepEqual(
    fs.readdirSync(cache).filter((n) => /\.(json|bin)$/u.test(n)),
    [],
    'cache pruned to its budget',
  );

  // R4-26: two standalone sources declaring one asset id cannot share dist/<id>.
  const solo = path.join(temp, 'solo/assets/models');
  fs.mkdirSync(solo, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, 'showcase/assets'), path.join(temp, 'solo/assets'), {
    recursive: true,
    filter: (p) => !p.includes(`${path.sep}dist`),
  });
  const first = path.join(solo, 'wall_lantern.ashfox');
  const copy = path.join(solo, 'wall_lantern_copy.ashfox');
  fs.copyFileSync(first, copy);
  const firstBuild = runCli(['build', first, '--json']);
  assert.equal(firstBuild.status, 0, firstBuild.stdout + firstBuild.stderr);
  const pointer = path.join(temp, 'solo/assets/dist/wall_lantern/build/current.json');
  const before = fs.readFileSync(pointer, 'utf8');
  const clash = runCli(['build', copy, '--json']);
  assert.notEqual(clash.status, 0, clash.stdout);
  assert.equal(failureCode(clash), 'output.collision');
  assert.equal(fs.readFileSync(pointer, 'utf8'), before, 'the owner keeps its publication');
  assert.equal(runCli(['build', first, '--json']).status, 0);
  console.log('build output integrity: generated dirs, writer lock, cache bounds, ownership ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
