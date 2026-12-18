'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPLE_SHARED_MODULE,
  APPLE_SPRITE_SOURCE,
  assertCheckError,
  checkOutput,
  commandOutput,
  showcaseSource,
  withTempDir,
} from './support/observecheck';
import { runeBricksSource } from './support/runebricks';

const input = {
  source: APPLE_SPRITE_SOURCE,
  name: 'sprites/apple.ashfox',
  files: { 'module/shared.ashfox': APPLE_SHARED_MODULE },
};

const bareBoxSource = (profileLine: string) => `ashfox 1
model box_demo {
  resource Rig : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton Skel : Rig { bind root { parent_origin = (0u, 0u, 0u); } }
  resource Surf : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface coat: Surf { material = opaque; texture atlas { background = bg; background_alpha = 255; palette { bg = #101014; tone = (#7a5230, #9a6e44, #bc8e60); } chart body { layout = box; fill = tone; } } }
  component Box { requires rig skeleton: Rig; requires surface skin: Surf; bind bone root to skeleton.root; geometry { bone root { cube body { at = (-4u, 0u, -4u); size = (8u, 8u, 8u); surface = skin.body; } } } }
  settings { density = 16; forward = north; ${profileLine} }
  skeleton = Skel; use model : Box { skeleton = Rig; skin = coat; }
}`;

void withTempDir('ashfox-observe-test-', async (temp) => {
  const ok = async (args: string[], stdin?: string | Buffer) => {
    const res = await commandOutput(args, { cwd: temp, stdin });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.bytes;
  };

  // 1. UTF-8 stdin validation, retired commands & malformed input-json.
  await assertCheckError(
    ['--stdin', '--json'],
    'observe.arguments',
    'Expected valid UTF-8 on stdin',
    Buffer.from([0xe2, 0x82]),
  );
  for (const retired of [
    'export',
    'capabilities',
    'verify',
    'audit',
    'inspect',
    'capture',
    'replay',
    'stdio',
  ]) {
    assert.equal((await commandOutput([retired], { cwd: temp })).status, 2, retired);
  }
  assert.equal(
    (await commandOutput(['check', '--input-json'], { cwd: temp, stdin: '{bad' })).status,
    2,
  );

  // 2. CRLF parity, oversized memory source, and path traversal fail-closed guards.
  const tile = showcaseSource('sprites/moss_brick.ashfox');
  fs.writeFileSync(path.join(temp, 'moss_brick.ashfox'), tile);
  const tileChecked = JSON.parse(String(await ok(['check', 'moss_brick.ashfox']))).result;
  const tilePng = await ok(['render', 'moss_brick.ashfox', '--view', 'inspect']);
  const crlf = tile.replaceAll('\n', '\r\n');
  assert.equal(
    JSON.parse(String(await checkOutput(['--stdin', '--name', 'moss_brick.ashfox'], crlf))).result
      .revision,
    tileChecked.revision,
  );
  assert.deepEqual(
    await ok(['render', '--stdin', '--name', 'moss_brick.ashfox', '--view', 'inspect'], crlf),
    tilePng,
  );
  await assertCheckError(
    ['--stdin', '--name', 'moss_brick.ashfox', '--json'],
    'observe.source',
    'Missing or oversized memory source: moss_brick.ashfox',
    tile + '\r\n'.repeat(131072),
  );

  for (const badKey of [
    'bad/../module/shared.ashfox',
    '/module/shared.ashfox',
    'module\\shared.ashfox',
  ]) {
    await assertCheckError(
      ['--input-json'],
      'observe.path',
      badKey,
      JSON.stringify({ ...input, files: { [badKey]: APPLE_SHARED_MODULE } }),
    );
  }
  await assertCheckError(
    ['--stdin', '--name', 'models/../main.ashfox'],
    'observe.name',
    'name must be a relative path ending in .ashfox',
  );

  // 3. --output file write, declared multi-output build, audit & delivery quality gates.
  const spacedOut = path.join(temp, ' output with spaces.png ');
  const inspectJson = JSON.stringify({
    ...input,
    source: APPLE_SPRITE_SOURCE.replace(
      '  profile = item;',
      '  preview default { sheet = inspect; }\n  profile = item;',
    ),
  });
  const expectedPng = await ok(['render', '--input-json'], inspectJson);
  assert.equal(
    (await ok(['render', '--input-json', '--output', spacedOut], inspectJson)).length,
    0,
  );
  assert.deepEqual(fs.readFileSync(spacedOut), expectedPng);

  const markerPath = path.join(temp, 'rune_bricks.ashfox');
  fs.writeFileSync(
    markerPath,
    runeBricksSource('outputs { glb; java_block namespace = "demo" path = "props/marker"; }'),
  );
  assert.equal(
    JSON.parse(String(await ok(['build', markerPath, '--json']))).result.exports.length,
    2,
  );

  const unprof = path.join(temp, 'unprofiled.ashfox');
  fs.writeFileSync(unprof, bareBoxSource(''));
  assert.match(
    (await commandOutput(['build', unprof, '--json'], { cwd: temp })).stdout,
    /quality\.profile-required/,
  );
  const lowCraft = path.join(temp, 'lowcraft', 'lowcraft.ashfox');
  fs.mkdirSync(path.dirname(lowCraft), { recursive: true });
  fs.writeFileSync(lowCraft, bareBoxSource('profile = prop;'));
  assert.match(
    (await commandOutput(['build', lowCraft, '--json'], { cwd: temp })).stdout,
    /quality\.gate/,
  );

  console.log('observe, traversal guards, delivery gates & retired flags pass');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
