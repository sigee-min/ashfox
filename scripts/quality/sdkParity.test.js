'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSdkParity } = require('./sdkParity');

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
const shaderFiles = {
  three: 'packages/library/sdk/three/v1/world.glsl',
};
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
  writeFile(root, shaderFiles.three, stale);
  assert.equal(run(root).errors.length, 1);
  assert.deepEqual(run(root, { write: true }).errors, []);
  assert.deepEqual(run(root).errors, []);
  const glsl = fs.readFileSync(path.join(root, shaderFiles.three), 'utf8');
  writeFile(root, shaderFiles.three, glsl.replace('0.1031', '0.1032'));
  assert.match(run(root).errors[0], /world\.glsl: generated shader-core block drifted/);
}

// 2. Malformed markers & missing spec bindings fail closed.
{
  const root = makeFixture();
  writeFile(
    root,
    shaderFiles.three,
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

// 3. Real repository is in sync & ambient.ts drift fails until --write regenerates.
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
