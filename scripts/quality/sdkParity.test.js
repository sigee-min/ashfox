'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runSdkParity } = require('./sdkParity');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const contract = {
  atmo: {
    kind: 'key',
    source: 'WORLD_ATMO_TUNING',
    symbols: ['skyRadius', 'cloudCoverage'],
  },
  wetnessUniforms: {
    kind: 'uniform',
    source: 'WETNESS_UNIFORMS',
    symbols: ['uAshfoxRainIntensity'],
  },
};

const ATMO_GENERATOR = 'const A = WORLD_ATMO_TUNING;\nA.skyRadius; A.cloudCoverage;\n';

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
    writeFile(root, `packages/engine-core/src/sdk/${engine}/${tuningFile}`, ATMO_GENERATOR);
    writeFile(root, `packages/library/sdk/${engine}/runtime.txt`, 'ignored');
  }
  writeFile(
    root,
    'packages/library/sdk/three/v1/uniforms.ts',
    "material.uniforms['uAshfoxRainIntensity'].value = rain;\n",
  );
  writeFile(
    root,
    'packages/library/sdk/godot/v1/rain.gd',
    'material.set_shader_parameter("uAshfoxRainIntensity", rain)\n',
  );
  writeFile(
    root,
    'packages/library/sdk/unity/v1/Rain.cs',
    'static readonly int U = Shader.PropertyToID("uAshfoxRainIntensity");\n',
  );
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

// 4. Spec contract parity: missing symbols fail unless staged; stale staging fails.
{
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/godot/tuning.ts',
    'const A = WORLD_ATMO_TUNING;\nA.skyRadius;\n',
  );
  assert.deepEqual(run(root).errors, [
    "godot: spec atmo key 'cloudCoverage' is not bound by the SDK and not staged",
  ]);
  const adoption = { pending: { godot: { atmo: ['cloudCoverage'] } } };
  writeFile(root, 'packages/library/sdk/spec/adoption.json', JSON.stringify(adoption));
  const staged = run(root);
  assert.deepEqual(staged.errors, []);
  assert.equal(staged.pending, 1);
  adoption.pending.three = { atmo: ['skyRadius'], water: ['ior'] };
  adoption.pending.godot.atmo.push('notAKey');
  writeFile(root, 'packages/library/sdk/spec/adoption.json', JSON.stringify(adoption));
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
    'const A = WORLD_ATMO_TUNING;\nA.skyRadiusMax; A.cloudCoverage;\n',
  );
  assert.deepEqual(run(root).errors, [
    "unity: spec atmo key 'skyRadius' is not bound by the SDK and not staged",
  ]);
}

// A typed C# parameter binds keys only inside the declaring method.
{
  const root = makeFixture();
  const options = { contract: { ...contract, atmo: { ...contract.atmo, specType: 'Atmo' } } };
  writeFile(root, 'packages/engine-core/src/sdk/unity/tuning.ts', '');
  const check = (read) => {
    writeFile(
      root,
      'packages/library/sdk/unity/v1/Atmo.cs',
      `
      class Adapter {
        void Bind(bool active, Atmo settings) {
          if (active) { Apply(settings.cloudCoverage); }
          Log("}");
          ${read}
        }
        void Other(Unrelated settings) { Apply(settings.skyRadius); }
      }
    `,
    );
    return run(root, options).errors;
  };
  assert.deepEqual(check('Apply(settings.skyRadius);'), []);
  assert.deepEqual(check(''), [
    "unity: spec atmo key 'skyRadius' is not bound by the SDK and not staged",
  ]);
}

// 6. Comments, unrelated identifiers, library-only names and uniform prefixes never
//    count as adoption; only generator bindings and exact uniform bindings do.
{
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/three/index.ts',
    [
      'const A = WORLD_ATMO_TUNING;',
      'A.skyRadius; // A.cloudCoverage',
      '/* WORLD_ATMO_TUNING.cloudCoverage */',
      'crowd.cloudCoverage; const s = `// ${A.skyRadius}`;',
      "const re = /['`]/; const cloudCoverage = 1;",
      '',
    ].join('\n'),
  );
  writeFile(
    root,
    'packages/library/sdk/three/v1/runtime.ts',
    'meta.cloudCoverage = A.cloudCoverage;\n',
  );
  writeFile(
    root,
    'packages/library/sdk/three/v1/uniforms.ts',
    "// 'uAshfoxRainIntensity'\nconst u = 'uAshfoxRainIntensityDebug';\n",
  );
  writeFile(
    root,
    'packages/library/sdk/three/v1/world.glsl',
    '// uniform float uAshfoxRainIntensity;\nuniform float uAshfoxRainIntensityDebug;\n',
  );
  assert.deepEqual(run(root).errors, [
    "three: spec atmo key 'cloudCoverage' is not bound by the SDK and not staged",
    "three: spec wetnessUniforms uniform 'uAshfoxRainIntensity' is not bound by the SDK and not staged",
  ]);

  // Generator aliases, direct constant access, template projection and every
  // uniform binding form are recognised.
  writeFile(
    root,
    'packages/engine-core/src/sdk/three/index.ts',
    'const build = (atmo: Spec = WORLD_ATMO_TUNING) => atmo.skyRadius;\n' +
      'const t = pickKnownKeys(WORLD_ATMO_TUNING, SDK_DEFAULT_ATMO);\n',
  );
  writeFile(
    root,
    'packages/library/sdk/three/v1/runtime.ts',
    'export const SDK_DEFAULT_ATMO: Spec = {\n  nested: { skyRadius: 1 },\n  cloudCoverage: 0.5,\n};\n',
  );
  writeFile(root, 'packages/library/sdk/three/v1/uniforms.ts', '');
  writeFile(
    root,
    'packages/library/sdk/three/v1/world.glsl',
    'uniform highp float uAshfoxRainIntensity;\n',
  );
  writeFile(root, 'packages/library/sdk/godot/v1/rain.gd', '# "uAshfoxRainIntensity"\n');
  writeFile(
    root,
    'packages/library/sdk/godot/v1/world.gdshader',
    'uniform float uAshfoxRainIntensity : hint_range(0, 1);\n',
  );
  writeFile(root, 'packages/library/sdk/unity/v1/Rain.cs', '');
  writeFile(root, 'packages/library/sdk/unity/v1/World.hlsl', 'float uAshfoxRainIntensity;\n');
  assert.deepEqual(run(root).errors, []);
  writeFile(root, 'packages/library/sdk/unity/v1/World.hlsl', '');
  writeFile(
    root,
    'packages/library/sdk/unity/v1/Rain.ts',
    'const m = { uniforms: { uAshfoxRainIntensity: { value: 0 } } };\n',
  );
  assert.deepEqual(run(root).errors, []);
}

// 6b. Unrelated string literals and object keys that merely spell a tuning
//     binding or uniform name never count; real binding expressions do.
{
  const root = makeFixture();
  const wetnessKeyError = (engine) =>
    `${engine}: spec wetness key 'puddleThreshold' is not bound by the SDK and not staged`;
  const uniformError = (engine) =>
    `${engine}: spec wetnessUniforms uniform 'uAshfoxRainIntensity' is not bound by the SDK and not staged`;
  const generator = 'packages/engine-core/src/sdk/godot/tuning.ts';
  const host = 'packages/library/sdk/godot/v1/rain.ts';
  const errorsFor = (engine) => runSdkParity({ root }).errors.filter((e) => e.startsWith(engine));

  for (const source of [
    'const label = "WETNESS_TUNING.puddleThreshold";\n',
    "const W = WETNESS_TUNING;\nconst label = 'W.puddleThreshold';\n",
    'const doc = `WETNESS_TUNING.puddleThreshold`;\n',
    "const W = 'x = WETNESS_TUNING'; W.puddleThreshold;\n",
    'const re = /WETNESS_TUNING.puddleThreshold/;\n',
  ]) {
    writeFile(root, generator, source);
    assert.ok(errorsFor('godot').includes(wetnessKeyError('godot')), source);
  }
  for (const source of [
    'const W = WETNESS_TUNING;\nW.puddleThreshold;\n',
    'const s = `t=${WETNESS_TUNING.puddleThreshold}`;\n',
  ]) {
    writeFile(root, generator, source);
    assert.ok(!errorsFor('godot').includes(wetnessKeyError('godot')), source);
  }
  writeFile(root, generator, '');
  writeFile(root, 'packages/library/sdk/godot/v1/rain.gd', '');

  for (const source of [
    "const name = 'uAshfoxRainIntensity';\n",
    'const names = ["uAshfoxRainIntensity", "uAshfoxSurfaceWetness"];\n',
    'const meta = { uAshfoxRainIntensity: 0 };\n',
    'log(`set_shader_parameter("uAshfoxRainIntensity", 1)`);\n',
    'mat.set_shader_parameter("uAshfoxRainIntensityDebug", 1);\n',
    'crowd.uniforms_meta.uAshfoxRainIntensity = 1;\n',
  ]) {
    writeFile(root, host, source);
    assert.ok(errorsFor('godot').includes(uniformError('godot')), source);
  }
  for (const source of [
    'mat.set_shader_parameter("uAshfoxRainIntensity", rain);\n',
    'RenderingServer.material_set_param(rid, &"uAshfoxRainIntensity", rain);\n',
    "material.SetFloat('uAshfoxRainIntensity', rain);\n",
    'const id = Shader.PropertyToID("uAshfoxRainIntensity");\n',
    "material.uniforms['uAshfoxRainIntensity'].value = rain;\n",
    'material.uniforms.uAshfoxRainIntensity.value = rain;\n',
  ]) {
    writeFile(root, host, source);
    assert.ok(!errorsFor('godot').includes(uniformError('godot')), source);
  }
  writeFile(root, host, '');

  // Declaration-shaped host strings never count, in any host language or
  // engine directory, nor do generator templates read lexically (even ones
  // interpolating the spec constant); only standalone shader sources do here.
  // Generator output counts only when actually emitted (sdkParityEmitted.test.js).
  const declarationStrings = [
    [host, 'const shader = `uniform float uAshfoxRainIntensity;`;\n'],
    [host, "const doc = 'uniform float uAshfoxRainIntensity;';\n"],
    [host, 'const hlsl = "float uAshfoxRainIntensity;";\n'],
    ['packages/library/sdk/godot/v1/rain.gd', 'var code = "uniform float uAshfoxRainIntensity;"\n'],
    ['packages/library/sdk/godot/v1/Rain.cs', 'const string S = "float uAshfoxRainIntensity;";\n'],
    [generator, 'const shader = `uniform float uAshfoxRainIntensity;`;\n'],
    [generator, 'const U = WETNESS_UNIFORMS;\nconst s = "uniform float ${U.rainIntensity};";\n'],
    [generator, 'const s = `uniform float ${OTHER_UNIFORMS.rainIntensity};`;\n'],
    [generator, 'const s = `uniform float ${WETNESS_UNIFORMS.surfaceWetness};`;\n'],
    [generator, 'const s = `${WETNESS_UNIFORMS.rainIntensity}`;\n'],
    [generator, 'const s = `uniform float ${WETNESS_UNIFORMS.rainIntensity};`;\n'],
    [
      generator,
      'const U = WETNESS_UNIFORMS;\nconst s = `\nuniform highp float ${ U.rainIntensity };\n`;\n',
    ],
    [generator, 'const s = `float ${WETNESS_UNIFORMS.rainIntensity};`;\n'],
  ];
  for (const [file, source] of declarationStrings) {
    writeFile(root, file, source);
    assert.ok(errorsFor('godot').includes(uniformError('godot')), `${file}: ${source}`);
    writeFile(root, file, '');
  }
  const shaderSources = [
    ['packages/library/sdk/godot/v1/world.gdshader', 'uniform float uAshfoxRainIntensity;\n'],
    [
      'packages/library/sdk/godot/v1/world.gdshaderinc',
      'uniform float uAshfoxRainIntensity : hint_range(0, 1);\n',
    ],
    ['packages/library/sdk/godot/v1/World.hlsl', 'float uAshfoxRainIntensity;\n'],
  ];
  for (const [file, source] of shaderSources) {
    writeFile(root, file, source);
    assert.ok(!errorsFor('godot').includes(uniformError('godot')), `${file}: ${source}`);
    writeFile(root, file, '');
  }
}

// 7. The canonical contract covers wetness tuning keys: an unstaged key fails.
{
  const root = makeFixture();
  const errors = runSdkParity({ root }).errors;
  for (const key of ['skyExposureDryCutoff', 'puddleThreshold'])
    assert.ok(
      errors.includes(`godot: spec wetness key '${key}' is not bound by the SDK and not staged`),
      key,
    );
  writeFile(
    root,
    'packages/engine-core/src/sdk/godot/tuning.ts',
    'const W = WETNESS_TUNING;\nW.puddleThreshold;\n',
  );
  const bound = runSdkParity({ root }).errors;
  assert.ok(!bound.some((error) => error.startsWith("godot: spec wetness key 'puddleThreshold'")));
}

// 8. The real repository is in sync. Performance regression is checked by a
//    deterministic work budget (every engine source is scanned exactly once)
//    rather than wall-clock time, so CPU contention cannot fail the suite.
{
  const SCANNED = /\.(ts|glsl|gd|gdshader|gdshaderinc|cs|shader|hlsl|cginc)$/;
  const countFiles = (dir) =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile() && SCANNED.test(entry.name)).length
      : 0;
  const shared = path.join(REPO_ROOT, 'packages/engine-core/src/sdk/shaderDefines.ts');
  const expectedReads = ['three', 'godot', 'unity'].reduce(
    (sum, engine) =>
      sum +
      countFiles(path.join(REPO_ROOT, 'packages/engine-core/src/sdk', engine)) +
      countFiles(path.join(REPO_ROOT, 'packages/library/sdk', engine)),
    Number(fs.statSync(shared).isFile()), // both native targets share this single read
  );
  const result = runSdkParity();
  assert.deepEqual(result.errors, []);
  assert.ok(expectedReads > 0);
  assert.equal(result.sourceReads, expectedReads);
}

// Required shader-core targets: a missing file or marker pair fails; synced blocks pass.
{
  const root = makeFixture();
  const requiredBlocks = { [shaderFiles.godot]: ['noise'], [shaderFiles.unity]: ['noise'] };
  writeFile(root, shaderFiles.godot, 'shader_type sky;\n');
  const missing = run(root, { requiredBlocks }).errors;
  assert.deepEqual(missing, [
    `${shaderFiles.godot}: required generated 'noise' block is missing`,
    `${shaderFiles.unity}: required shader-core target is missing`,
  ]);
  for (const rel of Object.keys(requiredBlocks)) writeFile(root, rel, stale);
  assert.deepEqual(run(root, { requiredBlocks, write: true }).errors, []);
  assert.deepEqual(run(root, { requiredBlocks }).errors, []);
}

// A sibling generator cannot satisfy a target by itself. Both blocks must be emitted.
for (const wet of [false, true]) {
  const root = makeFixture();
  writeFile(root, 'packages/engine-core/src/sdk/unity/tuning.ts', '');
  writeFile(
    root,
    'packages/engine-core/src/sdk/shaderDefines.ts',
    `
    const WORLD_ATMO_TUNING = {skyRadius:1,cloudCoverage:2};
    const A = WORLD_ATMO_TUNING;
    export const waterDefines = () => '#define WATER ' + A.skyRadius;
    export const wetnessDefines = () => '#define WET ' + A.cloudCoverage;
  `,
  );
  writeFile(
    root,
    'packages/engine-core/src/sdk/index.ts',
    `
    export const generateRuntimeSdk = target => target === 'unity' ?
      [{fileName:'Water.shader',content:'#define WATER 1\\n${wet ? '#define WET 2' : ''}'}] : [];
  `,
  );
  assert.deepEqual(
    run(root).errors,
    wet
      ? []
      : contract.atmo.symbols.map(
          (key) => "unity: spec atmo key '" + key + "' is not bound by the SDK and not staged",
        ),
  );
}

// Generated environment projection in sdk/spec/ambient.ts: drift fails, --write regenerates from std.
{
  const root = makeFixture();
  fs.cpSync(path.join(REPO_ROOT, 'packages/library/std'), path.join(root, 'packages/library/std'), {
    recursive: true,
  });
  const specRel = 'packages/library/sdk/spec/ambient.ts';
  const originalSpec = fs.readFileSync(path.join(REPO_ROOT, specRel), 'utf8');
  writeFile(root, specRel, originalSpec);
  assert.deepEqual(run(root).errors, []);

  // Mutate std ambient record and confirm drift is detected and regenerated cleanly in one pass.
  const stdAmbientRel = 'packages/library/std/core/vfx/ambient.ashfox';
  const stdAmbient = fs.readFileSync(path.join(root, stdAmbientRel), 'utf8');
  writeFile(root, stdAmbientRel, stdAmbient.replace('wetness = 0.72;', 'wetness = 0.85;'));
  const drifted = run(root);
  assert.equal(drifted.errors.length, 1);
  assert.match(drifted.errors[0], /ambient\.ts: generated environment block drifted/);

  const regenerated = run(root, { write: true });
  assert.deepEqual(regenerated.errors, []);
  assert.deepEqual(regenerated.written, [specRel]);
  const updatedSpec = fs.readFileSync(path.join(root, specRel), 'utf8');
  assert.ok(updatedSpec.includes('"wetness":0.85'));
  assert.ok(!updatedSpec.includes('"response":'));
  assert.deepEqual(run(root).errors, []);

  // Removing the generated block markers must fail closed.
  writeFile(root, specRel, 'export const environment = {};\n');
  assert.match(run(root).errors.join('\n'), /required generated 'environment' block is missing/);
}

process.stdout.write('sdkParity tests passed\n');
