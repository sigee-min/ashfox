'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSdkParity } = require('./sdkParity');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const contract = {
  atmo: { kind: 'key', symbols: ['skyRadius', 'cloudCoverage'] },
  wetness: { kind: 'uniform', symbols: ['uAshfoxRainIntensity'] },
};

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
    path.join(REPO_ROOT, 'library/sdk/shader-core/noise.core.glsl'),
    'utf8',
  );
  writeFile(root, 'library/sdk/shader-core/noise.core.glsl', kernel);
  for (const engine of ['three', 'godot', 'unity']) {
    writeFile(
      root,
      `packages/engine-core/src/sdk/${engine}/tuning.ts`,
      'A.skyRadius; A.cloudCoverage;\n',
    );
    writeFile(root, `library/sdk/${engine}/runtime.txt`, 'ignored');
  }
  writeFile(root, 'library/sdk/three/v1/uniforms.ts', "const u = 'uAshfoxRainIntensity';\n");
  writeFile(root, 'library/sdk/godot/v1/rain.gd', 'var u = "uAshfoxRainIntensity"\n');
  writeFile(root, 'library/sdk/unity/v1/Rain.cs', 'const string U = "uAshfoxRainIntensity";\n');
  return root;
};

const shaderFiles = {
  three: 'library/sdk/three/v1/world.glsl',
  godot: 'library/sdk/godot/v1/world.gdshader',
  unity: 'library/sdk/unity/v1/World.hlsl',
};

const stale =
  'void main() {}\n  // @ashfox:generated-start noise\n  stale\n  // @ashfox:generated-end noise\n';

const run = (root, extra = {}) => runSdkParity({ root, contract, ...extra });

// 1. Clean fixture without blocks passes.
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

  // A single modified byte inside a block is detected.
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
    '// @ashfox:generated-start sky\n// @ashfox:generated-end sky\n',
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
}

// 4. Spec contract parity: missing symbols fail unless staged; stale staging fails.
{
  const root = makeFixture();
  writeFile(root, 'packages/engine-core/src/sdk/godot/tuning.ts', 'A.skyRadius;\n');
  assert.deepEqual(run(root).errors, [
    "godot: spec atmo key 'cloudCoverage' is missing from the SDK and not staged",
  ]);
  const adoption = { pending: { godot: { atmo: ['cloudCoverage'] } } };
  writeFile(root, 'library/sdk/spec/adoption.json', JSON.stringify(adoption));
  const staged = run(root);
  assert.deepEqual(staged.errors, []);
  assert.equal(staged.pending, 1);
  adoption.pending.three = { atmo: ['skyRadius'], water: ['ior'] };
  adoption.pending.godot.atmo.push('notAKey');
  writeFile(root, 'library/sdk/spec/adoption.json', JSON.stringify(adoption));
  const errors = run(root).errors.join('\n');
  assert.match(errors, /three\.atmo 'skyRadius' is adopted; remove it from pending/);
  assert.match(errors, /unknown spec group 'water'/);
  assert.match(errors, /godot\.atmo lists undeclared 'notAKey'/);
}

// 5. Key matching is token-exact so prefixes never count as adoption.
{
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/unity/tuning.ts',
    'A.skyRadiusMax; A.cloudCoverage;\n',
  );
  assert.deepEqual(run(root).errors, [
    "unity: spec atmo key 'skyRadius' is missing from the SDK and not staged",
  ]);
}

// 6. The real repository is in sync and fast.
{
  const started = process.hrtime.bigint();
  const result = runSdkParity();
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.deepEqual(result.errors, []);
  assert.ok(ms < 200, `sdk-parity took ${ms}ms`);
}

process.stdout.write('sdkParity tests passed\n');
