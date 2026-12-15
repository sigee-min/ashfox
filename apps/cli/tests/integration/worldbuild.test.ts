import { runJson } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldbuild-cli-'));
const previous = process.env.ASHFOX_BLOCKS_TILE_PX;
void (async () => {
  try {
    process.env.ASHFOX_BLOCKS_TILE_PX = '16';
    fs.mkdirSync(path.join(temp, 'assets/worlds'), { recursive: true });
    const worldPath = path.join(temp, 'assets/worlds/greenvale.ashfox');
    fs.writeFileSync(
      worldPath,
      `ashfox 1
world greenvale {
  terrain { size = 64u; chunk_size = 64u; streaming = true; seed = 5; }
  look { preset = golden_hour; valley_mist { altitude = 18; density = 0.35; } }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`,
      'utf8',
    );
    const buildRes = await runJson('build', worldPath, '--json', '--no-cache');
    assert.equal(buildRes.ok, true);
    const buildDir = path.join(temp, 'assets/dist/greenvale/build');
    const verifyRes = await runJson('check', buildDir, '--json');
    assert.equal(verifyRes.ok, true);
    const exportDir = buildRes.result.exports[0].directory;
    assert.ok(fs.existsSync(path.join(exportDir, 'greenvale.world.json')));
    assert.ok(fs.existsSync(path.join(exportDir, 'world_horizon.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.height.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.nav.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.meta.json')));

    const canopyManifest = JSON.parse(
      fs.readFileSync(path.join(exportDir, 'greenvale.world.json'), 'utf8'),
    ) as { canopyFile?: string };
    assert.equal(canopyManifest.canopyFile, 'world_canopy.glb');
    assert.ok(fs.existsSync(path.join(exportDir, 'world_canopy.glb')));

    const populated = await runJson('build', worldPath, '--json');
    assert.equal(populated.ok, true);
    assert.equal(populated.result.bundleHash, buildRes.result.bundleHash);
    const worldSdkRes = await runJson('build', worldPath, '--sdk', 'three,unity,godot', '--json');
    assert.equal(worldSdkRes.ok, true);
    assert.equal(worldSdkRes.result.bundleHash, buildRes.result.bundleHash);
    const sdkFiles = worldSdkRes.result.sdk as string[];
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox-three.ts')));
    assert.ok(sdkFiles.some((f) => f.endsWith('AshfoxRuntime.cs')));
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox_runtime.gd')));
    const threeSdkFile = sdkFiles.find((f) => f.endsWith('ashfox-three.ts'))!;
    assert.match(fs.readFileSync(threeSdkFile, 'utf8'), /loadWorld\(/);

    console.log('world build cli tests ok');
  } finally {
    if (previous === undefined) delete process.env.ASHFOX_BLOCKS_TILE_PX;
    else process.env.ASHFOX_BLOCKS_TILE_PX = previous;
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
