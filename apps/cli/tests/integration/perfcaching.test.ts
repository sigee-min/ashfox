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

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const TOOLCHAIN = 'ashfox-perfcaching-test:1';
const CACHE_PROBE_EXPORTS = new Set([
  'red_fox',
  'goblin_raider',
  'iron_sword',
  'ruby_potion',
  'oak_planks',
  'claw_hit',
  'sword_slash',
  'footsteps',
  'fire_loop',
  'griffin_call',
]);

const assertBundlesIdentical = (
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

const copyShowcaseProbe = (dest: string): string => {
  // Exercise the cache with real models, sprites, audio and a pack on every cold build.
  const source = path.join(REPO_ROOT, 'showcase');
  const configPath = path.join(dest, '.ashfoxworkspace');
  const snapshot = readSnapshot(path.join(source, '.ashfoxworkspace'));
  const { config } = snapshot;
  const exports = config.exports.filter((target) => CACHE_PROBE_EXPORTS.has(target.name));
  assert.equal(exports.length, CACHE_PROBE_EXPORTS.size);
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
            assets: pack.assets.filter((asset) => CACHE_PROBE_EXPORTS.has(asset.source)),
          },
        ]
      : [],
  );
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

interface BenchRow {
  readonly singleColdMs: number;
  readonly parallelColdMs: number;
  readonly warmMs: number;
  readonly warmCheckMs: number;
}

const verifyWorkspaceDeterminismAndBench = async (tempRoot: string): Promise<BenchRow> => {
  const wsDir = path.join(tempRoot, 'showcase');
  const cfgPath = copyShowcaseProbe(wsDir);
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

  // Parallel cold (noCache)
  const tParallel = performance.now();
  const parallelBundle = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  const parallelColdMs = performance.now() - tParallel;
  assert.equal(fs.existsSync(path.join(wsDir, '.ashfox-cache')), false);
  assertBundlesIdentical(`parallel vs single`, singleBundle, parallelBundle);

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

  return { singleColdMs, parallelColdMs, warmMs, warmCheckMs };
};

const verifySingleFileEditIncremental = async (
  tempRoot: string,
  cachedShowcaseDir: string,
): Promise<void> => {
  const itemsDir = path.join(tempRoot, 'edit-items');
  const itemsCfg = copyCachedWorkspace(cachedShowcaseDir, itemsDir);
  const swordPath = path.join(itemsDir, 'assets/sprites/iron_sword.ashfox');
  fs.writeFileSync(
    swordPath,
    fs.readFileSync(swordPath, 'utf8').replace('seed = 7;', 'seed = 19;'),
  );
  const editedItemsSnap = readSnapshot(itemsCfg);
  const tItems = performance.now();
  const incItems = await compileNodeBundle(editedItemsSnap, TOOLCHAIN);
  const itemsEditMs = performance.now() - tItems;
  const tFreshItems = performance.now();
  const freshItems = await compileNodeBundle(editedItemsSnap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  const freshItemsMs = performance.now() - tFreshItems;
  assertBundlesIdentical('showcase sprite 1-file incremental edit', freshItems, incItems);
  assert.ok(itemsEditMs < 1800, `items 1-file edit ${itemsEditMs.toFixed(1)}ms exceeded 1800ms`);
  assert.ok(
    itemsEditMs < freshItemsMs * 0.5,
    `items incremental ${itemsEditMs.toFixed(1)}ms was not faster than cold ${freshItemsMs.toFixed(1)}ms`,
  );

  const soundsDir = path.join(tempRoot, 'edit-sounds');
  const soundsCfg = copyCachedWorkspace(cachedShowcaseDir, soundsDir);
  const clawPath = path.join(soundsDir, 'assets/sounds/claw_hit.ashfox');
  fs.writeFileSync(
    clawPath,
    fs.readFileSync(clawPath, 'utf8').replace('seed = 42;', 'seed = 142;'),
  );
  const editedSoundsSnap = readSnapshot(soundsCfg);
  const tSounds = performance.now();
  const incSounds = await compileNodeBundle(editedSoundsSnap, TOOLCHAIN);
  const soundsEditMs = performance.now() - tSounds;
  const tFreshSounds = performance.now();
  const freshSounds = await compileNodeBundle(editedSoundsSnap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  const freshSoundsMs = performance.now() - tFreshSounds;
  assertBundlesIdentical('showcase sound 1-file incremental edit', freshSounds, incSounds);
  assert.ok(soundsEditMs < 3000, `sounds 1-file edit ${soundsEditMs.toFixed(1)}ms exceeded 3000ms`);
  assert.ok(
    soundsEditMs < freshSoundsMs * 0.5,
    `sounds incremental ${soundsEditMs.toFixed(1)}ms was not faster than cold ${freshSoundsMs.toFixed(1)}ms`,
  );

  const creaturesDir = path.join(tempRoot, 'edit-creatures');
  const creaturesCfg = copyCachedWorkspace(cachedShowcaseDir, creaturesDir);
  const foxPath = path.join(creaturesDir, 'assets/models/red_fox.ashfox');
  fs.writeFileSync(foxPath, fs.readFileSync(foxPath, 'utf8') + '\n// edit comment\n');
  const editedCreaturesSnap = readSnapshot(creaturesCfg);
  const incCreatures = await compileNodeBundle(editedCreaturesSnap, TOOLCHAIN);
  const freshCreatures = await compileNodeBundle(editedCreaturesSnap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  assertBundlesIdentical('showcase creature 1-file incremental edit', freshCreatures, incCreatures);

  const bumped = await compileNodeBundle(editedItemsSnap, TOOLCHAIN, undefined, {
    compilerInvalidator: 'bump-v2',
  });
  assertBundlesIdentical('compiler invalidator bump', freshItems, bumped);
  process.stdout.write(
    `1-file edit incremental ms: items=${itemsEditMs.toFixed(1)}ms, sounds=${soundsEditMs.toFixed(1)}ms\n`,
  );
};

const verifyCliFlagsAndDeterminism = (tempRoot: string): void => {
  const dir = path.join(tempRoot, 'cli-verify');
  const cfg = copyShowcaseProbe(dir);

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
  const swordExp = rawCfg.exports.find((e) => e.name === 'iron_sword')!;
  const mutatedCfg = {
    ...rawCfg,
    exports: [
      ...rawCfg.exports.filter((e) => e.name !== 'iron_sword'),
      { ...swordExp, name: 'crisp_sword', directory: 'exports/crisp_sword' },
      { ...swordExp, name: 'sword_clone', directory: 'exports/sword_clone' },
    ],
    packs: [],
  };
  fs.writeFileSync(spriteCfg, JSON.stringify(mutatedCfg, null, 2));
  const mutatedSnap = readSnapshot(spriteCfg);
  const warmMutated = await compileNodeBundle(mutatedSnap, TOOLCHAIN);
  const coldMutated = await compileNodeBundle(mutatedSnap, TOOLCHAIN, undefined, { noCache: true });
  assertBundlesIdentical('sprite rename and multi-export cache', coldMutated, warmMutated);
};

const SPLIT_STD_WORKSPACE = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'split-std-probe',
  packages: [
    {
      name: 'shared',
      root: 'assets/module/shared',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [
          { subpath: './fur', path: 'fox_fur.ashfox' },
          { subpath: './goblin_kit', path: 'goblin_kit.ashfox' },
          { subpath: './goblin_skins', path: 'goblin_skins.ashfox' },
        ],
        dependencies: [],
      },
    },
    {
      name: 'models',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [
          { name: 'red_fox', path: 'red_fox.ashfox' },
          { name: 'goblin_raider', path: 'goblin_raider.ashfox' },
        ],
        modules: [],
        dependencies: [{ name: 'shared' }],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: ['dist/**'],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'red_fox',
      entry: { packageName: 'models', entryName: 'red_fox' },
      format: 'glb',
      directory: 'dist/red_fox',
    },
    {
      name: 'goblin_raider',
      entry: { packageName: 'models', entryName: 'goblin_raider' },
      format: 'glb',
      directory: 'dist/goblin_raider',
    },
  ],
};

const verifySplitSharedStdProbe = async (tempRoot: string): Promise<void> => {
  const dir = path.join(tempRoot, 'split-std-probe');
  fs.mkdirSync(path.join(dir, 'assets/module/shared'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  const cfgPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(cfgPath, JSON.stringify(SPLIT_STD_WORKSPACE, null, 2));
  fs.copyFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/fox/fox_fur.ashfox'),
    path.join(dir, 'assets/module/shared/fox_fur.ashfox'),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/goblin/goblin_kit.ashfox'),
    path.join(dir, 'assets/module/shared/goblin_kit.ashfox'),
  );
  fs.copyFileSync(
    path.join(REPO_ROOT, 'showcase/assets/module/goblin/goblin_skins.ashfox'),
    path.join(dir, 'assets/module/shared/goblin_skins.ashfox'),
  );
  fs.writeFileSync(
    path.join(dir, 'assets/models/red_fox.ashfox'),
    fs
      .readFileSync(path.join(REPO_ROOT, 'showcase/assets/models/red_fox.ashfox'), 'utf8')
      .replace('"fox_fur/fur"', '"shared/fur"'),
  );
  fs.writeFileSync(
    path.join(dir, 'assets/models/goblin_raider.ashfox'),
    fs
      .readFileSync(path.join(REPO_ROOT, 'showcase/assets/models/goblin_raider.ashfox'), 'utf8')
      .replaceAll('"shared_modules/', '"shared/'),
  );
  const snap = readSnapshot(cfgPath);
  const nodeCold = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
    noCache: true,
  });

  // Warm populate, then verify settings override, dependency edit, and deletion invalidation.
  const warmPop = await compileNodeBundle(snap, TOOLCHAIN);
  assertBundlesIdentical('split shared module cache populate', nodeCold, warmPop);

  const settingsOpts = { settings: { blocks: { tilePx: 64 } } } as const;
  const settingsWarm = await compileNodeBundle(snap, TOOLCHAIN, undefined, settingsOpts);
  const settingsCold = await compileNodeBundle(snap, TOOLCHAIN, undefined, {
    ...settingsOpts,
    noCache: true,
  });
  assertBundlesIdentical('settings override cache invalidation', settingsCold, settingsWarm);

  const furPath = path.join(dir, 'assets/module/shared/fox_fur.ashfox');
  fs.writeFileSync(furPath, fs.readFileSync(furPath, 'utf8') + '\n// dep edit\n');
  const depSnap = readSnapshot(cfgPath);
  const depWarm = await compileNodeBundle(depSnap, TOOLCHAIN);
  const depCold = await compileNodeBundle(depSnap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  assertBundlesIdentical('dependency module edit invalidation', depCold, depWarm);

  const foxPath = path.join(dir, 'assets/models/red_fox.ashfox');
  const goblinPath = path.join(dir, 'assets/models/goblin_raider.ashfox');
  const origFox = fs.readFileSync(foxPath, 'utf8');
  const origGoblin = fs.readFileSync(goblinPath, 'utf8');
  const dupBlock =
    '\n  anchor dup_spawn : world_hook.SpawnPoint { bone = root; kind = creature; radius = 8.0; tag = "dup"; }\n}\n';
  fs.writeFileSync(foxPath, origFox.replace(/\}\s*$/u, dupBlock));
  fs.writeFileSync(goblinPath, origGoblin.replace(/\}\s*$/u, dupBlock));
  await assert.rejects(
    () => compileNodeBundle(readSnapshot(cfgPath), TOOLCHAIN),
    /Duplicate inline anchor block/u,
  );
  fs.writeFileSync(foxPath, origFox);
  fs.writeFileSync(goblinPath, origGoblin);

  const kitPath = path.join(dir, 'assets/module/shared/goblin_kit.ashfox');
  const origFur = fs.readFileSync(furPath, 'utf8');
  const origKit = fs.readFileSync(kitPath, 'utf8');
  fs.writeFileSync(
    furPath,
    origFur.replace(/\}\s*$/u, '\n  export surface contract DupCA {}\n}\n'),
  );
  fs.writeFileSync(
    kitPath,
    origKit.replace(/\}\s*$/u, '\n  export surface contract DupCB {}\n}\n'),
  );
  const dupPalA =
    '\n  surface dup_pal_a : fur.DupCA {\n    material = double;\n    texture atlas {\n      density = 2; atlas = (16px, 16px); background = dup_a; background_alpha = 0;\n      palette { dup_a = #112233; dup_b = #445566; }\n      tone painterly;\n    }\n  }\n}\n';
  const dupPalB =
    '\n  surface dup_pal_b : kit.DupCB {\n    material = double;\n    texture atlas {\n      density = 2; atlas = (16px, 16px); background = dup_a; background_alpha = 0;\n      palette { dup_b = #445566; dup_a = #112233; }\n      tone painterly;\n    }\n  }\n}\n';
  fs.writeFileSync(foxPath, origFox.replace(/\}\s*$/u, dupPalA));
  fs.writeFileSync(goblinPath, origGoblin.replace(/\}\s*$/u, dupPalB));
  await assert.rejects(
    () => compileNodeBundle(readSnapshot(cfgPath), TOOLCHAIN),
    /Duplicate inline palette block/u,
  );
  fs.writeFileSync(foxPath, origFox);
  fs.writeFileSync(goblinPath, origGoblin);
  fs.writeFileSync(furPath, origFur);
  fs.writeFileSync(kitPath, origKit);

  fs.rmSync(furPath);
  const deletedSnap = readSnapshot(cfgPath);
  await assert.rejects(() => compileNodeBundle(deletedSnap, TOOLCHAIN));
};

const main = async (): Promise<void> => {
  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-perfcache-'));
  try {
    const { singleColdMs, parallelColdMs, warmMs, warmCheckMs } =
      await verifyWorkspaceDeterminismAndBench(tempRoot);
    const cachedShowcaseDir = path.join(tempRoot, 'showcase');
    await verifySingleFileEditIncremental(tempRoot, cachedShowcaseDir);
    verifyCliFlagsAndDeterminism(tempRoot);
    await verifySpriteTargetCache(tempRoot, cachedShowcaseDir);
    await verifySplitSharedStdProbe(tempRoot);
    process.stdout.write(
      `Cache probe (ms): single=${singleColdMs.toFixed(1)} parallel=${parallelColdMs.toFixed(1)} warmBuild=${warmMs.toFixed(1)} warmCheck=${warmCheckMs.toFixed(1)}\n`,
    );
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
};

main().catch((error) => {
  process.stderr.write(
    String(error instanceof Error ? (error.stack ?? error.message) : error) + '\n',
  );
  process.exitCode = 1;
});
