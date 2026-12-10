import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJson } from './support/clispawn';
import { verifyWorldServerStructures, writeGreenvaleWorkspace } from './support/greenvale';

// World canopy build and world server; split from worldbuild.test.ts because neither needs the
// greenvale build, rebuilds or SDK that unit runs.
const runTests = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldbuild2-cli-'));
  try {
    const worldPath = writeGreenvaleWorkspace(temp);
    const canopyWorldPath = path.join(temp, 'assets/worlds/mist_sky.ashfox');
    fs.writeFileSync(
      canopyWorldPath,
      `ashfox 1
world mist_sky {
  terrain { size = 64u; chunk_size = 64u; seed = 5; }
  atmosphere { preset = golden_hour; valley_mist { altitude = 18; density = 0.35; } }
  region peak { landform = continent; at = (0, 0); radius = 32; elevation = 18; climate = temperate; }
}`,
      'utf8',
    );
    const canopyRes = runJson('build', canopyWorldPath, '--json', '--no-cache');
    assert.equal(canopyRes.ok, true);
    const canopyDir = canopyRes.result.exports[0].directory;
    const canopyManifest = JSON.parse(
      fs.readFileSync(path.join(canopyDir, 'mist_sky.world.json'), 'utf8'),
    ) as { canopyFile?: string };
    assert.equal(canopyManifest.canopyFile, 'world_canopy.glb');
    assert.ok(fs.existsSync(path.join(canopyDir, 'world_canopy.glb')));

    await verifyWorldServerStructures(worldPath);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('world canopy and server cli tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
