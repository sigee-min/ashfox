'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSdkParity } = require('./sdkParity');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const contract = {
  lightBake: {
    kind: 'key',
    source: 'WORLD_LIGHT_BAKE',
    specType: 'WorldLightBakeSpec',
    symbols: ['tintLevels', 'tintStep'],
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
    'packages/engine-core/src/sdk/index.ts',
    'export const generateRuntimeSdk = (_target: string) => [];\n',
  );
  for (const engine of ['three', 'godot', 'unity']) {
    writeFile(
      root,
      `packages/engine-core/src/sdk/${engine}/${engine === 'three' ? 'index.ts' : 'tuning.ts'}`,
      LIGHT_GENERATOR,
    );
  }
  return root;
};
const shaderFiles = {
  three: 'packages/library/sdk/three/v1/world.glsl',
  godot: 'packages/library/sdk/godot/v1/world.gdshader',
  unity: 'packages/library/sdk/unity/v1/World.hlsl',
};
const run = (root, extra = {}) => runSdkParity({ root, contract, ...extra });

// 1. Stale blocks fail, --write regenerates per dialect, and modified bytes are caught.
{
  const root = makeFixture();
  assert.deepEqual(run(root).errors, []);
  const stale =
    'void main() {}\n  // @ashfox:generated-start noise\n  stale\n  // @ashfox:generated-end noise\n';
  for (const rel of Object.values(shaderFiles)) writeFile(root, rel, stale);
  assert.equal(run(root).errors.length, 3);
  assert.deepEqual(run(root, { write: true }).errors, []);
  assert.deepEqual(run(root).errors, []);
  const hlsl = fs.readFileSync(path.join(root, shaderFiles.unity), 'utf8');
  assert.ok(hlsl.includes('lerp(') && !/\bvec[234]\b/.test(hlsl));
  writeFile(root, shaderFiles.unity, hlsl.replace('0.1031', '0.1032'));
  assert.match(run(root).errors[0], /World\.hlsl: generated shader-core block drifted/);
}

// 2. Malformed markers & missing spec bindings fail closed.
{
  const root = makeFixture();
  writeFile(
    root,
    shaderFiles.three,
    '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness\n',
  );
  writeFile(root, shaderFiles.godot, '// @ashfox:generated-start noise\n');
  const errors = run(root).errors.join('\n');
  assert.match(errors, /requires an earlier 'noise' block/);
  assert.match(errors, /missing its end marker/);

  const root2 = makeFixture();
  for (const source of [
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels;\n',
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; // B.tintStep\n',
    'const label = "WORLD_LIGHT_BAKE.tintStep"; WORLD_LIGHT_BAKE.tintLevels;\n',
  ]) {
    writeFile(root2, 'packages/engine-core/src/sdk/godot/tuning.ts', source);
    assert.deepEqual(run(root2).errors, [
      "godot: spec lightBake key 'tintStep' is not bound by the SDK",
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
