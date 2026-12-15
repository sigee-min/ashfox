import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertUnityEntryKeys,
  unityFields,
  createFileLoader,
  fileFetch,
  loadThreeSdk,
  THREE,
  withRealPack,
} from './support/sdkreal';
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
    const world = await runtime.loadWorld('lantern_harbor');
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    assert.equal(world.manifest.chunks.length, worldEntry.chunkCount);
    assert.equal(world.manifest.size, worldEntry.size);
    assert.ok(world.horizon.children.length > 0);
    world.dispose();
  } finally {
    runtime.dispose();
  }
};

withRealPack(
  {
    sources: ['worlds/lantern_harbor'],
    assets: [
      {
        kind: 'world',
        id: 'world.lantern_harbor',
        source: 'lantern_harbor',
        path: 'worlds/harbor',
      },
    ],
  },
  async (...args) => {
    checkWorldDataContracts(...args);
    await checkWorldRuntime(...args);
  },
).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
