'use strict';
import { assertCheckError, checkOutput } from './support/observecheck';
import { runeBricksSource } from './support/runebricks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';

const cli = path.join(__dirname, '../../dist/ashfox.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-observe-test-'));
const source = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`;
const shared = `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`;
const input = {
  source,
  name: 'sprites/apple.ashfox',
  files: { 'module/shared.ashfox': shared },
};
const run = (args: string[], stdin?: string | Buffer | undefined, env?: NodeJS.ProcessEnv) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd: temp,
    input: stdin,
    env,
    timeout: 120000,
    maxBuffer: 64 * 1024 * 1024,
  });
const success = (reply: ReturnType<typeof run>) => {
  assert.equal(reply.status, 0, String(reply.stderr) + String(reply.stdout));
  return reply.stdout;
};

const checkDependencyPaths = async (): Promise<void> => {
  const canonical = 'module/shared.ashfox';
  const aliases = ['./module/shared.ashfox', 'module/./shared.ashfox'];
  for (const verb of ['check', 'render']) {
    const payload = (key: string) => JSON.stringify({ ...input, files: { [key]: shared } });
    const expected = success(run([verb, '--input-json'], payload(canonical)));
    for (const alias of aliases) {
      const bytes =
        verb === 'check'
          ? await checkOutput(['--input-json'], payload(alias))
          : success(run([verb, '--input-json'], payload(alias)));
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

const testGifPreviewPreflight = (): void => {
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
    const check = run(['check', '--input-json', '--json'], json, env);
    assert.equal(check.status, 1, String(check.stdout) + String(check.stderr));
    const [diagnostic] = JSON.parse(String(check.stdout)).diagnostics;
    assert.equal(diagnostic.code, 'declaration.contract');
    assert.match(diagnostic.message, new RegExp(`${kind} preview does not support kind = "gif"`));
    assert.equal(diagnostic.location.line, locatedLine);
    assert.equal(diagnostic.location.column, 5);

    const render = run(['render', '--input-json', '--view', 'bad'], json, env);
    assert.equal(render.status, 1, String(render.stderr));
    assert.equal(render.stdout.length, 0);
    assert.doesNotMatch(String(render.stderr), /browser start|capture\.browser/);
    const failure = JSON.parse(String(render.stderr).trim().split('\n').at(-1)!).error;
    assert.deepEqual(failure.diagnostics[0].location, diagnostic.location);
    assert.equal(failure.diagnostics[0].message, diagnostic.message);

    const still = { ...request, source: request.source.replace('kind = gif;', 'sheet = inspect;') };
    const png = success(
      run(['render', '--input-json', '--view', 'bad'], JSON.stringify(still), env),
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
    const reply = run(['render', '--output', outputs[0], '--output', outputs[1]]);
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
  const checked = JSON.parse(String(success(run(['check', name])))).result;
  const png = success(run(['render', name, '--view', 'inspect']));
  for (const newline of ['\r\n', '\r']) {
    const source = fixture.replaceAll('\n', newline);
    for (const [flags, payload] of [
      [['--stdin', '--name', name], source],
      [['--input-json'], JSON.stringify({ source, name })],
    ] as const) {
      const result = JSON.parse(String(await checkOutput(flags, payload))).result;
      assert.equal(result.revision, checked.revision);
      assert.deepEqual(success(run(['render', ...flags, '--view', 'inspect'], payload)), png);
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
    const render = run(['render', ...flags], invalid);
    assert.equal(render.status, 2);
    assert.equal(render.stdout.length, 0);
    const { error } = JSON.parse(String(render.stderr));
    assert.equal(error.code, 'observe.arguments');
    assert.equal(error.message, message);
  }
  const valid = JSON.stringify({ ...input, source: source + '// 사과 �' });
  success(run(['check', '--input-json'], valid));
};

async function checkInputs() {
  await checkStdinEncoding();
  await checkNewlineParity();
  await testEmptyPaths();
  testGifPreviewPreflight();
  const checkedSprite = JSON.parse(
    String(success(run(['check', '--input-json'], JSON.stringify(input)))),
  ).result;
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
  await checkDependencyPaths();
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

function checkRetiredFlags() {
  const retiredExport = run(['export', '--input-json'], JSON.stringify(input));
  assert.equal(retiredExport.status, 2);
  const retiredPngInput = run(['check', 'fake.png']);
  assert.equal(retiredPngInput.status, 2);
  const retiredInputFormat = run(['check', '--stdin', '--input-format', 'png'], 'abc');
  assert.equal(retiredInputFormat.status, 2);
  const badJsonInput = run(['check', '--input-json'], '{bad json');
  assert.equal(badJsonInput.status, 2);
  assert.match(badJsonInput.stderr.toString(), /Invalid JSON passed to --input-json/);
  const bad = run(['render', '--stdin'], 'invalid');
  assert.notEqual(bad.status, 0);
  assert.equal(bad.stdout.length, 0);
  assert.match(bad.stderr.toString(), /error/);
}

function checkAncestors() {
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
  const badAncestor = run(['check', markerPath]);
  assert.notEqual(badAncestor.status, 0);
  const isolatedBlockSrc = `ashfox 1
model isolated_block {
  rig contract BlockRig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton implements BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  surface contract BlockSkin { chart block box { coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1;
      background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); }
      chart block box { fill = base; roughness = 0.85; grain = soft; }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { origin = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = BlockSkeleton;
  use BlockBody as block_mesh { skeleton = BlockRig; skin = stone; }
}`;
  const isolatedMarkerCheck = JSON.parse(
    String(success(run(['check', '--stdin', '--name', 'isolated_block.ashfox'], isolatedBlockSrc))),
  ).result;
  assert.equal(isolatedMarkerCheck.kind, 'model');
  const mainCheck = success(run(['check', '--stdin', '--name', 'main.ashfox'], isolatedBlockSrc));
  for (const name of ['', './main.ashfox']) {
    assert.deepEqual(
      success(run(['check', '--stdin', '--name', name], isolatedBlockSrc)),
      mainCheck,
    );
  }

  assert.deepEqual(
    success(run(['check'], isolatedBlockSrc)),
    success(run(['check', '--stdin'], isolatedBlockSrc)),
  );
  const spacedInput = path.join(temp, ' directory with spaces ', 'source.ashfox');
  fs.mkdirSync(path.dirname(spacedInput));
  fs.writeFileSync(spacedInput, isolatedBlockSrc);

  fs.unlinkSync(ignored);
  success(run(['check', spacedInput]));
  return { standaloneDir, markerPath };
}

function checkOutputPath() {
  const spacedOutput = path.join(temp, ' output with spaces.png ');
  const inspectInput = {
    ...input,
    source: source.replace(
      '  profile = item;',
      '  preview default { sheet = inspect; }\n  profile = item;',
    ),
  };
  const inspectJson = JSON.stringify(inspectInput);
  const expectedPng = success(run(['render', '--input-json'], inspectJson));
  assert.equal(expectedPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(
    success(run(['render', '--input-json', '--output', spacedOutput], inspectJson)).length,
    0,
  );
  assert.deepEqual(fs.readFileSync(spacedOutput), expectedPng);
}
async function main() {
  await checkInputs();
  checkRetiredFlags();
  const { standaloneDir, markerPath } = checkAncestors();
  checkOutputPath();
  const workspace = path.join(temp, 'workspace', '.ashfoxworkspace');
  fs.mkdirSync(path.dirname(workspace));
  fs.writeFileSync(workspace, '{}');
  await checkFlagDiagnostics(workspace, standaloneDir, markerPath);

  const markerCheck = JSON.parse(String(success(run(['check', markerPath])))).result;
  assert.equal(markerCheck.kind, 'model');
  assert.equal(markerCheck.audit.profile, 'block');
  const depth = markerCheck.audit.pillars
    .find((pillar: { id: string }) => pillar.id === 'texture')
    .metrics.find((metric: { id: string }) => metric.id === 'texture.roleDepth');
  assert.ok(depth.value >= depth.target, depth.detail);
  assert.equal(markerCheck.declarations.outputs.length, 2);

  const retiredNode = run(['check', markerPath, '--node', 'root']);
  assert.equal(retiredNode.status, 2);

  const built = JSON.parse(String(success(run(['build', markerPath, '--json'])))).result;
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
  console.log('5-verb check/build/render hardcut, declared multi-outputs, and retired flags pass');
}
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
