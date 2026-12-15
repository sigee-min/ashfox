'use strict';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  checkNodeSnapshot,
  compileNodeBundle,
  narrowSnapshotToEntries,
  readSnapshot,
  type CompiledBundle,
} from '@ashfox/asset-build';

// Subject: the parallel asset-build pool. CLI test workers default to ASHFOX_JOBS=1, so
// this file sets the parallel job count explicitly.
const PARALLEL_JOBS = String(os.availableParallelism());
process.env.ASHFOX_JOBS = PARALLEL_JOBS;

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
export const TOOLCHAIN = 'ashfox-perfcaching-test:1';
export const assertBundlesIdentical = (
  label: string,
  left: CompiledBundle,
  right: CompiledBundle,
): void => {
  assert.equal(left.receipt.sourceHash, right.receipt.sourceHash, `${label}: sourceHash`);
  assert.equal(left.receipt.requestKey, right.receipt.requestKey, `${label}: requestKey`);
  assert.equal(left.bundleHash, right.bundleHash, `${label}: bundleHash`);
  assert.equal(left.artifacts.length, right.artifacts.length, `${label}: artifact count`);
  for (let i = 0; i < left.artifacts.length; i++) {
    const a = left.artifacts[i]!;
    const b = right.artifacts[i]!;
    assert.equal(a.path, b.path, `${label}: artifact path[${i}]`);
    assert.equal(
      Buffer.compare(Buffer.from(a.bytes), Buffer.from(b.bytes)),
      0,
      `${label}: bytes mismatch at ${a.path}`,
    );
  }
};

const copyShowcaseProbe = (dest: string, full: boolean): string => {
  // Exercise the cache with real models, sprites, audio and a pack on every cold build.
  const source = path.join(REPO_ROOT, 'docs/showcase');
  const configPath = path.join(dest, '.ashfoxworkspace');
  const snapshot = readSnapshot(path.join(source, '.ashfoxworkspace'));
  const { config } = snapshot;
  const exports = config.exports.filter((target) =>
    full
      ? ['sprites', 'sounds', 'models'].includes(target.entry.packageName)
      : ['seed_pouch', 'tideline_heron', 'wayfinder_dial', 'glass_chime'].includes(target.name),
  );
  const selected = new Set(exports.map((target) => target.name));
  const entryPaths = exports.map(({ entry }) => {
    const pkg = config.packages.find((candidate) => candidate.name === entry.packageName)!;
    const file = pkg.manifest.entries.find((candidate) => candidate.name === entry.entryName)!;
    return path.posix.join(pkg.root, file.path);
  });
  const probe = narrowSnapshotToEntries(snapshot, entryPaths);
  assert.ok(probe);
  const packs = (config.packs ?? []).flatMap((pack) =>
    pack.format === 'game_assets' && pack.name === 'voxel_game'
      ? [
          {
            ...pack,
            assets: pack.assets.filter((asset) => selected.has(asset.source)),
          },
        ]
      : [],
  );
  assert.equal(packs.length, 1);
  assert.ok(packs[0]!.assets.length >= 3);
  for (const file of probe.files) {
    const target = path.join(dest, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.source);
  }
  fs.writeFileSync(configPath, JSON.stringify({ ...probe.config, exports, packs }));
  return configPath;
};

const copyCachedWorkspace = (srcDir: string, dest: string): string => {
  fs.cpSync(srcDir, dest, { recursive: true });
  return path.join(dest, '.ashfoxworkspace');
};

const runCli = (args: readonly string[], env?: NodeJS.ProcessEnv) => {
  const child = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 300000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...env },
  });
  assert.equal(child.error, undefined, child.error?.message);
  assert.equal(child.signal, null, child.stderr);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  const parsed = JSON.parse(child.stdout) as {
    format: string;
    version: number;
    ok: boolean;
    result: { bundleHash?: string; sourceHash?: string };
  };
  assert.equal(parsed.format, 'ashfox-cli-result');
  assert.equal(parsed.version, 1);
  assert.equal(parsed.ok, true);
  return parsed;
};

const verifyWorkspaceDeterminismAndBench = async (tempRoot: string, full: boolean) => {
  const wsDir = path.join(tempRoot, 'showcase');
  const cfgPath = copyShowcaseProbe(wsDir, full);
  const snap = readSnapshot(cfgPath);

  // Single-thread cold via compileNodeBundle (ASHFOX_JOBS=1, noCache)
  process.env.ASHFOX_JOBS = '1';
  const tSingle = performance.now();
  const singleBundle = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  const singleColdMs = performance.now() - tSingle;
  process.env.ASHFOX_JOBS = PARALLEL_JOBS;
  assert.equal(fs.existsSync(path.join(wsDir, '.ashfox-cache')), false);

  let parallelColdMs = 0;
  if (full) {
    // Parallel cold (noCache)
    const tParallel = performance.now();
    const parallelBundle = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
      noCache: true,
    });
    parallelColdMs = performance.now() - tParallel;
    assert.equal(fs.existsSync(path.join(wsDir, '.ashfox-cache')), false);
    assertBundlesIdentical(`parallel vs single`, singleBundle, parallelBundle);
  }

  // Populate cache, then measure warm rebuild & warm check
  const populated = await compileNodeBundle(snap, TOOLCHAIN);
  assert.ok(fs.existsSync(path.join(wsDir, '.ashfox-cache')));
  assertBundlesIdentical(`cache populate`, singleBundle, populated);

  const tWarm = performance.now();
  const warmBundle = await compileNodeBundle(snap, TOOLCHAIN);
  const warmMs = performance.now() - tWarm;
  assertBundlesIdentical(`warm vs single`, singleBundle, warmBundle);

  await checkNodeSnapshot(snap);
  let warmCheckMs = Infinity;
  let warmCheck = await checkNodeSnapshot(snap);
  for (let i = 0; i < 3; i += 1) {
    const tWarmCheck = performance.now();
    warmCheck = await checkNodeSnapshot(snap);
    warmCheckMs = Math.min(warmCheckMs, performance.now() - tWarmCheck);
  }
  assert.equal(warmCheck.sourceHash, singleBundle.receipt.sourceHash);
  assert.ok(
    warmCheckMs < Math.max(150, singleColdMs * 0.25),
    `warm check ${warmCheckMs.toFixed(1)}ms exceeded budget`,
  );

  return { warmBundle, singleColdMs, parallelColdMs, warmMs, warmCheckMs };
};

const checkEdits = async (
  temp: string,
  original: string,
  before: CompiledBundle,
  full: boolean,
) => {
  const edit = async (file: string, mutate: (source: string) => string, limit?: number) => {
    const dir = path.join(temp, path.basename(file));
    const config = copyCachedWorkspace(original, dir);
    const target = path.join(dir, 'assets', file + '.ashfox');
    fs.writeFileSync(target, mutate(fs.readFileSync(target, 'utf8')));
    const snap = readSnapshot(config);
    const start = performance.now();
    const incremental = await compileNodeBundle(snap, TOOLCHAIN);
    const cold = performance.now();
    const elapsed = cold - start;
    const fresh = await compileNodeBundle(snap, TOOLCHAIN, undefined, { noCache: true });
    const freshMs = performance.now() - cold;
    assertBundlesIdentical(file, fresh, incremental);
    if (limit !== undefined) {
      assert.ok(elapsed < limit, file + ' exceeded ' + limit + 'ms');
      assert.ok(
        elapsed < freshMs * 0.5,
        file + ' incremental ' + elapsed + 'ms vs cold ' + freshMs + 'ms',
      );
      console.log(file, 'incremental ms', elapsed.toFixed(1));
    }
    return { snap, fresh };
  };
  const { snap, fresh } = await edit(
    'sprites/seed_pouch',
    (s) => s.replace('#964933', '#a65943'),
    full ? 1800 : undefined,
  );
  assert.notEqual(fresh.receipt.sourceHash, before.receipt.sourceHash);
  assert.notEqual(fresh.bundleHash, before.bundleHash);
  if (!full) return;
  await edit('sounds/leaf_steps', (s) => s.replace('seed = 361;', 'seed = 142;'), 3000);
  await edit('models/gliding_ray', (s) => s + '\n// edit comment\n');
  const bumped = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
    compilerInvalidator: 'bump-v2',
  });
  assertBundlesIdentical('compiler invalidator bump', fresh, bumped);
};

const verifyCliFlagsAndDeterminism = (tempRoot: string): void => {
  const dir = path.join(tempRoot, 'cli-verify');
  const cfg = copyShowcaseProbe(dir, true);

  const singleCli = runCli(['build', cfg, '--no-cache', '--json'], {
    ASHFOX_JOBS: '1',
  });
  assert.equal(fs.existsSync(path.join(dir, '.ashfox-cache')), false, '--no-cache must skip cache');

  const envNoCacheCli = runCli(['build', cfg, '--json'], {
    ASHFOX_NO_CACHE: '1',
  });
  assert.equal(
    fs.existsSync(path.join(dir, '.ashfox-cache')),
    false,
    'ASHFOX_NO_CACHE=1 must skip cache',
  );
  assert.equal(envNoCacheCli.result.bundleHash, singleCli.result.bundleHash);

  const parallelCli = runCli(['build', cfg, '--json'], {
    ASHFOX_JOBS: PARALLEL_JOBS,
  });
  assert.equal(fs.existsSync(path.join(dir, '.ashfox-cache')), true, 'build populates cache');
  assert.equal(parallelCli.result.bundleHash, singleCli.result.bundleHash);

  verifyCliChecks(cfg);
};

const verifyCliChecks = (cfg: string) => {
  const checkNoCache = runCli(['check', cfg, '--no-cache', '--json']);
  const checkCached = runCli(['check', cfg, '--json']);
  assert.equal(checkNoCache.result.sourceHash, checkCached.result.sourceHash);
};

const verifySpriteTargetCache = async (
  tempRoot: string,
  cachedShowcaseDir: string,
): Promise<void> => {
  const spriteDir = path.join(tempRoot, 'sprite-targets');
  const spriteCfg = copyCachedWorkspace(cachedShowcaseDir, spriteDir);
  const rawCfg = JSON.parse(fs.readFileSync(spriteCfg, 'utf8')) as {
    exports: {
      name: string;
      entry: { packageName: string; entryName: string };
      format: string;
      directory: string;
    }[];
  };
  const pouchExp = rawCfg.exports.find((e) => e.name === 'seed_pouch')!;
  const mutatedCfg = {
    ...rawCfg,
    exports: [
      ...rawCfg.exports.filter((e) => e.name !== 'seed_pouch'),
      { ...pouchExp, name: 'crisp_pouch', directory: 'exports/crisp_pouch' },
      { ...pouchExp, name: 'pouch_clone', directory: 'exports/pouch_clone' },
    ],
    packs: [],
  };
  fs.writeFileSync(spriteCfg, JSON.stringify(mutatedCfg, null, 2));
  const mutatedSnap = readSnapshot(spriteCfg);
  const warmMutated = await compileNodeBundle(mutatedSnap, TOOLCHAIN);
  const coldMutated = await compileNodeBundle(mutatedSnap, TOOLCHAIN, undefined, { noCache: true });
  assertBundlesIdentical('sprite rename and multi-export cache', coldMutated, warmMutated);
};

export const checkCache = async (tempRoot: string, full: boolean) => {
  const stats = await verifyWorkspaceDeterminismAndBench(tempRoot, full);
  const dir = path.join(tempRoot, 'showcase');
  if (full) {
    verifyCliFlagsAndDeterminism(tempRoot);
    await verifySpriteTargetCache(tempRoot, dir);
  } else verifyCliChecks(path.join(dir, '.ashfoxworkspace'));
  await checkEdits(tempRoot, dir, stats.warmBundle, full);
  return stats;
};
