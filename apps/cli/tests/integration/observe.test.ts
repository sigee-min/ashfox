'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  APPLE_SHARED_MODULE,
  REPO_ROOT,
  APPLE_SPRITE_SOURCE,
  assertCheckError,
  writeAssetFixture,
  checkOutput,
  commandOutput,
  showcaseSource,
  withTempDir,
} from './support/observecheck';
import { runeBricksSource } from './support/runebricks';
import { inlineBoxSource } from './support/studiocapture';

const input = {
  libraries: [{ name: 'std' }],
  source: APPLE_SPRITE_SOURCE,
  name: 'sprites/apple.ashfox',
  files: { 'module/shared.ashfox': APPLE_SHARED_MODULE },
};

const bareBoxSource = (profileLine: string) =>
  inlineBoxSource
    .replace(/\s*motion idle : Rig \{[\s\S]*?\n  \}/, '')
    .replace('  motions = [idle = idle];\n', '')
    .replace('profile = prop;', profileLine);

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
  const colors = fs
    .readFileSync(path.join(REPO_ROOT, 'packages/library/std/sprite/palette.ashfox'), 'utf8')
    .split('\n')
    .filter((line) => /export resource (mud|plum|leaf) /.test(line));
  const tile = showcaseSource('sprites/moss_brick.ashfox')
    .replace('import "std/sprite/palette" as ink;', colors.join('\n'))
    .replaceAll('ink.', '');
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

  const project = path.join(temp, 'marker');
  const markerPath = writeAssetFixture(
    project,
    'models',
    'rune_bricks',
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
