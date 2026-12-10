// Runtime SDKs against a REAL exported world: a CLI build of the frostspire_basin showcase world
// into a game pack, loaded through the generated three.js SDK with the real GLTFLoader, plus the
// Unity/Godot world data contracts checked against the same assets.json and .world.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertUnityEntryKeys,
  createFileLoader,
  fileFetch,
  loadThreeSdk,
  THREE,
  unityFields,
  withRealPack,
} from './support/sdkreal';

const checkWorldRuntime = async (packDir: string, sdkDir: string, manifest: any) => {
  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const diagnostics: Array<{ code: string; assetId?: string }> = [];
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifestUrl: path.join(packDir, 'assets.json'),
    fetchFn: fileFetch,
    loader: createFileLoader(),
    onDiagnostic: (d: { code: string; assetId?: string }) => diagnostics.push(d),
  });
  try {
    // The packed world entry resolves by id and loads its real horizon and chunk sidecars.
    const world = await runtime.loadWorld('frostspire_basin');
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    assert.equal(world.manifest.chunks.length, worldEntry.chunkCount);
    assert.equal(world.manifest.size, worldEntry.size);
    assert.ok(world.horizon.children.length > 0);
    world.dispose();
  } finally {
    runtime.dispose();
  }
};

const checkWorldDataContracts = (packDir: string, sdkDir: string, manifest: any) => {
  const cs = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const entryFields = unityFields(cs, 'AshfoxAssetEntry');
  const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
  assertUnityEntryKeys(entryFields, 'world', worldEntry);
  const world = JSON.parse(fs.readFileSync(path.join(packDir, worldEntry.meta), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxWorldManifest')) {
    assert.ok(field in world, `Unity AshfoxWorldManifest.${field} is absent from .world.json`);
  }
  const gd = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
  for (const [, key] of gd.matchAll(/manifest\.get\("(\w+)"/g)) {
    assert.ok(key! in world, `Godot reads world key "${key}" absent from .world.json`);
  }
  assert.match(gd, /AshfoxGameWire\.manifest_error\(parsed\)/, 'Godot validates assets.json');
  assert.match(gd, /for entry in manifest\["assets"\]:/);
};

withRealPack(
  {
    sources: [['worlds', 'frostspire_basin']],
    deps: [
      ['structures', 'tavern'],
      ['structures', 'blacksmith'],
      ['structures', 'thatch_cottage'],
      ['structures', 'timber_house'],
      ...[
        'norway_spruce',
        'scots_pine',
        'silver_birch',
        'alpine_snag',
        'english_oak',
        'orchard_tree',
      ].map((id) => ['structures', `trees/${id}`] as const),
      ...['natural_boulder', 'deadfall', 'shrub_hedge'].map(
        (id) => ['structures', `nature/${id}`] as const,
      ),
      ...['bridge_arch', 'bridge_timber', 'bridge_girder', 'bridge_ford'].map(
        (id) => ['structures', `civil/${id}`] as const,
      ),
      ['models', 'wall_lantern'],
      ['models', 'town_signpost'],
      ...['npc_merchant', 'npc_smith', 'npc_villager'].map(
        (id) => ['models', `npc/${id}`] as const,
      ),
    ],
    // The resident archetypes' shared gear, heads and motion modules.
    modules: ['npc_gear', 'npc_heads', 'npc_motion'].map((id) => ['npc', id] as const),
    assets: [
      {
        kind: 'world',
        id: 'world.frostspire_basin',
        source: 'frostspire_basin',
        path: 'worlds/frostspire',
      },
    ],
  },
  async (packDir, sdkDir, manifest) => {
    await checkWorldRuntime(packDir, sdkDir, manifest);
    checkWorldDataContracts(packDir, sdkDir, manifest);
  },
)
  .then(() => console.log('ashfox runtime SDK real-product parity tests ok (world)'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
