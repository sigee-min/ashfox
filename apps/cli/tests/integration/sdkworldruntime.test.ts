import assert from 'node:assert/strict';
import path from 'node:path';
import { createFileLoader, fileFetch, loadThreeSdk, THREE } from './support/sdkreal';
import { withSdkWorld } from './support/sdkworld';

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

withSdkWorld(checkWorldRuntime)
  .then(() => console.log('ashfox runtime SDK real-product parity tests ok (world runtime)'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
