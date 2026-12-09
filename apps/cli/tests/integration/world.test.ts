import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli, runJson } from './support/clispawn';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';

// World CLI docs, check, top renders and invalid previews. Split by case: each perspective
// view renders in its own file (worldrender, worldrear, worldtrans, worldviews, worldback),
// builds in worldbuild.test.ts.
const runTests = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-cli-'));
  try {
    const docsRes = runJson('docs', 'world', '--json');
    assert.equal(docsRes.ok, true);
    assert.equal(docsRes.result.topic, 'world');

    const worldPath = writeGreenvaleWorkspace(temp);

    const checkRes = runJson('check', worldPath, '--json', '--no-cache');
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.kind, 'world');
    assert.equal(checkRes.result.stats.chunks, 4);
    assert.equal(checkRes.result.audit.passed, true);

    // Renders run one at a time: the test pool owns parallelism, so no unit fans out its own.
    const topPng = path.join(temp, 'top.png');
    const r1 = runCli('render', worldPath, '--output', topPng);
    assert.equal(r1.status, 0, r1.stdout + r1.stderr);
    assert.ok(isPngBytes(fs.readFileSync(topPng)));
    const widePng = path.join(temp, 'top-wide.png');
    const wide = runCli('render', worldPath, '--view', 'top_wide', '--output', widePng);
    assert.equal(wide.status, 0, wide.stdout + wide.stderr);
    const wideBytes = fs.readFileSync(widePng);
    assert.ok(isPngBytes(wideBytes));
    assert.equal(wideBytes.readUInt32BE(16), 320);
    assert.equal(wideBytes.readUInt32BE(20), 200);

    const badGifPath = path.join(temp, 'assets/worlds/bad-gif.ashfox');
    fs.writeFileSync(
      badGifPath,
      `ashfox 1
world bad_gif {
  terrain { size = 64u; chunk_size = 64u; seed = 1; }
  preview anim { kind = gif; camera = perspective; }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; }
}`,
      'utf8',
    );
    const badGifRes = runCli('check', badGifPath, '--json', '--no-cache');
    assert.notEqual(badGifRes.status, 0);
    assert.match(badGifRes.stdout + badGifRes.stderr, /gif/i);

    const badCamPath = path.join(temp, 'assets/worlds/bad-cam.ashfox');
    fs.writeFileSync(
      badCamPath,
      `ashfox 1
world bad_cam {
  terrain { size = 64u; chunk_size = 64u; seed = 1; }
  preview under { camera = bottom; }
  region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; }
}`,
      'utf8',
    );
    const badCamRes = runCli('check', badCamPath, '--json', '--no-cache');
    assert.notEqual(badCamRes.status, 0);
    assert.match(badCamRes.stdout + badCamRes.stderr, /bottom/i);

    const badBgPath = path.join(temp, 'assets/worlds/bad-bg.ashfox');
    fs.writeFileSync(
      badBgPath,
      `ashfox 1\nworld bad_bg { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview chk { background = checker; } region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }`,
      'utf8',
    );
    const badBgRes = runCli('check', badBgPath, '--json', '--no-cache');
    assert.notEqual(badBgRes.status, 0);
    assert.match(badBgRes.stdout + badBgRes.stderr, /checker/i);

    const badWetPath = path.join(temp, 'assets/worlds/bad-wet.ashfox');
    fs.writeFileSync(
      badWetPath,
      `ashfox 1\nworld bad_wet { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview soaked { weather = rain; wetness = 1.5; } region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }`,
      'utf8',
    );
    const badWetRes = runCli('check', badWetPath, '--json', '--no-cache');
    assert.notEqual(badWetRes.status, 0);
    assert.match(badWetRes.stdout + badWetRes.stderr, /wetness out of range/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

runTests()
  .then(() => {
    console.log('world cli tests ok');
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
