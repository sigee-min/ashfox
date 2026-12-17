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
  return file;
};

const fixtures = [];
process.on('exit', () => {
  for (const root of fixtures) fs.rmSync(root, { recursive: true, force: true });
});

const makeFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-parity-'));
  fixtures.push(root);
  const kernel = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/library/sdk/shader-core/noise.core.glsl'),
    'utf8',
  );
  writeFile(root, 'packages/library/sdk/shader-core/noise.core.glsl', kernel);
  writeFile(
    root,
    'packages/engine-core/src/sdk/index.ts',
    'export const generateRuntimeSdk = (_target: string) => [];\n',
  );
  for (const engine of ['three', 'godot', 'unity']) {
    const tuningFile = engine === 'three' ? 'index.ts' : 'tuning.ts';
    writeFile(root, `packages/engine-core/src/sdk/${engine}/${tuningFile}`, LIGHT_GENERATOR);
    writeFile(root, `packages/library/sdk/${engine}/runtime.txt`, 'ignored');
  }
  return root;
};

const shaderFiles = {
  three: 'packages/library/sdk/three/v1/world.glsl',
  godot: 'packages/library/sdk/godot/v1/world.gdshader',
  unity: 'packages/library/sdk/unity/v1/World.hlsl',
};

const stale =
  'void main() {}\n  // @ashfox:generated-start noise\n  stale\n  // @ashfox:generated-end noise\n';

const run = (root, extra = {}) => runSdkParity({ root, contract, ...extra });

// 1. A host without optional effects (no volume, SSR, water, wetness or sky shaders) passes.
{
  const root = makeFixture();
  const result = run(root);
  assert.deepEqual(result.errors, []);
  assert.equal(result.blockFiles, 0);
}

// 2. Stale blocks fail, --write regenerates per dialect, then a clean sync passes.
{
  const root = makeFixture();
  for (const rel of Object.values(shaderFiles)) writeFile(root, rel, stale);
  const drift = run(root);
  assert.equal(drift.errors.length, 3);
  assert.ok(drift.errors.every((error) => error.includes('drifted')));
  const written = run(root, { write: true });
  assert.deepEqual(written.errors, []);
  assert.equal(written.written.length, 3);
  const clean = run(root);
  assert.deepEqual(clean.errors, []);
  assert.equal(clean.blockFiles, 3);
  const glsl = fs.readFileSync(path.join(root, shaderFiles.three), 'utf8');
  const hlsl = fs.readFileSync(path.join(root, shaderFiles.unity), 'utf8');
  assert.ok(glsl.startsWith('void main() {}\n  // @ashfox:generated-start noise\n  // Generated'));
  assert.ok(glsl.includes('  vec2 u = f * f'));
  assert.ok(
    hlsl.includes('  float2 u = f * f') && hlsl.includes('lerp(') && !/\bvec[234]\b/.test(hlsl),
  );

  // A single modified byte inside a retained generated kernel is detected.
  writeFile(root, shaderFiles.unity, hlsl.replace('0.1031', '0.1032'));
  const modified = run(root);
  assert.equal(modified.errors.length, 1);
  assert.match(modified.errors[0], /World\.hlsl: generated shader-core block drifted/);
}

// 3. Malformed markers are reported, not thrown.
{
  const root = makeFixture();
  writeFile(
    root,
    shaderFiles.three,
    '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness\n',
  );
  writeFile(root, shaderFiles.godot, '// @ashfox:generated-start noise\n');
  writeFile(
    root,
    shaderFiles.unity,
    '// @ashfox:generated-start bogus\n// @ashfox:generated-end bogus\n',
  );
  const errors = run(root).errors.join('\n');
  assert.match(errors, /requires an earlier 'noise' block/);
  assert.match(errors, /missing its end marker/);
  assert.match(errors, /unknown generated module 'bogus'/);

  // Delimiters whose module names were deleted still fail instead of hiding stale text.
  for (const host of [
    'pre\n  // @ashfox:generated-start\n  stale\n  // @ashfox:generated-end\npost\n',
    'pre\n// @ashfox:generated-start   \nstale\n// @ashfox:generated-end noise\n',
    '// @ashfox:generated-start noise\nstale\n// @ashfox:generated-end\n',
    '// @ashfox:generated-startnoise\nstale\n// @ashfox:generated-endnoise\n',
  ]) {
    writeFile(root, shaderFiles.three, host);
    const nameless = run(root).errors.filter((error) => error.includes('world.glsl'));
    assert.equal(nameless.length, 1, host);
    assert.match(nameless[0], /generated delimiter .* is missing its module name/);
  }
}

// 4. Required manifest spec bindings fail without exemption; token-exact matching;
//    comments, string literals, regexes and unrelated identifiers never count.
{
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/godot/tuning.ts',
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels;\n',
  );
  assert.deepEqual(run(root).errors, [
    "godot: spec lightBake key 'tintStep' is not bound by the SDK",
  ]);

  // Prefix never matches.
  writeFile(
    root,
    'packages/engine-core/src/sdk/godot/tuning.ts',
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; B.tintStepMax;\n',
  );
  assert.deepEqual(run(root).errors, [
    "godot: spec lightBake key 'tintStep' is not bound by the SDK",
  ]);

  // Comments, string/template/regex literals and unrelated identifiers never count.
  for (const source of [
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; // B.tintStep\n',
    'const B = WORLD_LIGHT_BAKE;\nB.tintLevels; /* WORLD_LIGHT_BAKE.tintStep */\n',
    'const label = "WORLD_LIGHT_BAKE.tintStep"; WORLD_LIGHT_BAKE.tintLevels;\n',
    'const doc = `WORLD_LIGHT_BAKE.tintStep`; WORLD_LIGHT_BAKE.tintLevels;\n',
    "const B = 'x = WORLD_LIGHT_BAKE'; B.tintStep; WORLD_LIGHT_BAKE.tintLevels;\n",
    'const re = /WORLD_LIGHT_BAKE.tintStep/; WORLD_LIGHT_BAKE.tintLevels;\n',
    'const other = { tintStep: 1 }; other.tintStep; WORLD_LIGHT_BAKE.tintLevels;\n',
  ]) {
    writeFile(root, 'packages/engine-core/src/sdk/godot/tuning.ts', source);
    assert.deepEqual(
      run(root).errors,
      ["godot: spec lightBake key 'tintStep' is not bound by the SDK"],
      source,
    );
  }

  // Real executable expressions, aliases and typed parameters count.
  for (const source of [
    'const s = `${WORLD_LIGHT_BAKE.tintLevels}:${WORLD_LIGHT_BAKE.tintStep}`;\n',
    'const build = (bake: WorldLightBakeSpec = WORLD_LIGHT_BAKE) => bake.tintLevels + bake.tintStep;\n',
  ]) {
    writeFile(root, 'packages/engine-core/src/sdk/godot/tuning.ts', source);
    assert.deepEqual(run(root).errors, [], source);
  }
}

// 5. Real repository is in sync and scans each engine host file exactly once.
{
  const SCANNED = /\.(ts|gd|cs)$/;
  const countFiles = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && SCANNED.test(entry.name)).length
      : 0;
  const expectedReads = ['three', 'godot', 'unity'].reduce(
    (sum, engine) =>
      sum +
      countFiles(path.join(REPO_ROOT, 'packages/engine-core/src/sdk', engine)) +
      countFiles(path.join(REPO_ROOT, 'packages/library/sdk', engine)),
    0,
  );
  const result = runSdkParity();
  assert.deepEqual(result.errors, []);
  assert.ok(expectedReads > 0);
  assert.equal(result.sourceReads, expectedReads);
}

// 6. Generated environment projection in sdk/spec/ambient.ts: drift fails, --write regenerates from std.
{
  const root = makeFixture();
  fs.cpSync(path.join(REPO_ROOT, 'packages/library/std'), path.join(root, 'packages/library/std'), {
    recursive: true,
  });
  const specRel = 'packages/library/sdk/spec/ambient.ts';
  const stdAmbientRel = 'packages/library/std/core/vfx/ambient.ashfox';
  writeFile(root, specRel, fs.readFileSync(path.join(REPO_ROOT, specRel), 'utf8'));
  assert.deepEqual(run(root).errors, []);

  // Mutating std ambient record must fail closed until --write regenerates ambient.ts.
  const stdAmbient = fs.readFileSync(path.join(root, stdAmbientRel), 'utf8');
  writeFile(root, stdAmbientRel, stdAmbient.replace('wetness = 0.72;', 'wetness = 0.85;'));
  assert.match(run(root).errors.join('\n'), /ambient\.ts: generated environment block drifted/);
  const regenerated = run(root, { write: true });
  assert.deepEqual(regenerated.errors, []);
  assert.deepEqual(regenerated.written, [specRel]);
  const updated = fs.readFileSync(path.join(root, specRel), 'utf8');
  assert.ok(updated.includes('"wetness":0.85') && !updated.includes('"response":'));
  assert.deepEqual(run(root).errors, []);

  writeFile(root, specRel, 'export const environment = {};\n');
  assert.match(run(root).errors.join('\n'), /required generated 'environment' block is missing/);
}

process.stdout.write('sdkParity tests passed\n');
