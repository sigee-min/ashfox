'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadSdkLibraryBundle } = require('../shared/sdkLibrary');
const { createWorkspaceContext } = require('./workspaceContext');
const { checkEmittedShaders, runSdkParity } = require('./sdkParity');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const { tintLevels, tintStep } =
  require('../../packages/library/sdk/spec/lightBake.ts').WORLD_LIGHT_BAKE;
const contract = {
  lightBake: {
    engines: { three: 'required', bevy: 'unsupported' },
    source: 'WORLD_LIGHT_BAKE',
    specType: 'WorldLightBakeSpec',
    values: { tintLevels, tintStep },
  },
};
const LIGHT_GENERATOR = 'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; B.tintStep;\n';
const writeFile = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const fixtures = [];
process.on('exit', () => {
  for (const root of fixtures) fs.rmSync(root, { recursive: true, force: true });
});
const makeFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-parity-'));
  fixtures.push(root);
  writeFile(
    root,
    'packages/library/sdk/shader-core/noise.core.glsl',
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/shader-core/noise.core.glsl'),
      'utf8',
    ),
  );
  writeFile(
    root,
    'packages/engine-core/src/sdk/public.ts',
    'export const generateRuntimeSdk = (_target: string) => [];\n',
  );
  writeFile(root, 'packages/engine-core/src/sdk/three/index.ts', LIGHT_GENERATOR);
  return root;
};
const template = 'packages/library/sdk/three/adapters/v185/shaders/worldSky.frag.glsl';
const wgslFile = 'packages/library/sdk/bevy/world.wgsl';
const run = (root, extra = {}) => runSdkParity({ root, contract, ...extra });

// 1. Stale blocks fail, --write regenerates, and modified bytes are caught.
{
  const root = makeFixture();
  writeFile(root, 'packages/library/sdk/bevy/native.wgsl', 'fn native() {}');
  assert.deepEqual(run(root).errors, []);
  assert.match(
    run(root).unsupported[0],
    /bevy: spec lightBake key 'tintLevels' explicitly unsupported/,
  );
  const stale =
    'void main() {}\n  // @ashfox:generated-start noise\n  stale\n  // @ashfox:generated-end noise\n';
  writeFile(root, wgslFile, stale);
  assert.equal(run(root).errors.length, 1);
  assert.deepEqual(run(root, { write: true }).errors, []);
  assert.deepEqual(run(root).errors, []);
  const wgsl = fs.readFileSync(path.join(root, wgslFile), 'utf8');
  writeFile(root, wgslFile, wgsl.replace('0.1031', '0.1032'));
  assert.match(run(root).errors[0], /world\.wgsl: generated shader-core block drifted/);
}

// 2. Malformed markers & missing spec bindings fail closed.
{
  const root = makeFixture();
  writeFile(
    root,
    wgslFile,
    '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness\n',
  );
  assert.match(run(root).errors.join('\n'), /requires an earlier 'noise' block/);

  const root2 = makeFixture();
  for (const source of [
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels;\n',
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; // B.tintStep\n',
    'const label = "WORLD_LIGHT_BAKE.tintStep"; WORLD_LIGHT_BAKE.tintLevels;\n',
  ]) {
    writeFile(root2, 'packages/engine-core/src/sdk/three/index.ts', source);
    assert.deepEqual(run(root2).errors, [
      "three: spec lightBake key 'tintStep' is not bound by the SDK",
    ]);
  }
}

// 3. Three.js templates hold only markers: the source boundary refuses each broken block.
{
  const root = makeFixture();
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
  const kernel = 'packages/library/sdk/shader-core/skyClouds.core.glsl';
  for (const name of ['skyPhysical', 'skyClouds'])
    writeFile(root, kernel.replace('skyClouds', name), read(kernel.replace('skyClouds', name)));
  const source = read(template);
  const pair = /\/\/ @ashfox:generated-start skyClouds\n(\/\/ @ashfox:generated-end skyClouds\n)/;
  const expand = () => loadSdkLibraryBundle(root)['three/adapters/v185/shaders/worldSky.frag.glsl'];
  writeFile(root, template, source);
  const expanded = expand();
  for (const [text, reason] of [
    [source.replace(pair, ''), /expected kernel blocks 'noise skyPhysical skyClouds'/],
    [source.replace(pair, (all, end) => all.replace(end, '')), /'skyClouds' is missing its end/],
    [source.replace(pair, '$1'), /stray end marker 'skyClouds'/],
    [source.replace('generated-start skyClouds', 'generated-start'), /missing its module name/],
    [expanded, /block 'noise' must hold no text/],
  ]) {
    writeFile(root, template, text);
    assert.throws(expand, (error) => /worldSky\.frag\.glsl: /.test(error) && reason.test(error));
    run(root, { write: true });
    assert.equal(fs.readFileSync(path.join(root, template), 'utf8'), text);
  }
  writeFile(root, template, source);
  writeFile(root, kernel, '\n');
  assert.throws(expand, /worldSky\.frag\.glsl: kernel 'skyClouds' is empty/);
  fs.rmSync(path.join(root, kernel));
  assert.throws(expand, /worldSky\.frag\.glsl: ENOENT.*skyClouds\.core\.glsl/);
  writeFile(root, kernel, `${read(kernel)}// edited\n`);
  assert.ok(expand().includes('// edited\n// @ashfox:generated-end skyClouds'));

  const ctx = createWorkspaceContext(REPO_ROOT);
  const check = (text) => {
    const content = `const __ashfoxShader_worldSky_frag_glsl = ${JSON.stringify(text)};`;
    return checkEmittedShaders(ctx, [{ fileName: 'ashfox-three.ts', content }]).filter((error) =>
      error.includes('worldSky.frag'),
    );
  };
  const fault = (reason) => [`three: emitted worldSky.frag.glsl block 'skyClouds' ${reason}`];
  const block = /(generated-start skyClouds\n)[^]*(\/\/ @ashfox:generated-end skyClouds)/;
  assert.deepEqual(check(expanded), []);
  assert.deepEqual(check(expanded.replace(block, '$1$2')), fault('is empty'));
  assert.deepEqual(
    check(expanded.replace(block, '$1// other\n$2')),
    fault('differs from its kernel'),
  );
  assert.deepEqual(check(expanded.replace(block, '')), fault('is missing'));
}

// 4. Real repository is in sync & ambient.ts drift fails until --write regenerates.
assert.deepEqual(runSdkParity().errors, []);
{
  const root = makeFixture();
  fs.cpSync(path.join(REPO_ROOT, 'packages/library/std'), path.join(root, 'packages/library/std'), {
    recursive: true,
  });
  const specRel = 'packages/library/sdk/spec/ambient.ts';
  const stdRel = 'packages/library/std/core/vfx/ambient.ashfox';
  writeFile(root, specRel, fs.readFileSync(path.join(REPO_ROOT, specRel), 'utf8'));
  assert.deepEqual(run(root).errors, []);
  const stdSrc = fs.readFileSync(path.join(root, stdRel), 'utf8');
  writeFile(root, stdRel, stdSrc.replace('wetness = 0.72;', 'wetness = 0.85;'));
  assert.match(run(root).errors.join('\n'), /ambient\.ts: generated environment block drifted/);
  assert.deepEqual(run(root, { write: true }).errors, []);
  assert.deepEqual(run(root).errors, []);
}

process.stdout.write('sdkParity tests passed\n');
