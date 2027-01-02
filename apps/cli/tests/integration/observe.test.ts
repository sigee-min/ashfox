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
  pkgSpec,
  writeWorkspace,
  checkOutput,
  commandOutput,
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

  // One option catalog drives parsing and help; the same flag may follow another rule per verb.
  const equip = '--equip <slot>=<path-or-id>';
  for (const [line, status, expected] of [
    ['help render', 0, `[${equip}] [--output <file-or-dir>]`],
    ['render --help', 0, `\n  ${equip}  `],
    ['help bake', 0, '\n  --ticks <0,...> --rate <ticks-per-second>  '],
    ['help dev', 0, 'dev <input> [--port 4173] [--no-open]\n'],
    ['check x --json --json', 2, 'Duplicate --json'],
    ['render --input-json --input-json', 2, 'Invalid JSON passed to --input-json'],
    ['render x --camera a --camera b', 2, 'Duplicate --camera'],
    ['bake x --camera=1,2 --camera 3,4', 2, 'Expected model and all bake parameters'],
    ['build x --set=nope=1', 2, 'Unknown --set key'],
    ['docs --card model', 2, "Unknown option '--card'"],
    ['skills --out x', 2, 'See ashfox skills --help'],
  ] as const) {
    const reply = await commandOutput(line.split(' '), { cwd: temp, stdin: '{bad' });
    assert.equal(reply.status, status, line);
    assert.ok((reply.stdout + reply.stderr).includes(expected), line);
  }

  // 2. CRLF parity, oversized memory source, and path traversal fail-closed guards.
  const tile =
    'ashfox 1\nsprite moss_brick {\n  profile = tile; canvas = (16px, 16px);\n' +
    '  preview inspect { sheet = inspect; }\n' +
    '  resource mud : material { ramp = [#2a201b, #4a372c, #735443, #a8836b]; }\n' +
    '  rect body { at = (2px, 2px); size = (12px, 12px); material = mud; tone = 2; }\n}\n';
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

  for (const tier of ['invalid', 'rigged_medium', 'rigged_large']) {
    fs.writeFileSync(lowCraft, bareBoxSource(`profile = prop; budget_profile = ${tier};`));
    assert.match(
      (await commandOutput(['check', lowCraft, '--json'])).stdout,
      tier === 'invalid' ? /invalid-budget-profile/ : /ineligible-budget-profile/,
    );
  }

  const name = 'timber_wolf';
  const wolfFile = 'assets/models/timber_wolf.ashfox';
  const wolf = fs
    .readFileSync(
      path.join(REPO_ROOT, 'packages/library/std/asset/creature/timber_wolf.ashfox'),
      'utf8',
    )
    .replace(/import "std\/model\/(?:face\/expressions|motion\/quadruped)"[^;]*;\n/g, '')
    .replace(/motions = \[[\s\S]*?\];/, 'motions = [idle = stand.quad_idle];');
  const config = writeWorkspace(path.join(temp, 'tiers'), {
    name,
    packages: [pkgSpec({ name: 'models', root: 'assets/models', entries: [name] })],
    files: { [wolfFile]: wolf },
    exports: [
      {
        name,
        entry: { packageName: 'models', entryName: name },
        format: 'glb',
        directory: 'dist/wolf',
      },
    ],
  });
  // The wolf has 348 triangles. At 12 per stud, 163 and 259 reach 2,304 and 3,456 exactly.
  for (const [tier, count] of [
    ['rigged_medium', 163],
    ['rigged_large', 259],
  ] as const) {
    for (const extra of [0, 1]) {
      const studs = Array.from(
        { length: count + extra },
        (_, i) =>
          `cube t${i}{at=(-1u,${(19.05 + i * 1.05).toFixed(2)}u,-13u);size=(2u,1u,1u);surface=s.nose;}`,
      ).join('');
      const source =
        wolf
          .replace('profile = creature;', `profile = creature; budget_profile = ${tier};`)
          .replace(
            'settings {',
            `component S{requires rig f:rig.QuadrupedRig;requires surface s:coat.QuadrupedCoatSurface;bind bone cap to f.head;geometry{bone cap{${studs}}}}settings {`,
          )
          .trimEnd()
          .slice(0, -1) + 'use s:S{f=rig.QuadrupedRig;s=coat.wolf_coat;}}';
      fs.writeFileSync(path.join(path.dirname(config), wolfFile), source);
      for (const cmd of ['check', 'build']) {
        const result = await commandOutput([cmd, config, '--json'], { cwd: temp });
        if (extra)
          assert.match(result.stdout, new RegExp(`exceeded ${tier} performance budget: triangles`));
        else assert.equal(result.status, 0, result.stdout);
      }
    }
  }

  console.log('observe, traversal guards, delivery gates & retired flags pass');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
