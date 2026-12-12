import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { assertUnityEntryKeys, unityFields } from './support/sdkreal';
import { withSdkWorld } from './support/sdkworld';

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

withSdkWorld(checkWorldDataContracts)
  .then(() => console.log('ashfox runtime SDK real-product parity tests ok (world data)'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
