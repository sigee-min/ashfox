'use strict';
import {
  APPLE_SHARED_MODULE,
  APPLE_SPRITE_SOURCE,
  assertCheckError,
  checkOutput,
  CLI_BIN,
  commandOutput,
  REPO_ROOT,
} from './support/observecheck';
import { runeBricksSource } from './support/runebricks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mock } from 'node:test';
import { BuildFailure } from '@ashfox/asset-build';
import { ChromeRenderer } from '../../src/observe/chrome';
import { MEDIA_LIMIT_BYTES, renderMedia } from '../../src/observe/operations';
import { prepare, readObservationFileSnapshot } from '../../src/observe/prepare';

const cli = CLI_BIN;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-observe-test-'));
const source = APPLE_SPRITE_SOURCE;
const shared = APPLE_SHARED_MODULE;
const input = {
  source,
  name: 'sprites/apple.ashfox',
  files: { 'module/shared.ashfox': shared },
};
const success = async (args: string[], stdin?: string | Buffer, env?: NodeJS.ProcessEnv) => {
  const reply = await commandOutput(args, { cwd: temp, stdin, env });
  assert.equal(reply.status, 0, String(reply.stderr) + String(reply.stdout));
  return reply.bytes;
};

const checkDependencyPaths = async (checked: Buffer): Promise<void> => {
  const canonical = 'module/shared.ashfox';
  const aliases = ['./module/shared.ashfox', 'module/./shared.ashfox'];
  for (const verb of ['check', 'render']) {
    const payload = (key: string) => JSON.stringify({ ...input, files: { [key]: shared } });
    const expected =
      verb === 'check' ? checked : await success([verb, '--input-json'], payload(canonical));
    for (const alias of aliases) {
      const bytes =
        verb === 'check'
          ? await checkOutput(['--input-json'], payload(alias))
          : await success([verb, '--input-json'], payload(alias));
      assert.deepEqual(bytes, expected);
    }
  }
  for (const keys of [[canonical, aliases[0]!], [aliases[0]!, canonical], aliases]) {
    const files = Object.fromEntries(keys.map((key) => [key, shared]));
    await assertCheckError(
      ['--input-json'],
      'observe.source',
      'Duplicate memory source: ' + canonical,
      JSON.stringify({ ...input, files }),
    );
  }
  for (const key of [
    'bad/../module/shared.ashfox',
    '/module/shared.ashfox',
    'module\\shared.ashfox',
  ]) {
    await assertCheckError(
      ['--input-json'],
      'observe.path',
      key,
      JSON.stringify({ ...input, files: { [key]: shared } }),
    );
  }
};

const checkFlagDiagnostics = async (
  workspace: string,
  directory: string,
  file: string,
): Promise<void> => {
  for (const inputArgs of [[workspace], [directory], [file], ['--stdin'], ['--input-json']]) {
    await assertCheckError(
      [...inputArgs, '--json', '--json'],
      'observe.arguments',
      'Duplicate --json',
    );
    await assertCheckError(
      ['--no-cache', ...inputArgs, '--no-cache', '--json'],
      'observe.arguments',
      'Duplicate --no-cache',
    );
    await assertCheckError(
      ['--json', ...inputArgs, '--unknown'],
      'observe.arguments',
      'Unknown option: --unknown',
    );
  }
  await assertCheckError([file, '--stdin', '--json'], 'observe.arguments', 'Choose file or stdin');
  await assertCheckError(
    ['--stdin', '--name'],
    'observe.arguments',
    'Missing or unknown option: --name',
  );
  await assertCheckError(
    ['--stdin', '--name', '--json'],
    'observe.arguments',
    'Missing or unknown option: --name',
  );
  for (const flagArgs of [['--stdin'], ['--input-json'], ['--name', 'test.ashfox']]) {
    await assertCheckError(
      [...flagArgs, ...flagArgs],
      'observe.arguments',
      `Duplicate ${flagArgs[0]}`,
    );
  }
  for (const inputArgs of [[workspace], [directory], [file], ['--input-json']]) {
    await assertCheckError(
      [...inputArgs, '--name', ''],
      'observe.arguments',
      '--name requires --stdin',
    );
  }
  await assertCheckError(
    [directory, '--no-cache'],
    'cli.arguments',
    'Directory verification accepts only --json',
  );
};

const testGifPreviewPreflight = async (): Promise<void> => {
  const sound = `ashfox 1
sound bell {
  preview bad {
    kind = gif;
  }
  profile = ui;
  duration = 0.4s;
  seed = 1;
  voice v : noise { color = white; highpass = 100hz; lowpass = 3000hz; gain = smooth(0: 0 -> 0.05: 0.8 -> 1: 0); }
  seq s { step k { voice = v; at = 0s; duration = 300ms; } }
  variants { main = 1; }
  master { gain = -12db; peak = -3db; }
}`;
  const sprite = source.replace(
    '  profile = item;',
    '  preview bad {\n    kind = gif;\n  }\n  profile = item;',
  );
  const env = {
    ...process.env,
    ASHFOX_CHROME_PATH: path.join(temp, 'missing-browser'),
    ASHFOX_RENDER_TRACE: '1',
  };
  for (const [kind, request] of [
    ['sprite', { ...input, source: sprite }],
    ['sound', { source: sound, name: 'bell.ashfox', files: {} }],
  ] as const) {
    const locatedLine = request.source
      .slice(0, request.source.indexOf('kind = gif'))
      .split('\n').length;
    const json = JSON.stringify(request);
    const check = await checkOutput(['--input-json', '--json'], json, 1, env);
    const [diagnostic] = JSON.parse(String(check)).diagnostics;
    assert.equal(diagnostic.code, 'declaration.contract');
    assert.match(diagnostic.message, new RegExp(`${kind} preview does not support kind = "gif"`));
    assert.equal(diagnostic.location.line, locatedLine);
    assert.equal(diagnostic.location.column, 5);

    const render = await commandOutput(['render', '--input-json', '--view', 'bad'], {
      cwd: temp,
      stdin: json,
      env,
    });
    assert.equal(render.status, 1, String(render.stderr));
    assert.equal(render.stdout.length, 0);
    assert.doesNotMatch(String(render.stderr), /browser start|capture\.browser/);
    const failure = JSON.parse(String(render.stderr).trim().split('\n').at(-1)!).error;
    assert.deepEqual(failure.diagnostics[0].location, diagnostic.location);
    assert.equal(failure.diagnostics[0].message, diagnostic.message);

    const still = { ...request, source: request.source.replace('kind = gif;', 'sheet = inspect;') };
    const png = await success(
      ['render', '--input-json', '--view', 'bad'],
      JSON.stringify(still),
      env,
    );
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
};

const testEmptyPaths = async (): Promise<void> => {
  for (const args of [
    ['check', ''],
    ['check', '', '--stdin'],
    ['check', '', '--input-json'],
    ['render', ''],
    ['render', '', '--stdin'],
    ['render', '', '--input-json'],
    ['render', '--output', ''],
    ['render', '--stdin', '--output', ''],
    ['render', '--input-json', '--output', ''],
    ['render', 'missing.ashfox', '--output', ''],
  ]) {
    // Leave stdin open: argument errors must not wait for source bytes or EOF.
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: temp,
      env: { ...process.env, ASHFOX_RENDER_TRACE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10000,
      killSignal: 'SIGKILL',
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    assert.equal(status, 2, JSON.stringify({ args, stdout, stderr }));
    assert.doesNotMatch(stderr, /render \+\d+ms/);
    if (args[0] === 'check') {
      assert.equal(JSON.parse(stdout).diagnostics[0].code, 'observe.arguments');
    } else {
      assert.equal(stdout, '');
      assert.equal(JSON.parse(stderr).error.code, 'observe.arguments');
    }
  }
  await assertCheckError(['', 'other.ashfox'], 'observe.arguments', 'Duplicate input');
  for (const outputs of [
    ['', 'valid.png'],
    ['valid.png', ''],
  ]) {
    const reply = await commandOutput(['render', '--output', outputs[0], '--output', outputs[1]], {
      cwd: temp,
    });
    assert.equal(reply.status, 2);
    assert.match(String(reply.stderr), /Duplicate --output/);
    assert.equal(reply.stdout.length, 0);
  }
};

const checkNewlineParity = async (): Promise<void> => {
  const name = 'moss_brick.ashfox';
  const fixture = fs.readFileSync(
    path.join(__dirname, '../../../../docs/showcase/assets/sprites', name),
    'utf8',
  );
  fs.writeFileSync(path.join(temp, name), fixture);
  const checked = JSON.parse(String(await success(['check', name]))).result;
  const png = await success(['render', name, '--view', 'inspect']);
  for (const newline of ['\r\n', '\r']) {
    const source = fixture.replaceAll('\n', newline);
    for (const [flags, payload] of [
      [['--stdin', '--name', name], source],
      [['--input-json'], JSON.stringify({ source, name })],
    ] as const) {
      const result = JSON.parse(String(await checkOutput(flags, payload))).result;
      assert.equal(result.revision, checked.revision);
      assert.deepEqual(await success(['render', ...flags, '--view', 'inspect'], payload), png);
    }
  }
  await assertCheckError(
    ['--stdin', '--name', name, '--json'],
    'observe.source',
    'Missing or oversized memory source: ' + name,
    fixture + '\r\n'.repeat(131072),
  );
};

const checkStdinEncoding = async (): Promise<void> => {
  const message = 'Expected valid UTF-8 on stdin';
  for (const [flags, bytes] of [
    [[], [0xff]],
    [['--stdin'], [0xe2, 0x82]],
    [['--input-json'], [0x7b, 0xff, 0x7d]],
  ] as const) {
    const invalid = Buffer.from(bytes);
    await assertCheckError([...flags, '--json'], 'observe.arguments', message, invalid);
    const render = await commandOutput(['render', ...flags], { cwd: temp, stdin: invalid });
    assert.equal(render.status, 2);
    assert.equal(render.stdout.length, 0);
    const { error } = JSON.parse(String(render.stderr));
    assert.equal(error.code, 'observe.arguments');
    assert.equal(error.message, message);
  }
  const valid = JSON.stringify({ ...input, source: source + '// 사과 �' });
  await success(['check', '--input-json'], valid);
};

async function checkInputs() {
  await checkStdinEncoding();
  await checkNewlineParity();
  await testEmptyPaths();
  await testGifPreviewPreflight();
  const checked = await success(['check', '--input-json'], JSON.stringify(input));
  const checkedSprite = JSON.parse(String(checked)).result;
  for (const newline of ['\r\n', '\r']) {
    const files = { 'module/shared.ashfox': shared.replaceAll('\n', newline) };
    const graph = JSON.stringify({ ...input, files });
    assert.deepEqual(
      JSON.parse(String(await checkOutput(['--input-json'], graph))).result,
      checkedSprite,
    );
  }
  assert.equal(checkedSprite.kind, 'sprite');
  assert.equal(checkedSprite.receipt.width, 128);
  assert.equal(checkedSprite.evidence.length, 16384);
  assert.equal(checkedSprite.audit.passed, true);
  assert.deepEqual(checkedSprite.declarations.outputs, [{ format: 'png' }]);
  await checkDependencyPaths(checked);
  const dottedEntry = { ...input, name: 'sprites/./apple.ashfox' };
  const dottedReply = await checkOutput(['--input-json'], JSON.stringify(dottedEntry));
  assert.deepEqual(JSON.parse(String(dottedReply)).result, checkedSprite);
  for (const key of [input.name, './sprites/apple.ashfox']) {
    await assertCheckError(
      ['--input-json'],
      'observe.source',
      'Entry is duplicated in files',
      JSON.stringify({ ...dottedEntry, files: { ...input.files, [key]: shared } }),
    );
  }
  await assertCheckError(
    ['--input-json'],
    'observe.contract',
    'Expected nonempty string: name',
    JSON.stringify({ ...input, name: '' }),
  );
  for (const name of ['models/../main.ashfox', '/main.ashfox', 'models\\main.ashfox']) {
    await assertCheckError(
      ['--stdin', '--name', name],
      'observe.name',
      'name must be a relative path ending in .ashfox',
    );
  }
}

async function checkRetiredFlags() {
  const retiredExport = await commandOutput(['export', '--input-json'], {
    cwd: temp,
    stdin: JSON.stringify(input),
  });
  assert.equal(retiredExport.status, 2);
  await checkOutput(['fake.png'], '', 2);
  await checkOutput(['--stdin', '--input-format', 'png'], 'abc', 2);
  const badJsonInput = await commandOutput(['check', '--input-json'], {
    cwd: temp,
    stdin: '{bad json',
  });
  assert.equal(badJsonInput.status, 2);
  assert.match(badJsonInput.stderr.toString(), /Invalid JSON passed to --input-json/);
  const bad = await commandOutput(['render', '--stdin'], { cwd: temp, stdin: 'invalid' });
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout.length, 0);
  assert.match(bad.stderr.toString(), /error/);
}

async function checkAncestors() {
  const ignored = path.join(temp, '.ashfoxworkspace');
  fs.writeFileSync(ignored, 'invalid workspace deliberately ignored');
  const standaloneDir = path.join(temp, 'standalone');
  fs.mkdirSync(standaloneDir);
  const markerSrc = runeBricksSource(`outputs {
    glb;
    java_block namespace = "demo" path = "props/marker";
  }`);
  const markerPath = path.join(standaloneDir, 'rune_bricks.ashfox');
  fs.writeFileSync(markerPath, markerSrc);
  const badAncestor = await commandOutput(['check', markerPath], { cwd: temp });
  assert.notEqual(badAncestor.status, 0);
  const isolatedBlockSrc = `ashfox 1
model isolated_block {
  resource BlockRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton : BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  resource BlockSkin : surface_contract { chart block { layout = box; coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1;
      background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); }
      chart block { layout = box; fill = base; roughness = 0.85; grain = soft; }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { at = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = BlockSkeleton;
  use block_mesh : BlockBody { skeleton = BlockRig; skin = stone; }
}`;
  const isolatedMarkerCheck = JSON.parse(
    String(
      await success(['check', '--stdin', '--name', 'isolated_block.ashfox'], isolatedBlockSrc),
    ),
  ).result;
  assert.equal(isolatedMarkerCheck.kind, 'model');
  const mainCheck = await success(['check', '--stdin'], isolatedBlockSrc);
  for (const name of ['main.ashfox', '', './main.ashfox']) {
    assert.deepEqual(await checkOutput(['--stdin', '--name', name], isolatedBlockSrc), mainCheck);
  }

  assert.deepEqual(await success(['check'], isolatedBlockSrc), mainCheck);
  const spacedInput = path.join(temp, ' directory with spaces ', 'source.ashfox');
  fs.mkdirSync(path.dirname(spacedInput));
  fs.writeFileSync(spacedInput, isolatedBlockSrc);

  fs.unlinkSync(ignored);
  await success(['check', spacedInput]);
  return { standaloneDir, markerPath };
}

async function checkOutputPath() {
  const spacedOutput = path.join(temp, ' output with spaces.png ');
  const inspectInput = {
    ...input,
    source: source.replace(
      '  profile = item;',
      '  preview default { sheet = inspect; }\n  profile = item;',
    ),
  };
  const inspectJson = JSON.stringify(inspectInput);
  const expectedPng = await success(['render', '--input-json'], inspectJson);
  assert.equal(expectedPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(
    (await success(['render', '--input-json', '--output', spacedOutput], inspectJson)).length,
    0,
  );
  assert.deepEqual(fs.readFileSync(spacedOutput), expectedPng);
}
async function main() {
  await checkInputs();
  await checkRetiredFlags();
  const { standaloneDir, markerPath } = await checkAncestors();
  await checkOutputPath();
  const workspace = path.join(temp, 'workspace', '.ashfoxworkspace');
  fs.mkdirSync(path.dirname(workspace));
  fs.writeFileSync(workspace, '{}');
  await checkFlagDiagnostics(workspace, standaloneDir, markerPath);

  const markerCheck = JSON.parse(String(await success(['check', markerPath]))).result;
  assert.equal(markerCheck.kind, 'model');
  assert.equal(markerCheck.audit.profile, 'block');
  const depth = markerCheck.audit.pillars
    .find((pillar: { id: string }) => pillar.id === 'texture')
    .metrics.find((metric: { id: string }) => metric.id === 'texture.roleDepth');
  assert.ok(depth.value >= depth.target, depth.detail);
  assert.equal(markerCheck.declarations.outputs.length, 2);

  await checkOutput([markerPath, '--node', 'root'], '', 2);

  const built = JSON.parse(String(await success(['build', markerPath, '--json']))).result;
  assert.equal(built.exports.length, 2);
  const glbDir = built.exports.find((e: { id: string }) => e.id.endsWith('_glb')).directory;
  const jbDir = built.exports.find((e: { id: string }) => e.id.endsWith('_java_block')).directory;
  const glb = fs.readFileSync(path.join(glbDir, 'rune_bricks_glb.glb'));
  assert.equal(glb.subarray(0, 4).toString(), 'glTF');
  const jbModel = JSON.parse(
    fs.readFileSync(path.join(jbDir, 'assets/demo/models/block/props/marker.json'), 'utf8'),
  );
  assert.ok(fs.existsSync(path.join(jbDir, 'pack.mcmeta')));
  assert.ok(jbModel.elements.length > 0);
  await verifyMediaBudget();
  console.log(
    '5-verb check/build/render hardcut, declared multi-outputs, media budget & retired flags pass',
  );
}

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
  mock.method(renderer, 'evaluate', async (expression: string) =>
    expression.startsWith('AshfoxObserver.capture(') ? reply : undefined,
  );
  const signal = new AbortController().signal;
  const render = () => renderMedia(asset, 'default', renderer, signal);
  const limit = MEDIA_LIMIT_BYTES;
  assert.equal(limit, 32 * 1024 * 1024);
  const prefix = 'AAAA'.repeat((limit - 2) / 3);
  const atLimit = prefix + 'AAE=';
  const overLimit = prefix + 'AAEA';
  assert.equal(atLimit.length, overLimit.length);
  let decodeCalls = 0;
  const bufferFrom = Buffer.from;
  Buffer.from = new Proxy(bufferFrom, {
    apply(target, thisArg, args) {
      if (args[1] === 'base64') decodeCalls++;
      return Reflect.apply(target, thisArg, args);
    },
  });
  try {
    reply = { mime: 'image/png', data: atLimit };
    const accepted = await render();
    assert.equal(accepted.mime, 'image/png');
    assert.equal(accepted.bytes.length, limit);
    assert.equal(accepted.bytes[limit - 1], 1);
    assert.equal(decodeCalls, 1);
    reply = { mime: 'image/png', data: overLimit };
    await assert.rejects(
      render,
      (error: unknown) => error instanceof BuildFailure && error.code === 'observe.budget',
    );
    assert.equal(decodeCalls, 1, 'over-budget media must be rejected before decoding');
    reply = { mime: 'image/png', data: [0, 1, 2] };
    await assert.rejects(
      render,
      (error: unknown) => error instanceof BuildFailure && error.code === 'capture.render',
    );
    assert.equal(decodeCalls, 1, 'malformed media must be rejected before decoding');
  } finally {
    Buffer.from = bufferFrom;
  }
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
