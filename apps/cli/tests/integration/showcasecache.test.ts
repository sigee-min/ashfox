import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readSnapshot } from '@ashfox/asset-build';
import { checkCache, TOOLCHAIN, assertBundlesIdentical } from './support/cache';
const REPO_ROOT = path.resolve(__dirname, '../../../..');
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
          { subpath: './ray', path: 'ray.ashfox' },
          { subpath: './gecko', path: 'gecko.ashfox' },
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
          { name: 'gliding_ray', path: 'gliding_ray.ashfox' },
          { name: 'climbing_gecko', path: 'climbing_gecko.ashfox' },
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
      name: 'gliding_ray',
      entry: { packageName: 'models', entryName: 'gliding_ray' },
      format: 'glb',
      directory: 'dist/gliding_ray',
    },
    {
      name: 'climbing_gecko',
      entry: { packageName: 'models', entryName: 'climbing_gecko' },
      format: 'glb',
      directory: 'dist/climbing_gecko',
    },
  ],
};

const verifySplitSharedStdProbe = async (tempRoot: string): Promise<void> => {
  const dir = path.join(tempRoot, 'split-std-probe');
  fs.mkdirSync(path.join(dir, 'assets/module/shared'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  const cfgPath = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(cfgPath, JSON.stringify(SPLIT_STD_WORKSPACE, null, 2));
  const models = path.join(REPO_ROOT, 'docs/showcase/assets/models');
  for (const [name, finish] of [
    ['gliding_ray', 'ray'],
    ['climbing_gecko', 'gecko'],
  ] as const) {
    fs.copyFileSync(
      path.join(models, 'finishes', name + '.ashfox'),
      path.join(dir, 'assets/module/shared', finish + '.ashfox'),
    );
    const source = fs
      .readFileSync(path.join(models, name + '.ashfox'), 'utf8')
      .replace('./finishes/' + name + '.ashfox', 'shared/' + finish)
      .replace('as inks;', 'as inks;\n  import "std/core/hook/world" as world_hook;')
      .replace(
        '  settings {',
        `  anchor spawn_${finish} : world_hook.SpawnPoint { bone = root; kind = creature; tag = "${finish}"; }\n  settings {`,
      );
    fs.writeFileSync(path.join(dir, 'assets/models', name + '.ashfox'), source);
  }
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

  const rayModule = path.join(dir, 'assets/module/shared/ray.ashfox');
  fs.writeFileSync(rayModule, fs.readFileSync(rayModule, 'utf8') + '\n// dep edit\n');
  const depSnap = readSnapshot(cfgPath);
  const depWarm = await compileNodeBundle(depSnap, TOOLCHAIN);
  const depCold = await compileNodeBundle(depSnap, TOOLCHAIN, undefined, {
    noCache: true,
  });
  assertBundlesIdentical('dependency module edit invalidation', depCold, depWarm);

  const rayPath = path.join(dir, 'assets/models/gliding_ray.ashfox');
  const geckoPath = path.join(dir, 'assets/models/climbing_gecko.ashfox');
  const raySource = fs.readFileSync(rayPath, 'utf8');
  const geckoSource = fs.readFileSync(geckoPath, 'utf8');
  const dupBlock =
    '\n  anchor dup_spawn : world_hook.SpawnPoint { bone = root; kind = creature; radius = 8.0; tag = "dup"; }\n}\n';
  fs.writeFileSync(rayPath, raySource.replace(/\}\s*$/u, dupBlock));
  fs.writeFileSync(geckoPath, geckoSource.replace(/\}\s*$/u, dupBlock));
  await assert.rejects(
    () => compileNodeBundle(readSnapshot(cfgPath), TOOLCHAIN),
    /Duplicate inline anchor block/u,
  );
  fs.writeFileSync(rayPath, raySource);
  fs.writeFileSync(geckoPath, geckoSource);

  const geckoModule = path.join(dir, 'assets/module/shared/gecko.ashfox');
  const rayFinish = fs.readFileSync(rayModule, 'utf8');
  const geckoFinish = fs.readFileSync(geckoModule, 'utf8');
  fs.writeFileSync(
    rayModule,
    rayFinish.replace(/\}\s*$/u, '\n  export resource DupCA : surface_contract {}\n}\n'),
  );
  fs.writeFileSync(
    geckoModule,
    geckoFinish.replace(/\}\s*$/u, '\n  export resource DupCB : surface_contract {}\n}\n'),
  );
  const dupPalA =
    '\n  surface dup_pal_a : inks.DupCA {\n    material = double;\n    texture atlas {\n      density = 2; atlas = (16px, 16px); background = dup_a; background_alpha = 0;\n      palette { dup_a = #112233; dup_b = #445566; }\n      tone painterly;\n    }\n  }\n}\n';
  const dupPalB =
    '\n  surface dup_pal_b : inks.DupCB {\n    material = double;\n    texture atlas {\n      density = 2; atlas = (16px, 16px); background = dup_a; background_alpha = 0;\n      palette { dup_b = #445566; dup_a = #112233; }\n      tone painterly;\n    }\n  }\n}\n';
  fs.writeFileSync(rayPath, raySource.replace(/\}\s*$/u, dupPalA));
  fs.writeFileSync(geckoPath, geckoSource.replace(/\}\s*$/u, dupPalB));
  await assert.rejects(
    () => compileNodeBundle(readSnapshot(cfgPath), TOOLCHAIN),
    /Duplicate inline palette block/u,
  );
  fs.writeFileSync(rayPath, raySource);
  fs.writeFileSync(geckoPath, geckoSource);
  fs.writeFileSync(rayModule, rayFinish);
  fs.writeFileSync(geckoModule, geckoFinish);

  fs.rmSync(rayModule);
  const deletedSnap = readSnapshot(cfgPath);
  await assert.rejects(() => compileNodeBundle(deletedSnap, TOOLCHAIN));
};

const main = async (): Promise<void> => {
  const tempRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-perfcache-'));
  try {
    const { singleColdMs, parallelColdMs, warmMs, warmCheckMs } = await checkCache(tempRoot, true);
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
