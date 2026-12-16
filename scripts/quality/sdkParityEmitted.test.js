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
// outputs, scoped to each method's actual public owner interface/class (rejecting missing,
// call-only, private/internal, unrelated/non-public/non-returned owners, and uncomposed
// declarations), and enforcing staged adoption in adoption.json (including setWetness).
{
  assert.ok(
    REQUIRED_INTERFACE_METHODS.three.some(
      (entry) => entry.owner === 'AshfoxWorldHandle' && entry.method === 'setWetness',
    ),
  );
  assert.ok(
    REQUIRED_INTERFACE_METHODS.godot.some(
      (entry) => entry.owner === 'AshfoxWorldHandle' && entry.method === 'set_wetness',
    ),
  );
  assert.ok(
    REQUIRED_INTERFACE_METHODS.unity.some(
      (entry) => entry.owner === 'AshfoxWorldHandle' && entry.method === 'SetWetness',
    ),
  );

  const ifaceError = (engine, owner, method) =>
    `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`;

  const runInterfaceFixture = (emittedByEngine, options = {}) => {
    const root = makeFixture();
    if (options.uncomposed) {
      for (const [rel, text] of Object.entries(options.uncomposed)) writeFile(root, rel, text);
    }
    if (options.adoption) {
      writeFile(root, 'packages/library/sdk/spec/adoption.json', JSON.stringify(options.adoption));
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
        three: [
          { owner: 'AshfoxWorldHandle', method: 'setTimeStage' },
          { owner: 'AshfoxWorldHandle', method: 'setWetness' },
          { owner: 'AshfoxActor', method: 'equip' },
        ],
        godot: [
          { owner: 'AshfoxWorldHandle', method: 'set_time_stage' },
          { owner: 'AshfoxWorldHandle', method: 'set_wetness' },
          { owner: 'AshfoxActor', method: 'equip' },
        ],
        unity: [
          { owner: 'AshfoxWorldHandle', method: 'SetTimeStage' },
          { owner: 'AshfoxWorldHandle', method: 'SetWetness' },
          { owner: 'AshfoxAssetActor', method: 'Equip' },
        ],
      },
    });
  };

  // Mirror the emitted public factory: loadWorld is itself produced by a factory,
  // assigns its result later, and spawn delegates to a local factory. Both are
  // exposed on the returned runtime, not merely typed as standalone handles.
  const threeSdk = ({
    worldBody = 'let handle: AshfoxWorldHandle; handle = { setTimeStage(stage) {} }; return handle;',
    actorBody = 'const actor: AshfoxActor = { async equip(socket) {} }; return actor;',
    worldExport = 'export ',
    runtimeExport = 'export ',
    wetness = false,
    extra = '',
  } = {}) =>
    `${worldExport}interface AshfoxWorldHandle { setTimeStage(stage: string): void; ${wetness ? 'setWetness(v: number): void;' : ''} }\n` +
    'export interface AshfoxActor { equip(socket: string): void; }\n' +
    'export interface AshfoxRuntime { loadWorld(): Promise<AshfoxWorldHandle>; spawn(): Promise<AshfoxActor>; }\n' +
    `function createWorld(): AshfoxWorldHandle { ${worldBody} }\n` +
    'function createWorldLoader() { return async (): Promise<AshfoxWorldHandle> => { let handle: AshfoxWorldHandle; handle = createWorld(); return handle; }; }\n' +
    `function createActor(): AshfoxActor { ${actorBody} }\n` +
    `${runtimeExport}function createAshfoxRuntime(): AshfoxRuntime { const loadWorld = createWorldLoader(); const spawnActor = async () => createActor(); const spawn = () => spawnActor(); return { loadWorld, spawn }; }\n` +
    extra;

  const unityRuntime = (body) => `namespace Ashfox.Runtime { ${body} }`;
  const missingWorld = 'return {} as AshfoxWorldHandle;';
  const decoyWorld =
    'function unusedWorld(): AshfoxWorldHandle { const handle: AshfoxWorldHandle = { setTimeStage(stage) {} }; return handle; }';
  const decoyActor =
    'function unusedActor(): AshfoxActor { const actor: AshfoxActor = { equip(socket) {} }; return actor; }';

  const badSamples = {
    three: [
      '',
      "setTimeStage('noon'); world.setTimeStage('noon');",
      'export class AshfoxWorldHandle { private setTimeStage(s: string) {} protected setWeather() {} #setTimeStage() {} }\n' +
        'export function createAshfoxRuntime() { return { async loadWorld(): Promise<AshfoxWorldHandle> { return new AshfoxWorldHandle(); } }; }',
      'function setTimeStage(s: string) {}',
      'export interface AshfoxWorldHandle { setTimeStage(s: string): void; }',
      '// setTimeStage(s) {}\nconst s = "setTimeStage(s) {}";',
      'const helper = { setTimeStage(stage: string) {} };',
      threeSdk({
        worldBody: missingWorld,
        extra: 'const unrelated = { setTimeStage(stage: string) {} };',
      }),
      threeSdk({
        worldBody: missingWorld,
        extra:
          'function unused() { const decoy: AshfoxWorldHandle = { setTimeStage(stage) {} }; void decoy; }',
      }),
      threeSdk({ worldExport: '' }),
      threeSdk({
        worldBody: 'return { inner: { setTimeStage(stage) {} } } as unknown as AshfoxWorldHandle;',
      }),
      threeSdk({
        worldBody: missingWorld,
        actorBody: 'return { equip(socket) {}, setTimeStage(stage) {} } as AshfoxActor;',
      }),
      threeSdk({ runtimeExport: '' }),
      threeSdk().replace('loadWorld(): Promise<AshfoxWorldHandle>; ', ''),
      threeSdk({
        worldBody:
          'let handle: AshfoxWorldHandle; handle = {} as AshfoxWorldHandle; return handle;',
        extra: decoyWorld,
      }),
      threeSdk({
        worldBody:
          'let handle: AshfoxWorldHandle = { setTimeStage(stage) {} }; handle = {} as AshfoxWorldHandle; return handle;',
      }),
      threeSdk({
        worldBody:
          'let handle: AshfoxWorldHandle; { const handle: AshfoxWorldHandle = { setTimeStage(stage) {} }; void handle; } handle = {} as AshfoxWorldHandle; return handle;',
      }),
      'export class AshfoxWorldHandle { static setTimeStage(stage: string) {} }\n' +
        'export function createAshfoxRuntime() { return { async loadWorld(): Promise<AshfoxWorldHandle> { return new AshfoxWorldHandle(); } }; }',
    ],
    godot: [
      '',
      'set_time_stage("noon")\nworld.set_time_stage("noon")',
      'class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\tfunc _set_time_stage(stage: String) -> void:\n\t\tpass',
      'class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\t# func set_time_stage(stage: String) -> void:\n\tvar s := "func set_time_stage(stage: String):"',
      'class_name AshfoxRuntime\nclass HelperHandle:\n\tfunc set_time_stage(stage: String) -> Dictionary:\n\t\treturn {}\nclass AshfoxWorldHandle:\n\tpass',
      'class_name AshfoxRuntime\nfunc set_time_stage(stage: String) -> Dictionary:\n\treturn {}\nclass AshfoxWorldHandle:\n\tpass',
      'extends Node\nclass AshfoxWorldHandle:\n\tfunc set_time_stage(stage: String) -> Dictionary:\n\t\treturn {}',
      'class_name OtherHelper\nclass AshfoxWorldHandle:\n\tfunc set_time_stage(stage: String) -> void:\n\t\tpass',
      'class_name AshfoxRuntime\nclass OtherHelper:\n\tclass AshfoxWorldHandle:\n\t\tfunc set_time_stage(stage: String) -> void:\n\t\t\tpass\nclass AshfoxWorldHandle:\n\tpass',
      'class_name AshfoxWorldHandle\nfunc set_time_stage(stage: String) -> void:\n\tpass',
      'class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\tstatic func set_time_stage(stage: String) -> void:\n\t\tpass',
    ],
    unity: [
      '',
      'SetTimeStage("noon"); world.SetTimeStage("noon");',
      unityRuntime(
        'public sealed class AshfoxWorldHandle { private void SetTimeStage(string stage) {} internal void SetTimeStage(string stage) {} void SetTimeStage(string stage) {} }',
      ),
      unityRuntime(
        'public sealed class AshfoxWorldHandle {\n  // public void SetTimeStage(string stage) {}\n  string s = "public void SetTimeStage(string stage) {}";\n}',
      ),
      unityRuntime(
        'internal sealed class InternalHelper { public void SetTimeStage(string stage) {} } public sealed class AshfoxWorldHandle {}',
      ),
      unityRuntime(
        'internal sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }',
      ),
      unityRuntime('sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }'),
      unityRuntime(
        'public sealed class OtherHelper { public void SetTimeStage(string stage) {} } public sealed class AshfoxWorldHandle {}',
      ),
      unityRuntime(
        'internal class Outer { public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} } }',
      ),
      unityRuntime(
        'public sealed class AshfoxWorldHandle { public sealed class NestedHelper { public void SetTimeStage(string stage) {} } }',
      ),
      unityRuntime(
        'public sealed class OtherHelper { public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} } } public sealed class AshfoxWorldHandle {}',
      ),
      'namespace Other.Runtime { public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} } }',
      'public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }',
      unityRuntime(
        'public sealed class AshfoxWorldHandle { public static void SetTimeStage(string stage) {} }',
      ),
      unityRuntime(
        'public sealed class AshfoxWorldHandle { public static int SetTimeStage(string stage) => 0; }',
      ),
    ],
  };
  const fileNames = {
    three: 'ashfox-three.ts',
    godot: 'ashfox_runtime.gd',
    unity: 'AshfoxRuntime.cs',
  };
  const checkedEntries = {
    three: { owner: 'AshfoxWorldHandle', method: 'setTimeStage' },
    godot: { owner: 'AshfoxWorldHandle', method: 'set_time_stage' },
    unity: { owner: 'AshfoxWorldHandle', method: 'SetTimeStage' },
  };

  for (const engine of ['three', 'godot', 'unity']) {
    const { owner, method } = checkedEntries[engine];
    for (const sample of badSamples[engine]) {
      const res = runInterfaceFixture(
        { [engine]: [{ fileName: fileNames[engine], content: sample }] },
        { requiredInterface: { [engine]: [{ owner, method }] } },
      );
      assert.ok(
        res.errors.includes(ifaceError(engine, owner, method)),
        `${engine} must reject: ${sample}`,
      );
    }
  }

  // Both actual public API handles must be checked even when unrelated typed
  // factories return perfect handles. The actor's route uses spawn's local
  // factory and an assignment just like the world loader's route.
  const detachedFactories = runInterfaceFixture(
    {
      three: [
        {
          fileName: fileNames.three,
          content: threeSdk({
            worldBody:
              'let handle: AshfoxWorldHandle; handle = {} as AshfoxWorldHandle; return handle;',
            actorBody: 'let actor: AshfoxActor; actor = {} as AshfoxActor; return actor;',
            extra: decoyWorld + '\n' + decoyActor,
          }),
        },
        { fileName: 'other.ts', content: threeSdk() },
      ],
    },
    {
      requiredInterface: {
        three: [checkedEntries.three, { owner: 'AshfoxActor', method: 'equip' }],
      },
    },
  );
  assert.deepEqual(detachedFactories.errors, [
    ifaceError('three', 'AshfoxWorldHandle', 'setTimeStage'),
    ifaceError('three', 'AshfoxActor', 'equip'),
  ]);

  const unrelatedActors = runInterfaceFixture(
    {
      godot: [
        {
          fileName: 'ashfox_actor.gd',
          content:
            'class_name OtherHelper\nclass AshfoxActor:\n\tfunc equip(socket: String) -> void:\n\t\tpass',
        },
      ],
      unity: [
        {
          fileName: 'AshfoxAssetActor.cs',
          content: unityRuntime(
            'public class OtherHelper { public class AshfoxAssetActor { public void Equip(string socket) {} } } public class AshfoxAssetActor {}',
          ),
        },
      ],
    },
    {
      requiredInterface: {
        godot: [{ owner: 'AshfoxActor', method: 'equip' }],
        unity: [{ owner: 'AshfoxAssetActor', method: 'Equip' }],
      },
    },
  );
  assert.deepEqual(unrelatedActors.errors, [
    ifaceError('godot', 'AshfoxActor', 'equip'),
    ifaceError('unity', 'AshfoxAssetActor', 'Equip'),
  ]);

  // Negative: valid public declarations sitting in uncomposed packages/library/sdk files do not satisfy emitted check.
  const uncomposedRes = runInterfaceFixture(
    {
      three: [{ fileName: 'ashfox-three.ts', content: '' }],
      godot: [{ fileName: 'ashfox_runtime.gd', content: '' }],
      unity: [{ fileName: 'AshfoxRuntime.cs', content: '' }],
    },
    {
      uncomposed: {
        'packages/library/sdk/three/core/unused.ts': threeSdk(),
        'packages/library/sdk/godot/core/unused.gd':
          'class_name AshfoxRuntime\nclass AshfoxWorldHandle:\n\tfunc set_time_stage(stage: String) -> void:\n\t\tpass\n',
        'packages/library/sdk/unity/core/Unused.cs':
          'public sealed class AshfoxWorldHandle { public void SetTimeStage(string stage) {} }\n',
      },
      requiredInterface: {
        three: [{ owner: 'AshfoxWorldHandle', method: 'setTimeStage' }],
        godot: [{ owner: 'AshfoxWorldHandle', method: 'set_time_stage' }],
        unity: [{ owner: 'AshfoxWorldHandle', method: 'SetTimeStage' }],
      },
    },
  );
  assert.deepEqual(uncomposedRes.errors, [
    ifaceError('three', 'AshfoxWorldHandle', 'setTimeStage'),
    ifaceError('godot', 'AshfoxWorldHandle', 'set_time_stage'),
    ifaceError('unity', 'AshfoxWorldHandle', 'SetTimeStage'),
  ]);

  // Positive + staged adoption: emitted public methods on the intended world & actor
  // owners pass, staged wetness counts as pending, and adopting a staged method fails
  // as stale until removed from adoption.json.
  const emittedOk = {
    three: [
      {
        fileName: 'ashfox-three.ts',
        content: threeSdk({
          extra: 'function unusedWorld(): AshfoxWorldHandle { return {} as AshfoxWorldHandle; }',
        }),
      },
    ],
    godot: [
      {
        fileName: 'ashfox_runtime.gd',
        content:
          'class_name AshfoxRuntime\n' +
          'class AshfoxWorldHandle:\n' +
          '\tfunc set_time_stage(stage: String) -> Dictionary:\n' +
          '\t\treturn {}\n',
      },
      {
        fileName: 'ashfox_actor.gd',
        content:
          'class_name AshfoxActor\n' +
          'extends Node3D\n' +
          'func equip(socket: String) -> AshfoxActor:\n' +
          '\treturn null\n',
      },
    ],
    unity: [
      {
        fileName: 'AshfoxRuntime.cs',
        content:
          'namespace Ashfox.Runtime {\n' +
          '  public sealed class AshfoxWorldHandle {\n' +
          '    public AshfoxWorldTimeStage SetTimeStage(string stage) { return null; }\n' +
          '  }\n' +
          '}\n',
      },
      {
        fileName: 'AshfoxAssetActor.cs',
        content:
          'namespace Ashfox.Runtime {\n' +
          '  public sealed class AshfoxAssetActor {\n' +
          '    public AshfoxAssetActor Equip(string socket) => null;\n' +
          '  }\n' +
          '}\n',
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
          content: threeSdk({
            wetness: true,
            worldBody:
              'const handle: AshfoxWorldHandle = { setTimeStage(stage) {}, setWetness(v) {} }; return handle;',
          }),
        },
      ],
    },
    { adoption: stagedAdoption },
  );
  assert.deepEqual(staleRes.errors, [
    "packages/library/sdk/spec/adoption.json: three.interface 'setWetness' is adopted; remove it from pending",
  ]);
}

// The real Three generator must consume each projection. Removing only the
// executable uses leaves spec declarations and decoy strings in the host.
{
  const { loadSpecContract, requireViaTsRegister, REPO_ROOT } = require('./sdkParitySpec');
  const { generateRuntimeSdk } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/sdk/index.ts'),
  );
  const runtime = generateRuntimeSdk('three').find(
    (file) => file.fileName === 'ashfox-three.ts',
  ).content;
  const specs = loadSpecContract();
  const keys = {
    look: ['ambientVoicesMax'],
    ambience: specs.ambience.symbols.filter((key) => key !== 'crossfadeSeconds'),
    surfaceTuning: [
      'bevelHighlightGain',
      'mossFalloff',
      'grimeFalloff',
      'dampFalloff',
      'dustFalloff',
    ],
  };
  assert.equal(keys.ambience.length, 11);
  const contract = Object.fromEntries(
    Object.entries(keys).map(([group, symbols]) => [
      group,
      { ...specs[group], symbols, unityProjection: undefined, godotProjection: undefined },
    ]),
  );
  const check = (content, three = {}) => {
    const root = makeFixture();
    const sdk = 'packages/library/sdk/';
    for (const file of [
      'spec/ambience.ts',
      'spec/look.ts',
      'spec/surface.ts',
      'three/core/worldAmbienceMix.ts',
      'shader-core/surface.core.glsl',
    ])
      writeFile(root, sdk + file, fs.readFileSync(path.join(REPO_ROOT, sdk, file), 'utf8'));
    writeFile(
      root,
      sdk + 'shader-core/emit.ts',
      'module.exports = require(' +
        JSON.stringify(path.join(REPO_ROOT, sdk, 'shader-core/emit.ts')) +
        ');',
    );
    writeFile(
      root,
      sdk + 'spec/adoption.json',
      JSON.stringify({ pending: { three, godot: keys, unity: keys } }),
    );
    writeFile(
      root,
      'packages/engine-core/src/sdk/index.ts',
      `export const generateRuntimeSdk = target => target === 'three' ? [{fileName:'ashfox-three.ts',content:${JSON.stringify(content)}}] : [];`,
    );
    return runSdkParity({ root, contract }).errors;
  };
  assert.deepEqual(check(runtime), []);
  const drift = check(
    runtime.replace(/max\(band.z, band.w\)\) \* [\d.]+/, 'max(band.z, band.w)) * 99.0'),
  );
  assert.equal(drift.length, keys.surfaceTuning.length);
  assert.ok(drift.every((error) => error.includes('three: spec surfaceTuning key')));
  const stale = check(runtime, keys);
  assert.equal(stale.length, 17);
  assert.ok(stale.every((error) => error.includes('is adopted; remove it from pending')));
  const unused =
    runtime
      .replaceAll(/LOOK_QUALITY_TIERS\[\w+\]\.ambientVoicesMax/g, '32')
      .replaceAll(
        /\b(ambienceDistanceGain|ambienceVoicePriority|outdoorBedOcclusion|crossEnclosureOcclusion)\(/g,
        'unused(',
      )
      .replace('parseGlslSections(worldAerialGlsl)', 'parseGlslSections(otherShader)') +
    '\nconst decoy = "LOOK_QUALITY_TIERS[tier].ambientVoicesMax ambienceVoicePriority() parseGlslSections(worldAerialGlsl)";';
  const errors = check(unused);
  assert.equal(errors.length, 17);
  for (const [group, symbols] of Object.entries(keys))
    for (const key of symbols)
      assert.ok(
        errors.some((error) => error.includes(`three: spec ${group} key '${key}' is not bound`)),
        key,
      );
}

process.stdout.write('sdkParityEmitted tests passed\n');
