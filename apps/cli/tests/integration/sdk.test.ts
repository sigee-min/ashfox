import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mock } from 'node:test';
import {
  compileNodeBundle,
  publishBundle,
  readSnapshot,
  verifyCurrent,
  withOutputLocks,
  type CompiledBundle,
  type Snapshot,
} from '@ashfox/asset-build';
import { generateRuntimeSdk, SDK_TARGETS, type GeneratedSdkFile } from '@ashfox/engine-core';
import type { CatalogAsset } from '../../../../packages/asset-build/src/bundle/contract';
import { generateBundleRuntimeSdk } from '../../../../packages/asset-build/src/bundle/sdk';
import {
  BUNDLE_CATALOG,
  BUNDLE_RECEIPT,
  bundleHashOf,
} from '../../../../packages/asset-build/src/bundle/receipt';
import { digest, json } from '../../../../packages/asset-build/src/shared/digest';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');

const runCli = (...args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 32 * 1024 * 1024,
  });

const makeWorkspaceConfig = (sdk?: readonly string[]): string =>
  JSON.stringify(
    {
      format: 'ashfox-workspace',
      version: 1,
      name: 'sdk_cli_test',
      packages: [
        {
          name: 'models',
          root: 'assets/models',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'tideline_heron', path: 'tideline_heron.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
        {
          name: 'sounds',
          root: 'assets/sounds',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'wind_tunnel', path: 'wind_tunnel.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'tideline_heron',
          entry: { packageName: 'models', entryName: 'tideline_heron' },
          format: 'glb',
          directory: 'dist/models',
        },
        {
          name: 'wind_tunnel',
          entry: { packageName: 'sounds', entryName: 'wind_tunnel' },
          format: 'wav',
          directory: 'dist/sounds',
        },
      ],
      ...(sdk ? { sdk } : {}),
    },
    null,
    2,
  );

const assertEmptySdkTargetsRejected = (missingWorkspace: string): void => {
  for (const sdkArgs of [
    ['--sdk', ''],
    ['--sdk', ' \t '],
    ['--sdk', ', ,'],
    ['--sdk', 'three', '--sdk', ','],
  ]) {
    const result = runCli('build', missingWorkspace, ...sdkArgs, '--json');
    assert.equal(result.status, 2, result.stdout + result.stderr);
    const [diagnostic] = JSON.parse(result.stdout).diagnostics;
    assert.equal(diagnostic.code, 'cli.arguments');
    assert.match(diagnostic.message, /Expected at least one --sdk target/);
  }
};

const sdkFileDigests = (files: readonly GeneratedSdkFile[]) =>
  files.map(({ target, fileName, content }) => ({ target, fileName, hash: digest(content) }));

const sdkWithoutBanners = (files: readonly GeneratedSdkFile[], ids: readonly string[]) => {
  const threeBanner = `export const ASHFOX_GENERATED_ASSET_IDS = ${JSON.stringify(ids)} as const;\n\n\n`;
  const manifestNote = `Manifest assets (${ids.length}): ${ids.join(', ')}\n`;
  const banners = new Map([
    ['ashfox-three.ts', threeBanner],
    ['AshfoxRuntime.cs', `// ${manifestNote}`],
    ['ashfox_runtime.gd', `# ${manifestNote}`],
  ]);
  return files.map((file) => {
    const banner = banners.get(file.fileName);
    if (!banner) return file;
    assert.ok(file.content.includes(banner), `Missing exact banner in ${file.fileName}`);
    return { ...file, content: file.content.replace(banner, '') };
  });
};

const assertCatalogSdkUsesIdsOnly = (): void => {
  const unreadable = (): never => {
    throw new Error('SDK must not access runtime projection metadata');
  };
  const kinds: readonly CatalogAsset['kind'][] = [
    'world',
    'pack',
    'sprite',
    'sound',
    'model',
    'structure',
    'vfx',
  ];
  const assets = kinds.map((kind): CatalogAsset => ({
    id: `asset.${kind}`,
    kind,
    directory: kind,
    get metadata() {
      return unreadable();
    },
    get files() {
      return unreadable();
    },
  }));
  const expectedIds = [
    'asset.model',
    'asset.sound',
    'asset.sprite',
    'asset.structure',
    'asset.vfx',
    'asset.world',
  ];
  const catalog = { ...BUNDLE_CATALOG, assets };
  const files = generateBundleRuntimeSdk(catalog, ['godot', 'unity', 'three', 'godot'], []);
  const bare = sdkFileDigests(SDK_TARGETS.flatMap((target) => generateRuntimeSdk(target)));
  assert.deepEqual(sdkFileDigests(sdkWithoutBanners(files, expectedIds)), bare);
  assert.deepEqual(
    sdkFileDigests(files),
    sdkFileDigests(
      generateBundleRuntimeSdk({ ...catalog, assets: [...assets].reverse() }, SDK_TARGETS, []),
    ),
  );
  const packOnly = generateBundleRuntimeSdk({ ...catalog, assets: [assets[1]!] }, SDK_TARGETS, []);
  assert.deepEqual(sdkFileDigests(sdkWithoutBanners(packOnly, [])), bare);
  assert.deepEqual(
    generateBundleRuntimeSdk(
      {
        ...BUNDLE_CATALOG,
        get assets() {
          return unreadable();
        },
      },
      [],
      [],
    ),
    [],
  );
};

const replaceExport = <T extends object, K extends keyof T>(
  module: T,
  key: K,
  replacement: T[K],
) => {
  const original = Object.getOwnPropertyDescriptor(module, key);
  assert.ok(original);
  Object.defineProperty(module, key, { configurable: true, value: replacement });
  return () => Object.defineProperty(module, key, original);
};

const exerciseSdkCache = async (workspace: string): Promise<void> => {
  const builder: typeof import('../../../../packages/asset-build/src/packs/builder') = require('../../../../packages/asset-build/src/packs/builder');
  const projector: typeof import('../../../../packages/asset-build/src/packs/runtimeProjector') = require('../../../../packages/asset-build/src/packs/runtimeProjector');
  const glb: typeof import('../../../../packages/engine-core/src/export/targets/gltf/mesh/glb') = require('../../../../packages/engine-core/src/export/targets/gltf/mesh/glb');
  const cache: typeof import('../../../../packages/asset-build/src/node/bundleCache') = require('../../../../packages/asset-build/src/node/bundleCache');
  const forbidden = mock.fn((): never => {
    throw new Error('SDK must not index or parse runtime artifacts');
  });
  const cacheRead = mock.fn(cache.readCachedBuildEntry);
  const restoreExports = [
    replaceExport(builder, 'createPackBuilder', forbidden),
    replaceExport(projector, 'readCatalogHooksMeta', forbidden),
    replaceExport(projector, 'readCatalogCrowdMeta', forbidden),
    replaceExport(glb, 'readGlbAshfoxMeta', forbidden),
    replaceExport(cache, 'readCachedBuildEntry', cacheRead),
  ];
  const snapshot = readSnapshot(workspace);
  const options = {
    sdk: SDK_TARGETS,
    cacheDir: path.join(snapshot.root, '.ashfox-cache', 'sdk-probe'),
  };
  try {
    const cold = await compileNodeBundle(snapshot, 'sdk-cache-probe', undefined, options);
    assert.equal(cacheRead.mock.callCount(), 2);
    assert.ok(cacheRead.mock.calls.every((call) => call.result === null));
    cacheRead.mock.resetCalls();
    const warm = await compileNodeBundle(snapshot, 'sdk-cache-probe', undefined, options);
    assert.equal(cacheRead.mock.callCount(), 2);
    assert.ok(cacheRead.mock.calls.every((call) => call.result !== null));
    assert.ok(cold.sdk && warm.sdk);
    sdkWithoutBanners(cold.sdk, ['tideline_heron', 'wind_tunnel']);
    assert.deepEqual(sdkFileDigests(cold.sdk), sdkFileDigests(warm.sdk));
    assert.equal(forbidden.mock.callCount(), 0);
  } finally {
    for (const restore of restoreExports) restore();
  }
};

const publicationBundle = (
  snapshot: Snapshot,
  generation: string,
  sdk?: CompiledBundle['sdk'],
): CompiledBundle => {
  const catalog: CompiledBundle['catalog'] = { ...BUNDLE_CATALOG, assets: [] };
  const bytes = Buffer.from(json(catalog));
  const catalogHash = digest(bytes);
  const receipt: CompiledBundle['receipt'] = {
    ...BUNDLE_RECEIPT,
    sourceHash: snapshot.hash,
    requestKey: digest(generation),
    toolchain: 'sdk-publication-test',
    catalogHash,
    files: [{ path: 'catalog.json', sha256: catalogHash, byteLength: bytes.length }],
  };
  return {
    catalog,
    receipt,
    bundleHash: bundleHashOf(receipt),
    artifacts: [{ path: 'catalog.json', bytes }],
    sdk,
  };
};

const assertGeneration = (output: string, bundle?: CompiledBundle): void => {
  const sdk = path.join(output, 'sdk');
  if (bundle) assert.equal(verifyCurrent(output).bundleHash, bundle.bundleHash);
  else assert.equal(fs.existsSync(path.join(output, 'current.json')), false);
  const files = bundle?.sdk ?? [];
  if (files.length === 0) assert.equal(fs.existsSync(sdk), false);
  else {
    assert.deepEqual(fs.readdirSync(sdk).sort(), files.map((file) => file.fileName).sort());
    for (const file of files)
      assert.equal(fs.readFileSync(path.join(sdk, file.fileName), 'utf8'), file.content);
  }
  assert.ok(!fs.readdirSync(output).some((name) => /^\.(pending|current)-/u.test(name)));
};

const failRename = (
  snapshot: Snapshot,
  bundle: CompiledBundle,
  matches: (source: fs.PathLike, target: fs.PathLike) => boolean,
): void => {
  const rename = fs.renameSync;
  const failure = new Error('injected publication rename failure');
  let injected = false;
  const fault = mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    if (!injected && matches(source, target)) {
      injected = true;
      throw failure;
    }
    rename(source, target);
  });
  try {
    assert.throws(
      () => publishBundle(snapshot, bundle),
      (error) => error === failure,
    );
    assert.ok(injected);
  } finally {
    fault.mock.restore();
  }
};

const failStagedSdkWrite = (snapshot: Snapshot, bundle: CompiledBundle): void => {
  const open = fs.openSync;
  const failure = new Error('injected staged SDK write failure');
  const fault = mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    const [file] = args;
    if (typeof file === 'string' && path.basename(file) === 'ashfox_actor.gd') throw failure;
    return open(...args);
  });
  try {
    assert.throws(
      () => publishBundle(snapshot, bundle),
      (error) => error === failure,
    );
  } finally {
    fault.mock.restore();
  }
};

const exerciseSdkPublication = async (workspace: string): Promise<void> => {
  const snapshot = readSnapshot(workspace);
  const output = path.join(snapshot.root, snapshot.config.build.directory);
  const sdk = path.join(output, 'sdk');
  const pointer = path.join(output, 'current.json');
  const previous = publicationBundle(snapshot, 'previous', [
    { target: 'three', fileName: 'ashfox-three.ts', content: 'previous three' },
    { target: 'unity', fileName: 'AshfoxRuntime.cs', content: 'previous unity runtime' },
    { target: 'unity', fileName: 'AshfoxAssetActor.cs', content: 'previous unity actor' },
  ]);
  const next = publicationBundle(snapshot, 'next', [
    { target: 'three', fileName: 'ashfox-three.ts', content: 'next three' },
    { target: 'godot', fileName: 'ashfox_runtime.gd', content: 'next godot runtime' },
    { target: 'godot', fileName: 'ashfox_actor.gd', content: 'next godot actor' },
  ]);
  const bare = publicationBundle(snapshot, 'bare');
  const pointerPromotion = (_source: fs.PathLike, target: fs.PathLike) => target === pointer;
  await withOutputLocks(snapshot, async () => {
    // Failure during the first publication leaves neither a pointer nor an orphan SDK.
    failRename(snapshot, previous, pointerPromotion);
    assertGeneration(output);
    publishBundle(snapshot, previous);
    const originalPointer = fs.readFileSync(pointer, 'utf8');
    const assertPrevious = () => {
      assert.equal(fs.readFileSync(pointer, 'utf8'), originalPointer);
      assertGeneration(output, previous);
    };

    // A failure while writing the last of several staged files must not retire the previous SDK.
    failStagedSdkWrite(snapshot, next);
    assertPrevious();
    // Both swap boundaries and the current pointer's commit can fail independently.
    failRename(snapshot, next, (source) => source === sdk);
    assertPrevious();
    failRename(snapshot, next, (_source, target) => target === sdk);
    assertPrevious();
    failRename(snapshot, next, pointerPromotion);
    assertPrevious();

    // The pointer's exclusive temporary-file write may also fail before promotion.
    fs.writeFileSync(path.join(output, `.current-${process.pid}.json`), 'occupied');
    assert.throws(() => publishBundle(snapshot, next), { code: 'EEXIST' });
    assertPrevious();

    // Retiring the SDK without a replacement is part of the same transaction.
    failRename(snapshot, bare, pointerPromotion);
    assertPrevious();
    publishBundle(snapshot, next);
    assertGeneration(output, next);
    publishBundle(snapshot, bare);
    assertGeneration(output, bare);
    // An existing pointer with no SDK must survive failed SDK promotion as well.
    failRename(snapshot, next, pointerPromotion);
    assertGeneration(output, bare);
  });
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-cli-'));
  try {
    assertEmptySdkTargetsRejected(path.join(temp, 'missing', '.ashfoxworkspace'));
    assertCatalogSdkUsesIdsOnly();
    const wsDir = path.join(temp, 'ws');
    fs.mkdirSync(path.join(wsDir, 'assets/models'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'assets/sounds'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'docs/showcase/assets/models/tideline_heron.ashfox'),
      path.join(wsDir, 'assets/models/tideline_heron.ashfox'),
    );
    fs.copyFileSync(
      path.join(REPO_ROOT, 'docs/showcase/assets/sounds/wind_tunnel.ashfox'),
      path.join(wsDir, 'assets/sounds/wind_tunnel.ashfox'),
    );
    const wsPath = path.join(wsDir, '.ashfoxworkspace');
    fs.writeFileSync(wsPath, makeWorkspaceConfig());
    await exerciseSdkPublication(wsPath);
    await exerciseSdkCache(wsPath);

    // Comma-separated and repeatable --sdk selections combine and deduplicate.
    const buildA = runCli(
      'build',
      wsPath,
      '--sdk',
      ' godot, three ',
      '--sdk',
      'unity,godot',
      '--json',
    );
    assert.equal(buildA.status, 0, buildA.stdout + buildA.stderr);
    const parsedA = JSON.parse(buildA.stdout) as { ok: boolean; result: { sdk: string[] } };
    assert.equal(parsedA.ok, true);
    const sdkDir = path.join(wsDir, 'dist/build/sdk');
    const expectedSdkFiles = [
      'ashfox-three.ts',
      'AshfoxRuntime.cs',
      'AshfoxAssetActor.cs',
      'AshfoxVolumeFeature.cs',
      'AshfoxParticles.shader',
      'AshfoxVolume.shader',
      'AshfoxCamera.shader',
      'AshfoxSsr.shader',
      'AshfoxWorldWater.shader',
      'AshfoxWorldSky.shader',
      'AshfoxWorldTerrainArray.shader',
      'AshfoxPointDepth.shader',
      'AshfoxWorldFoliageMask.shader',
      'AshfoxWorldLeafBlock.shader',
      'AshfoxWorldGrade.shader',
      'ashfox_runtime.gd',
      'ashfox_actor.gd',
      'ashfox_world_water.gdshader',
      'ashfox_world_sky.gdshader',
    ];
    assert.deepEqual(
      parsedA.result.sdk.map((file) => path.basename(file)),
      expectedSdkFiles,
    );
    assert.deepEqual(fs.readdirSync(sdkDir).sort(), [...expectedSdkFiles].sort());
    const threeTextA = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
    assert.match(threeTextA, /createAshfoxRuntime/);
    assert.match(threeTextA, /tideline_heron/);
    assert.match(threeTextA, /getHitZone/);
    assert.match(threeTextA, /setDamageState/);
    assert.match(threeTextA, /equip\(/);

    // 2. Warm CLI build in reversed target order yields byte-identical output for every file.
    const coldDigests = expectedSdkFiles.map((file) =>
      digest(fs.readFileSync(path.join(sdkDir, file))),
    );
    const buildB = runCli('build', wsPath, '--sdk', 'godot,unity,three', '--json');
    assert.equal(buildB.status, 0, buildB.stdout + buildB.stderr);
    assert.deepEqual(fs.readdirSync(sdkDir).sort(), [...expectedSdkFiles].sort());
    assert.deepEqual(
      expectedSdkFiles.map((file) => digest(fs.readFileSync(path.join(sdkDir, file)))),
      coldDigests,
    );

    // 3. `ashfox check <buildDir>` succeeds alongside generated sdk/ files.
    const checkBuild = runCli('check', path.join(wsDir, 'dist/build'), '--json');
    assert.equal(checkBuild.status, 0, checkBuild.stdout + checkBuild.stderr);

    // 4. `.ashfoxworkspace` `sdk` array field triggers SDK generation without --sdk flag.
    const wsCfgDir = path.join(temp, 'ws_cfg');
    fs.cpSync(wsDir, wsCfgDir, { recursive: true, filter: (p) => !p.includes('dist') });
    const wsCfgPath = path.join(wsCfgDir, '.ashfoxworkspace');
    fs.writeFileSync(wsCfgPath, makeWorkspaceConfig(['three', 'godot']));
    const buildCfg = runCli('build', wsCfgPath, '--json');
    assert.equal(buildCfg.status, 0, buildCfg.stdout + buildCfg.stderr);
    assert.deepEqual(fs.readdirSync(path.join(wsCfgDir, 'dist/build/sdk')).sort(), [
      'ashfox-three.ts',
      'ashfox_actor.gd',
      'ashfox_runtime.gd',
      'ashfox_world_sky.gdshader',
      'ashfox_world_water.gdshader',
    ]);

    // 5. Invalid --sdk target fails with exit code 2.
    const badSdk = runCli('build', wsPath, '--sdk', 'unreal', '--json');
    assert.equal(badSdk.status, 2);

    // 6. `ashfox docs sdk` & `ashfox doctor --json` expose SDK topic and targets.
    const docRes = runCli('docs', 'sdk', '--json');
    assert.equal(docRes.status, 0, docRes.stderr);
    const docParsed = JSON.parse(docRes.stdout) as { ok: boolean; result: { markdown: string } };
    assert.equal(docParsed.ok, true);
    assert.match(docParsed.result.markdown, /createAshfoxRuntime/);

    const doctorRes = runCli('doctor', '--json');
    assert.equal(doctorRes.status, 0, doctorRes.stderr);
    const doctorParsed = JSON.parse(doctorRes.stdout) as {
      result: { sdk: { targets: string[] }; usage: string };
    };
    assert.deepEqual(doctorParsed.result.sdk.targets, ['three', 'unity', 'godot']);
    assert.match(doctorParsed.result.usage, /--sdk three\|unity\|godot/);

    console.log('ashfox runtime SDK CLI integration tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
