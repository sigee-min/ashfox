import { commandOutput, runJson } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';

// World CLI docs, check, the top_wide render and invalid previews.
const runTests = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-cli-'));
  try {
    const docsRes = await runJson('docs', 'world', '--json');
    assert.equal(docsRes.ok, true);
    assert.equal(docsRes.result.topic, 'world');

    const worldPath = writeGreenvaleWorkspace(temp);

    const checkRes = await runJson('check', worldPath, '--json', '--no-cache');
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.result.kind, 'world');
    assert.equal(checkRes.result.stats.chunks, 4);
    assert.equal(checkRes.result.audit.passed, true);

    const widePng = path.join(temp, 'top-wide.png');
    const wide = await commandOutput(
      ['render', worldPath, '--view', 'top_wide', '--output', widePng],
      { timeout: 300000 },
    );
    assert.equal(wide.status, 0, wide.stdout + wide.stderr);
    const wideBytes = fs.readFileSync(widePng);
    assertWorldPng(wideBytes, 320, 200, 'top_wide');
    assert.ok(isPngBytes(wideBytes));
    assert.equal(wideBytes.readUInt32BE(16), 320);
    assert.equal(wideBytes.readUInt32BE(20), 200);

    for (const [name, preview, diagnostic] of [
      ['gif', 'anim { kind = gif; camera = perspective; }', /gif/i],
      ['cam', 'under { camera = bottom; }', /bottom/i],
      ['bg', 'chk { background = checker; }', /checker/i],
      ['wet', 'soaked { weather = rain; wetness = 1.5; }', /wetness out of range/],
    ] as const) {
      const file = path.join(temp, 'assets/worlds', 'bad-' + name + '.ashfox');
      fs.writeFileSync(
        file,
        'ashfox 1\nworld bad_' +
          name +
          ' { terrain { size = 64u; chunk_size = 64u; seed = 1; } preview ' +
          preview +
          ' region core { landform = continent; at = (0, 0); radius = 32; elevation = 12; climate = temperate; } }',
      );
      const bad = await commandOutput(['check', file, '--json', '--no-cache'], { timeout: 300000 });
      assert.notEqual(bad.status, 0);
      assert.match(bad.stdout + bad.stderr, diagnostic);
    }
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
