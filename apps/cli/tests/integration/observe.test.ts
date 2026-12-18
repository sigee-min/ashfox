'use strict';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { BuildFailure } from '@ashfox/asset-build';
import { ChromeRenderer } from '../../src/observe/chrome';
import { MEDIA_LIMIT_BYTES, renderMedia } from '../../src/observe/operations';
import { prepare, readObservationFileSnapshot } from '../../src/observe/prepare';
import {
  APPLE_SHARED_MODULE,
  APPLE_SPRITE_SOURCE,
  assertCheckError,
  checkOutput,
  CLI_BIN,
  commandOutput,
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  showcaseSource,
  withTempDir,
  writeWorkspace,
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

const verifyMediaBudget = async (): Promise<void> => {
  const asset = prepare(
    readObservationFileSnapshot(
      path.join(REPO_ROOT, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
    ),
    { previewViews: ['default'] },
  );
  const renderer = new ChromeRenderer();
  mock.method(renderer, 'start', async () => {});
  let reply: unknown;
  mock.method(renderer, 'evaluate', async (expr: string) =>
    expr.startsWith('AshfoxObserver.capture(') ? reply : undefined,
  );
  const render = () => renderMedia(asset, 'default', renderer, new AbortController().signal);
  const limit = MEDIA_LIMIT_BYTES;
  assert.equal(limit, 32 * 1024 * 1024);
  const prefix = 'AAAA'.repeat((limit - 2) / 3);
  reply = { mime: 'image/png', data: prefix + 'AAE=' };
  assert.equal((await render()).bytes.length, limit);
  reply = { mime: 'image/png', data: prefix + 'AAEA' };
  await assert.rejects(
    render,
    (e: unknown) => e instanceof BuildFailure && e.code === 'observe.budget',
  );
  reply = { mime: 'image/png', data: [0, 1, 2] };
  await assert.rejects(
    render,
    (e: unknown) => e instanceof BuildFailure && e.code === 'capture.render',
  );
};

void withTempDir('ashfox-observe-test-', async (temp) => {
  const ok = async (args: string[], stdin?: string | Buffer, env?: NodeJS.ProcessEnv) => {
    const res = await commandOutput(args, { cwd: temp, stdin, env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    return res.bytes;
  };

  // 1. UTF-8 stdin validation, empty-path fail-fast, retired commands & bad inputs.
  await assertCheckError(
    ['--stdin', '--json'],
    'observe.arguments',
    'Expected valid UTF-8 on stdin',
    Buffer.from([0xe2, 0x82]),
  );
  const emptyChild = spawn(process.execPath, [CLI_BIN, 'check', ''], {
    cwd: temp,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 10000,
  });
  let emptyOut = '';
  emptyChild.stdout.on('data', (c) => (emptyOut += c));
  assert.equal(await new Promise<number | null>((r) => emptyChild.once('close', r)), 2);
  assert.equal(JSON.parse(emptyOut).diagnostics[0].code, 'observe.arguments');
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
  await checkOutput(['fake.png'], '', 2);
  assert.equal(
    (
      await commandOutput(['check', '--input-json'], {
        cwd: temp,
        stdin: '{bad',
      })
    ).status,
    2,
  );

  // 2. CRLF newline parity, oversized memory source, and GIF preflight rejection on sprite.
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

  const noChromeEnv = {
    ...process.env,
    ASHFOX_CHROME_PATH: path.join(temp, 'missing-browser'),
    ASHFOX_RENDER_TRACE: '1',
  };
  const gifSprite = {
    ...input,
    source: APPLE_SPRITE_SOURCE.replace(
      '  profile = item;',
      '  preview bad {\n    kind = gif;\n  }\n  profile = item;',
    ),
  };
  const gifCheck = JSON.parse(
    String(
      await checkOutput(['--input-json', '--json'], JSON.stringify(gifSprite), 1, noChromeEnv),
    ),
  );
  assert.equal(gifCheck.diagnostics[0].code, 'declaration.contract');
  const gifRen = await commandOutput(['render', '--input-json', '--view', 'bad'], {
    cwd: temp,
    stdin: JSON.stringify(gifSprite),
    env: noChromeEnv,
  });
  assert.equal(gifRen.status, 1);
  assert.doesNotMatch(gifRen.stderr, /browser start|capture\.browser/);

  // 3. Input-JSON dependency canonicalization, path traversal rejections & --output write.
  const checked = await ok(['check', '--input-json'], JSON.stringify(input));
  assert.deepEqual(
    await checkOutput(
      ['--input-json'],
      JSON.stringify({
        ...input,
        files: { './module/shared.ashfox': APPLE_SHARED_MODULE },
      }),
    ),
    checked,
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

  // 4. Multi-output declared build, model audit hard gates, flag diagnostics & delivery gates.
  const standaloneDir = path.join(temp, 'standalone');
  fs.mkdirSync(standaloneDir);
  const markerPath = path.join(standaloneDir, 'rune_bricks.ashfox');
  fs.writeFileSync(
    markerPath,
    runeBricksSource('outputs { glb; java_block namespace = "demo" path = "props/marker"; }'),
  );
  const built = JSON.parse(String(await ok(['build', markerPath, '--json']))).result;
  assert.equal(built.exports.length, 2);
  const heronPath = path.join(temp, 'tideline_heron.ashfox');
  fs.writeFileSync(heronPath, showcaseSource('models/tideline_heron.ashfox'));
  const heronAudit = JSON.parse(String(await ok(['check', heronPath]))).result.audit;
  assert.equal(heronAudit.profile, 'creature');
  assert.equal(heronAudit.hardGates.length, 14);
  await assertCheckError([markerPath, '--json', '--json'], 'observe.arguments', 'Duplicate --json');
  await assertCheckError(
    [markerPath, '--unknown'],
    'observe.arguments',
    'Unknown option: --unknown',
  );
  await assertCheckError(
    [standaloneDir, '--no-cache'],
    'cli.arguments',
    'Directory verification accepts only --json',
  );

  // Delivery gates: unprofiled -> quality.profile-required; low craft -> quality.gate.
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
  const gateWs = writeWorkspace(path.join(temp, 'gate-ws'), {
    name: 'gate-test',
    packages: [
      pkgSpec({
        name: 'src',
        root: 'assets/models',
        entries: [{ name: 'box_demo', path: 'main.ashfox' }],
      }),
    ],
    exports: [exportSpec('box_demo', 'src', 'box_demo', 'glb', 'dist/models')],
    files: { 'assets/models/main.ashfox': bareBoxSource('') },
  });
  assert.equal((await commandOutput(['check', gateWs, '--json'])).status, 0);
  assert.notEqual((await commandOutput(['build', gateWs, '--json'])).status, 0);

  await verifyMediaBudget();
  console.log('observe, audit, delivery gates, media budget & retired flags pass');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
