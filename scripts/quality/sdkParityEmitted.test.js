'use strict';

/**
 * Generator declarations adopt a uniform only through the shader output the
 * normal `generateRuntimeSdk` entrypoint actually emits: a canonical spec
 * interpolation in an unused template never counts, an emitted declaration
 * does, and a throwing generator is reported and adopts nothing.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REQUIRED_INTERFACE_METHODS, runSdkParity } = require('./sdkParity');

const contract = {
  wetnessUniforms: {
    kind: 'uniform',
    source: 'WETNESS_UNIFORMS',
    symbols: ['uAshfoxRainIntensity'],
  },
};

const fixtures = [];
process.on('exit', () => {
  for (const root of fixtures) fs.rmSync(root, { recursive: true, force: true });
});

const writeFile = (root, rel, text) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const makeFixture = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-emitted-'));
  fixtures.push(root);
  return root;
};

{
  const uniformError = (engine) =>
    `${engine}: spec wetnessUniforms uniform 'uAshfoxRainIntensity' is not bound by the SDK and not staged`;
  const tuning =
    "const WETNESS_UNIFORMS = { rainIntensity: 'uAshfoxRainIntensity' };\n" +
    'export const unused = () => `uniform float ${WETNESS_UNIFORMS.rainIntensity};`;\n' +
    'export const used = () => `uniform float ${WETNESS_UNIFORMS.rainIntensity};\\nvoid f() {}`;\n';
  const fixtureWith = (emit) => {
    const root = makeFixture();
    writeFile(root, 'packages/engine-core/src/sdk/godot/wetness.ts', tuning);
    writeFile(
      root,
      'packages/engine-core/src/sdk/index.ts',
      "import { used, unused } from './godot/wetness';\n" +
        'void used; void unused;\n' +
        `export const generateRuntimeSdk = (target: string) => ${emit};\n`,
    );
    return runSdkParity({ root, contract }).errors;
  };
  const godotOnly = (files) => `target === 'godot' ? [${files.join(', ')}] : []`;

  // Negative: only the unused template interpolates the canonical constant.
  const unusedErrors = fixtureWith(
    godotOnly(["{ fileName: 'w.gdshader', content: 'void f() {}' }"]),
  );
  assert.ok(unusedErrors.includes(uniformError('godot')), unusedErrors.join('\n'));
  // Negative: emitted, but only into a host-language file or a shader comment.
  for (const file of [
    "{ fileName: 'w.gd', content: used() }",
    "{ fileName: 'w.gdshader', content: '// ' + used() }",
  ]) {
    const errors = fixtureWith(godotOnly([file]));
    assert.ok(errors.includes(uniformError('godot')), file);
  }
  // Positive: the entrypoint emits the declaration into a shader file.
  const emittedErrors = fixtureWith(godotOnly(["{ fileName: 'w.gdshader', content: used() }"]));
  assert.ok(!emittedErrors.includes(uniformError('godot')), emittedErrors.join('\n'));
  // A throwing generator is reported and adopts nothing.
  const thrownErrors = fixtureWith("(() => { throw new Error('boom'); })()");
  assert.ok(thrownErrors.includes('godot: SDK generator failed: boom'));
  assert.ok(thrownErrors.includes(uniformError('godot')));
}

// Every uniform binding is present in standalone shader sources and only the
// generator entrypoint is missing: the gate fails explicitly, naming the
// generator source, instead of passing on the remaining bindings.
{
  const entrypointError =
    'packages/engine-core/src/sdk/index.ts: SDK generator source is missing generateRuntimeSdk';
  const fixtureWithBindings = () => {
    const root = makeFixture();
    const declaration = 'uniform float uAshfoxRainIntensity;\nvoid f() {}\n';
    writeFile(root, 'packages/engine-core/src/sdk/three/wetness.glsl', declaration);
    writeFile(root, 'packages/engine-core/src/sdk/godot/wetness.gdshader', declaration);
    writeFile(root, 'packages/engine-core/src/sdk/unity/wetness.hlsl', declaration);
    return root;
  };
  // Control: with the entrypoint present the bindings alone satisfy the contract.
  const present = fixtureWithBindings();
  writeFile(
    present,
    'packages/engine-core/src/sdk/index.ts',
    'export const generateRuntimeSdk = (_target: string) => [];\n',
  );
  assert.deepEqual(runSdkParity({ root: present, contract }).errors, []);
  // Entrypoint file absent.
  const absentFile = fixtureWithBindings();
  assert.deepEqual(runSdkParity({ root: absentFile, contract }).errors, [entrypointError]);
  // Entrypoint file present but generateRuntimeSdk export absent.
  const absentExport = fixtureWithBindings();
  writeFile(absentExport, 'packages/engine-core/src/sdk/index.ts', 'export const other = 1;\n');
  assert.deepEqual(runSdkParity({ root: absentExport, contract }).errors, [entrypointError]);
}

// Cross-engine required public interface gate: verified against emitted runtime/actor
// outputs, rejecting missing, call-only, private/internal, and uncomposed declarations,
// and enforcing staged adoption in adoption.json (including setWetness).
{
  assert.ok(REQUIRED_INTERFACE_METHODS.three.includes('setWetness'));
  assert.ok(REQUIRED_INTERFACE_METHODS.godot.includes('set_wetness'));
  assert.ok(REQUIRED_INTERFACE_METHODS.unity.includes('SetWetness'));

  const ifaceError = (engine, method) =>
    `${engine}: required cross-engine interface method '${method}' is missing from emitted SDK`;

  const runInterfaceFixture = (emittedByEngine, options = {}) => {
    const root = makeFixture();
    if (options.uncomposed) {
      for (const [rel, text] of Object.entries(options.uncomposed)) writeFile(root, rel, text);
    }
    if (options.adoption) {
      writeFile(root, 'library/sdk/spec/adoption.json', JSON.stringify(options.adoption));
    }
    writeFile(
      root,
      'packages/engine-core/src/sdk/index.ts',
      `const EMITTED = ${JSON.stringify(emittedByEngine)};\n` +
        'export const generateRuntimeSdk = (target: string) => EMITTED[target as keyof typeof EMITTED] ?? [];\n',
    );
    return runSdkParity({
      root,
      contract: {},
      requiredInterface: options.requiredInterface ?? {
        three: ['setTimeStage', 'setWetness'],
        godot: ['set_time_stage', 'set_wetness'],
        unity: ['SetTimeStage', 'SetWetness'],
      },
    });
  };

  // Negative: missing, call-only, private/non-public, comment/string, and uncomposed declarations.
  const badSamples = {
    three: [
      '',
      "setTimeStage('noon'); world.setTimeStage('noon');",
      'class W { private setTimeStage(s: string) {} protected setWeather() {} #setTimeStage() {} }',
      'function setTimeStage(s: string) {}',
      'export interface W { setTimeStage(s: string): void; }',
      '// setTimeStage(s) {}\nconst s = "setTimeStage(s) {}";',
    ],
    godot: [
      '',
      'set_time_stage("noon")\nworld.set_time_stage("noon")',
      'func _set_time_stage(stage: String) -> void:\n\tpass',
      '# func set_time_stage(stage: String) -> void:\nvar s := "func set_time_stage(stage: String):"',
    ],
    unity: [
      '',
      'SetTimeStage("noon"); world.SetTimeStage("noon");',
      'private void SetTimeStage(string stage) {}\ninternal void SetTimeStage(string stage) {}\nvoid SetTimeStage(string stage) {}',
      '// public void SetTimeStage(string stage) {}\nstring s = "public void SetTimeStage(string stage) {}";',
    ],
  };
  const fileNames = {
    three: 'ashfox-three.ts',
    godot: 'ashfox_runtime.gd',
    unity: 'AshfoxRuntime.cs',
  };
  const checkedMethods = {
    three: 'setTimeStage',
    godot: 'set_time_stage',
    unity: 'SetTimeStage',
  };

  for (const engine of ['three', 'godot', 'unity']) {
    for (const sample of badSamples[engine]) {
      const res = runInterfaceFixture(
        { [engine]: [{ fileName: fileNames[engine], content: sample }] },
        { requiredInterface: { [engine]: [checkedMethods[engine]] } },
      );
      assert.ok(
        res.errors.includes(ifaceError(engine, checkedMethods[engine])),
        `${engine} must reject: ${sample}`,
      );
    }
  }

  // Negative: valid public declarations sitting in uncomposed library/sdk files do not satisfy emitted check.
  const uncomposedRes = runInterfaceFixture(
    {
      three: [{ fileName: 'ashfox-three.ts', content: '' }],
      godot: [{ fileName: 'ashfox_runtime.gd', content: '' }],
      unity: [{ fileName: 'AshfoxRuntime.cs', content: '' }],
    },
    {
      uncomposed: {
        'library/sdk/three/core/unused.ts': 'export const w = { setTimeStage(s: string) {} };\n',
        'library/sdk/godot/core/unused.gd': 'func set_time_stage(stage: String) -> void:\n\tpass\n',
        'library/sdk/unity/core/Unused.cs': 'public void SetTimeStage(string stage) {}\n',
      },
      requiredInterface: {
        three: ['setTimeStage'],
        godot: ['set_time_stage'],
        unity: ['SetTimeStage'],
      },
    },
  );
  assert.deepEqual(uncomposedRes.errors, [
    ifaceError('three', 'setTimeStage'),
    ifaceError('godot', 'set_time_stage'),
    ifaceError('unity', 'SetTimeStage'),
  ]);

  // Positive + staged adoption: emitted public methods pass, staged wetness counts as pending,
  // and adopting a staged method fails as stale until removed from adoption.json.
  const emittedOk = {
    three: [
      {
        fileName: 'ashfox-three.ts',
        content: 'export const w = { setTimeStage(stage) {} };\n',
      },
    ],
    godot: [
      {
        fileName: 'ashfox_runtime.gd',
        content: '\tfunc set_time_stage(stage: String) -> Dictionary:\n\t\treturn {}\n',
      },
    ],
    unity: [
      {
        fileName: 'AshfoxRuntime.cs',
        content: 'public AshfoxWorldTimeStage SetTimeStage(string stage) { return null; }\n',
      },
    ],
  };
  const stagedAdoption = {
    pending: {
      three: { interface: ['setWetness'] },
      godot: { interface: ['set_wetness'] },
      unity: { interface: ['SetWetness'] },
    },
  };
  const stagedRes = runInterfaceFixture(emittedOk, {
    adoption: stagedAdoption,
  });
  assert.deepEqual(stagedRes.errors, []);
  assert.equal(stagedRes.pending, 3);

  const staleRes = runInterfaceFixture(
    {
      ...emittedOk,
      three: [
        {
          fileName: 'ashfox-three.ts',
          content: 'export const w = { setTimeStage(stage) {}, setWetness(v: number) {} };\n',
        },
      ],
    },
    { adoption: stagedAdoption },
  );
  assert.deepEqual(staleRes.errors, [
    "library/sdk/spec/adoption.json: three.interface 'setWetness' is adopted; remove it from pending",
  ]);
}

process.stdout.write('sdkParityEmitted tests passed\n');
