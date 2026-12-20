import './groupedcamera';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInThisContext } from 'node:vm';
import * as THREE from 'three';
import {
  checkSnapshot,
  compileNodeBundle,
  narrowSnapshotToEntries,
  prepareWorldSnapshot,
  readSnapshot,
} from '@ashfox/asset-build';
import { decodePngBytesRgba, readWorldManifest } from '@ashfox/engine-core';
import {
  worldModelBindings,
  worldModelFiles,
  worldNpcFile,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import { buildWorldGltfBundle } from '@ashfox/engine-core/exports/world';
import { decodeUtf8, isClosedContractRecord } from '@ashfox/internal-contracts';
import { readRenderControls } from '@ashfox/render-core/observation/contract';
import { buildWorldManifestJson } from '../../../../packages/engine-core/src/export/targets/gltf/world/worldChunk';
import { WORLD_WIRE_FIXTURE } from '../../../../packages/engine-core/tests/project/worldwirefix';
import { testCameraResolver } from '../../../../packages/engine-core/tests/support/camera';
import type { createAshfoxRuntime } from '../../../../packages/library/sdk/three/adapters/v185';
import { renderWorldTopMedia } from '../../src/observe/operations';
import {
  prepareObservation,
  readObservationFileSnapshot,
  sealObservation,
} from '../../src/observe/prepare';
import { buildPreviewView } from '../../src/observe/worldView';
import { writeWorldPreview } from './support/cameraPanel';
import { bundleWorldRender } from './support/worldcapture';

// 1. Browser bundle uses canonical SDK runtime with unified weather and life groups.
const verifyBundledLifeUpdate = async (): Promise<void> => {
  const source = await bundleWorldRender();
  assert.equal(source.includes('createRainStreaks'), false, 'no CPU rain in browser bundle');
  const observer = runInThisContext(`(() => { ${source}\nreturn WorldTextureTest; })()`) as {
    readonly createAshfoxRuntime: typeof createAshfoxRuntime;
  };
  const runtime = observer.createAshfoxRuntime({
    scene: new THREE.Scene(),
    loader: { loadAsync: async () => ({ scene: new THREE.Group(), animations: [] }) as never },
  });
  try {
    const world = await runtime.loadWorld('bundled_probe', {
      manifest: {
        ...WORLD_WIRE_FIXTURE,
        id: 'bundled_probe',
        size: 64,
        chunkSize: 64,
        chunksPerAxis: 1,
        chunks: [{ cx: 0, cz: 0 }],
      } as never,
      streamSidecars: false,
      enableAtmosphere: true,
    });
    world.updateStill(new THREE.PerspectiveCamera(), 1);
    assert.ok(world.root.getObjectByName('ashfoxWorldLife')?.visible);
    assert.equal(world.root.getObjectByName('ashfoxWorldWeather'), world.weather?.group);
    assert.equal(world.root.getObjectByName('ashfoxWorldRain'), undefined);
  } finally {
    runtime.dispose();
  }
};

// 2. Resolved camera / exposure transport & manifest parity.
for (const viewKind of ['model', 'structure'] as const) {
  assert.equal(
    buildPreviewView({ name: 'asset', resolvedCamera: testCameraResolver().resolve(viewKind, 0) })
      .resolvedCamera?.viewKind,
    viewKind,
  );
}

{
  const source = `ashfox 1 world tidal_glass {
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
}`;
  const authored = source.replace(
    /}$/,
    `\nlook {preset = sunlit_voxel;}\ncamera { preset = fixed_exposure; ev_compensation = 0; }\npreview moon { look = moonlit_lantern; }\npreview lifted { look = moonlit_lantern; camera { ev_compensation = 0.25; } }\n}`,
  );
  const snapshot = sealObservation({ source: authored, name: 'tidal_glass.ashfox' });
  const plain = prepareWorldSnapshot(snapshot, undefined, { previewViews: ['moon', 'lifted'] });
  const json = buildWorldManifestJson(plain.world, [], false, []);
  const wire = readWorldManifest(JSON.parse(json));
  assert.equal(wire.cameraSpawn?.camera.exposure.targetEv, 0);
  assert.deepEqual(
    wire.previews?.map((p) => p.camera.exposure.targetEv),
    [0.6, 0.85],
  );
  const flagged = prepareWorldSnapshot(snapshot, undefined, {
    previewViews: ['moon', 'lifted'],
    controls: readRenderControls({ look: 'sunlit_voxel', cameraSet: ['ev=-0.5'] }),
  });
  assert.deepEqual(
    flagged.declarations.previews.map((p) => p.resolvedCamera?.exposure.targetEv),
    [-0.5, -0.5],
  );
  assert.equal(buildWorldManifestJson(flagged.world, [], false, []), json);

  const defaultView = (text: string, controls?: ReturnType<typeof readRenderControls>) =>
    prepareWorldSnapshot(sealObservation({ source: text, name: 'tidal_glass.ashfox' }), undefined, {
      previewViews: ['default'],
      controls,
    }).declarations.previews.find((p) => p.name === 'default')!;
  assert.equal(
    JSON.stringify(
      defaultView(
        source,
        readRenderControls({ cameraPreset: 'portrait_subject', quality: 'high' }),
      ),
    ),
    JSON.stringify(
      defaultView(
        writeWorldPreview(
          writeWorldPreview(source, 'default', 'preset', 'portrait_subject'),
          'default',
          'quality',
          'high',
        ),
      ),
    ),
  );
}

// 3. Top-down CPU map honors exposure compensation while preserving alpha.
{
  const map = (ev: number) =>
    `preview map { camera = top; size = (96, 64); background = transparent; camera { ev_compensation = ${ev}; } }`;
  const source = `ashfox 1 world map_test {
 camera { fov = 35; focus = distance; }
 terrain { size = 64u; chunk_size = 32u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
 ${map(0)}
 ${map(-2).replace('preview map', 'preview dim')}
}`;
  const asset = prepareWorldSnapshot(
    sealObservation({ source, name: 'map_test.ashfox' }),
    undefined,
    {
      previewViews: ['map', 'dim'],
    },
  );
  const capture = (name: string) =>
    Buffer.from(
      decodePngBytesRgba(
        renderWorldTopMedia(
          asset.world,
          buildPreviewView(asset.declarations.previews.find((p) => p.name === name)),
        ),
      )!.rgba,
    );
  const normal = capture('map');
  const dim = capture('dim');
  assert.notDeepEqual(normal, dim);
  assert.deepEqual(
    normal.filter((_, i) => i % 4 === 3),
    dim.filter((_, i) => i % 4 === 3),
  );
}

// 4. Resolved std asset life model sidecars, effective overrides, cache, and controls.
const fixtureRoot = path.resolve(__dirname, './support/fixtures/harbor');

const copyFixture = (dst: string, mutate?: (dir: string) => void): string => {
  fs.cpSync(fixtureRoot, dst, { recursive: true });
  mutate?.(dst);
  const cfgPath = path.join(dst, '.ashfoxworkspace');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
    exports: { entry: { packageName: string } }[];
    settings?: AshfoxSettingsOverride;
  };
  cfg.exports = cfg.exports.filter((e) => e.entry.packageName === 'worlds');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return cfgPath;
};

const replaceText = (file: string, from: string, to: string): void => {
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), `expected ${from} in ${file}`);
  fs.writeFileSync(file, text.replace(from, to));
};

const inspectWorldNpcs = (bundle: Awaited<ReturnType<typeof compileNodeBundle>>) => {
  const manifestBytes = bundle.artifacts.find((a) => a.path.endsWith('.world.json'))!.bytes;
  const manifest = readWorldManifest(JSON.parse(decodeUtf8(manifestBytes)));
  const state = 'worldState' in manifest ? manifest.worldState : undefined;
  const bindings =
    isClosedContractRecord(state) && isClosedContractRecord(state.life)
      ? worldModelBindings(state.life)
      : [];
  const expected = bindings
    .flatMap((m) =>
      worldModelFiles(m).map((kind) => `assets/beacon_cove/${worldNpcFile(m.id, kind)}`),
    )
    .sort();
  const actual = bundle.artifacts
    .filter((a) => a.path.includes('/npcs/'))
    .map((a) => a.path)
    .sort();
  assert.deepEqual(actual, expected);
  return { bindings, actual };
};

const observeNpcCompilerCalls = async <T>(run: () => Promise<T>) => {
  const worldEntry = require(require.resolve('@ashfox/asset-build/entries/world')) as {
    createWorldNpcCompiler: typeof import('../../../../packages/asset-build/src/node/worldImports').createWorldNpcCompiler;
  };
  const desc = Object.getOwnPropertyDescriptor(worldEntry, 'createWorldNpcCompiler')!;
  const orig = worldEntry.createWorldNpcCompiler;
  const calls: {
    entryImports: readonly { readonly kind: string; readonly path: string }[];
    settings: AshfoxSettingsOverride | undefined;
  }[] = [];
  Object.defineProperty(worldEntry, 'createWorldNpcCompiler', {
    configurable: true,
    enumerable: true,
    value: (signal?: AbortSignal) => {
      const compile = orig(signal);
      return async (
        world: Parameters<typeof compile>[0],
        models: Parameters<typeof compile>[1],
        sources: Parameters<typeof compile>[2],
      ) => {
        calls.push({ entryImports: world.source.entryImports, settings: sources.settings });
        return compile(world, models, sources);
      };
    },
  });
  try {
    return { result: await run(), calls };
  } finally {
    Object.defineProperty(worldEntry, 'createWorldNpcCompiler', desc);
  }
};

const shrinkBeaconTerrain = (root: string, dropSettlement = false): void => {
  const file = path.join(root, 'assets/worlds/beacon_cove.ashfox');
  replaceText(file, '  trees { query = { all = [tree, halophyte]; }; }\n', '');
  replaceText(
    file,
    'seed = 71; size = 128u; chunk_size = 64u;',
    'seed = 71; size = 64u; chunk_size = 64u; chunk_quads = 4;',
  );
  replaceText(
    file,
    'scatter needles { asset = wild_tree; biome = any; density = 0.14; min_spacing = 10; avoid = [settlements, roads]; }',
    '',
  );
  if (!dropSettlement) {
    replaceText(
      file,
      'buildings { beacon_hall as alpha; beacon_hall as gamma; }',
      'buildings { beacon_hall as alpha; }',
    );
    return;
  }
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(
    file,
    text
      .replace(/  settlement station \{[\s\S]*?  \}\n/, '')
      .replace(/  import "\.\.\/structures\/beacon_hall\.ashfox" as beacon_hall;\n/, '')
      .replace(/  import "\.\.\/models\/[^\n]*\n/g, '')
      .replace(
        'import "../module/port/colony.ashfox" as colony;',
        'import "../module/port/basin.ashfox" as basin;',
      ),
  );
};

const readWorldOnlySnapshot = (cfgPath: string) => {
  const full = readSnapshot(cfgPath);
  const narrowed = narrowSnapshotToEntries(full, ['assets/worlds/beacon_cove.ashfox']);
  const exports = full.config.exports.filter((e) => e.entry.packageName === 'worlds');
  const configuration = JSON.stringify({ ...narrowed.config, exports });
  return { ...narrowed, configuration, config: { ...narrowed.config, exports } };
};

const verifyStdAssetWorldNpcs = async (): Promise<void> => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-npc-')));
  try {
    const stdDir = path.join(dir, 'std');
    const cacheDir = path.join(dir, 'cache');
    const trimToVehicle = (root: string): void => {
      shrinkBeaconTerrain(root);
      replaceText(path.join(root, 'assets/module/port/colony.ashfox'), 'flock = gull_drone;\n', '');
      replaceText(
        path.join(root, 'assets/module/port/colony.ashfox'),
        'population = [deck_pilot, deck_medic]; vehicles = [skiff_cart];',
        'vehicles = [skiff_cart];',
      );
      for (const imp of ['harbor_pilot', 'harbor_medic', 'gull_drone']) {
        replaceText(
          path.join(root, 'assets/worlds/beacon_cove.ashfox'),
          `import "../models/${imp}.ashfox" as ${imp};\n`,
          '',
        );
      }
    };
    const useStdBarrel = (root: string): void => {
      trimToVehicle(root);
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        'import "../models/dock_skiff.ashfox" as dock_skiff;',
        'import "std/asset/furniture/barrel" as barrel;',
      );
      replaceText(
        path.join(root, 'assets/module/port/colony.ashfox'),
        'model = dock_skiff;',
        'model = barrel;',
      );
    };
    const stdCfg = copyFixture(stdDir, useStdBarrel);
    const snap = readWorldOnlySnapshot(stdCfg);
    const { result: cold, calls: coldCalls } = await observeNpcCompilerCalls(() =>
      compileNodeBundle(snap, 'worldshot-npc', undefined, { cacheDir, offloadSingleTask: true }),
    );
    const coldInfo = inspectWorldNpcs(cold);
    assert.ok(coldInfo.bindings.some((b) => b.id === 'barrel'));
    assert.ok(!coldInfo.bindings.some((b) => b.id === 'dock_skiff'));
    const barrelBytes = cold.artifacts.find((a) => a.path.endsWith('/npcs/barrel.glb'))!.bytes;
    assert.equal(
      new DataView(barrelBytes.buffer, barrelBytes.byteOffset, 4).getUint32(0, true),
      0x46546c67,
    );
    assert.equal(coldCalls.length, 1);
    assert.deepEqual(
      coldCalls[0]!.entryImports.find((imp) => imp.path === 'std/asset/furniture/barrel'),
      { kind: 'model', path: 'std/asset/furniture/barrel' },
    );
    assert.equal(coldCalls[0]!.settings, undefined);

    const warm = await compileNodeBundle(snap, 'worldshot-npc', undefined, {
      cacheDir,
      offloadSingleTask: true,
    });
    assert.equal(warm.bundleHash, cold.bundleHash);
    assert.equal(warm.receipt.requestKey, cold.receipt.requestKey);
    assert.deepEqual(warm.receipt.files, cold.receipt.files);
    assert.deepEqual(inspectWorldNpcs(warm), coldInfo);

    const overrideDir = path.join(dir, 'override');
    const overrideCfg = copyFixture(overrideDir, (root) => {
      useStdBarrel(root);
      const cfgPath = path.join(root, '.ashfoxworkspace');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
        settings?: AshfoxSettingsOverride;
      };
      cfg.settings = { blocks: { tilePx: 128 } };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    });
    const { result: overridden, calls: overrideCalls } = await observeNpcCompilerCalls(() =>
      compileNodeBundle(readWorldOnlySnapshot(overrideCfg), 'worldshot-npc', undefined, {
        cacheDir,
        offloadSingleTask: true,
        settings: { blocks: { tilePx: 64 } },
      }),
    );
    assert.deepEqual(inspectWorldNpcs(overridden).actual, coldInfo.actual);
    assert.equal(overrideCalls.length, 1);
    assert.deepEqual(overrideCalls[0]!.settings, { blocks: { tilePx: 64 } });
    assert.notEqual(overridden.receipt.requestKey, cold.receipt.requestKey);
    assert.notEqual(overridden.bundleHash, cold.bundleHash);

    const localCfg = copyFixture(path.join(dir, 'local'), trimToVehicle);
    const localInfo = inspectWorldNpcs(
      await compileNodeBundle(readWorldOnlySnapshot(localCfg), 'worldshot-npc', undefined, {
        noCache: true,
      }),
    );
    assert.ok(localInfo.bindings.some((b) => b.id === 'dock_skiff'));
    assert.ok(!localInfo.bindings.some((b) => b.id === 'barrel'));

    const noNpcCfg = copyFixture(path.join(dir, 'none'), (root) => {
      trimToVehicle(root);
      replaceText(
        path.join(root, 'assets/module/port/colony.ashfox'),
        'vehicles = [skiff_cart];',
        '',
      );
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        'import "../models/dock_skiff.ashfox" as dock_skiff;\n',
        '',
      );
    });
    const noNpcInfo = inspectWorldNpcs(
      await compileNodeBundle(readWorldOnlySnapshot(noNpcCfg), 'worldshot-npc', undefined, {
        noCache: true,
      }),
    );
    assert.deepEqual(noNpcInfo.actual, []);
    assert.deepEqual(noNpcInfo.bindings, []);

    const missingCfg = copyFixture(path.join(dir, 'missing'), (root) => {
      trimToVehicle(root);
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        'import "../models/dock_skiff.ashfox" as dock_skiff;\n',
        '',
      );
    });
    await assert.rejects(
      () =>
        compileNodeBundle(readWorldOnlySnapshot(missingCfg), 'worldshot-npc', undefined, {
          noCache: true,
        }),
      /missing dock_skiff/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const verifyObservationFloraAtlas = async (): Promise<void> => {
  const floraPng = (textures: readonly { readonly path: string; readonly bytes: Uint8Array }[]) =>
    textures.find((t) => t.path === 'chunks/textures/flora_base.png')!.bytes;

  // Custom flora world matches full build cells/slots/atlas bytes and strips raster methods for transfer.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-flora-')));
  try {
    const cfgPath = copyFixture(dir, (root) => {
      shrinkBeaconTerrain(root, true);
      replaceText(
        path.join(root, 'assets/worlds/beacon_cove.ashfox'),
        '  preview approach {',
        '  preview map { camera = top; size = (96, 64); }\n  preview approach {',
      );
    });
    const beaconFile = path.join(dir, 'assets/worlds/beacon_cove.ashfox');
    const fullCompiled = checkSnapshot(readWorldOnlySnapshot(cfgPath));
    const fullWorld = fullCompiled.products.find((p) => p.kind === 'world')!.world;
    const fullFloraPng = floraPng(buildWorldGltfBundle(fullWorld).textures);

    const obsSnap = readObservationFileSnapshot(beaconFile);
    const obs = await prepareObservation(obsSnap, { previewViews: ['approach'] });
    const obsWorld = obs.worldView!.world;
    const obsFloraPng = floraPng(obs.worldView!.bundles.get('approach')!.textures);
    assert.deepEqual(obsWorld.flora.cells, fullWorld.flora.cells);
    assert.ok(obsWorld.flora.cells.includes('kelp_fan'));
    assert.equal(Buffer.compare(Buffer.from(obsFloraPng), Buffer.from(fullFloraPng)), 0);
    assert.equal('floraSprites' in obsWorld, false);
    const cloned = structuredClone(obs);
    assert.equal('floraSprites' in cloned.worldView!.world, false);

    // Top-only view on custom flora world keeps flora cells, skips bundles, and stays transferable.
    const topObs = await prepareObservation(obsSnap, { previewViews: ['map'] });
    assert.equal(topObs.worldView!.bundles.size, 0);
    assert.deepEqual(topObs.worldView!.world.flora.cells, fullWorld.flora.cells);
    assert.equal('floraSprites' in topObs.worldView!.world, false);
    assert.equal('floraSprites' in structuredClone(topObs).worldView!.world, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // Standard-only world builds matching flora atlas and strips floraSprites.
  const stdSource = `ashfox 1 world std_flora {
 terrain { size = 64u; chunk_size = 64u; chunk_quads = 4; seed = 11; edge = ocean; sea_level = 6; hydrology { rivers = 0; lakes = false; } }
 region island { landform = island; at = (0, 0); radius = 14; elevation = 10; climate = temperate; }
 preview approach { camera = perspective; at = (20, 14, 20); target = (0, 8, 0); size = (160, 120); }
}`;
  const stdSnap = sealObservation({ source: stdSource, name: 'std_flora.ashfox' });
  const stdFull = prepareWorldSnapshot(stdSnap);
  const stdObs = await prepareObservation(stdSnap, { previewViews: ['approach'] });
  assert.deepEqual(stdObs.worldView!.world.flora.cells, stdFull.world.flora.cells);
  assert.equal(
    Buffer.compare(
      Buffer.from(floraPng(stdObs.worldView!.bundles.get('approach')!.textures)),
      Buffer.from(floraPng(buildWorldGltfBundle(stdFull.world).textures)),
    ),
    0,
  );
  assert.equal('floraSprites' in stdObs.worldView!.world, false);
  assert.equal('floraSprites' in structuredClone(stdObs).worldView!.world, false);
};

verifyBundledLifeUpdate()
  .then(verifyStdAssetWorldNpcs)
  .then(verifyObservationFloraAtlas)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
