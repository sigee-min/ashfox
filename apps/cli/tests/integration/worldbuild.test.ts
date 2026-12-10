import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJson } from './support/clispawn';
import { writeGreenvaleWorkspace } from './support/greenvale';

// World CLI build, warm rebuild and SDK; split from world.test.ts by case. The canopy build
// and world server, which need no greenvale build, run in worldbuild2.test.ts.
const runTests = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldbuild-cli-'));
  try {
    const worldPath = writeGreenvaleWorkspace(temp);
    const buildRes = runJson('build', worldPath, '--json', '--no-cache');
    assert.equal(buildRes.ok, true);
    const buildDir = path.join(temp, 'assets/dist/greenvale/build');
    const verifyRes = runJson('check', buildDir, '--json');
    assert.equal(verifyRes.ok, true);
    const exportDir = buildRes.result.exports[0].directory;
    assert.ok(fs.existsSync(path.join(exportDir, 'greenvale.world.json')));
    assert.ok(fs.existsSync(path.join(exportDir, 'world_horizon.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.glb')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.height.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.nav.bin')));
    assert.ok(fs.existsSync(path.join(exportDir, 'chunks/c_0_0.meta.json')));

    const warm1 = runJson('build', worldPath, '--json');
    const warm2 = runJson('build', worldPath, '--json');
    assert.equal(warm1.ok, true);
    assert.equal(warm2.ok, true);
    assert.equal(warm2.result.bundleHash, buildRes.result.bundleHash);

    const worldSdkRes = runJson('build', worldPath, '--sdk', 'three,unity,godot', '--json');
    assert.equal(worldSdkRes.ok, true);
    const sdkFiles = worldSdkRes.result.sdk as string[];
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox-three.ts')));
    assert.ok(sdkFiles.some((f) => f.endsWith('AshfoxRuntime.cs')));
    assert.ok(sdkFiles.some((f) => f.endsWith('ashfox_runtime.gd')));
    const threeSdkFile = sdkFiles.find((f) => f.endsWith('ashfox-three.ts'))!;
    assert.match(fs.readFileSync(threeSdkFile, 'utf8'), /loadWorld\(/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('world build cli tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
