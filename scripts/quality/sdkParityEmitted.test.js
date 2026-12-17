'use strict';

/**
 * Emitted SDK generator and public actor interface checks:
 * - Missing or throwing `generateRuntimeSdk` fails closed.
 * - Retained public actor methods (`equip`, `setDamageState` / `Equip`,
 *   `SetDamageState`) are verified on each emitted host owner while optional
 *   effect methods are not required.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { REQUIRED_INTERFACE_METHODS, runSdkParity } = require('./sdkParity');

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

// 1. Generator entrypoint fails closed when absent, missing its export, or throwing.
{
  const entrypointError =
    'packages/engine-core/src/sdk/index.ts: SDK generator source is missing generateRuntimeSdk';

  const absentFile = makeFixture();
  assert.deepEqual(runSdkParity({ root: absentFile, contract: {} }).errors, [entrypointError]);

  const absentExport = makeFixture();
  writeFile(absentExport, 'packages/engine-core/src/sdk/index.ts', 'export const other = 1;\n');
  assert.deepEqual(runSdkParity({ root: absentExport, contract: {} }).errors, [entrypointError]);

  const throwing = makeFixture();
  writeFile(
    throwing,
    'packages/engine-core/src/sdk/index.ts',
    "export const generateRuntimeSdk = (target: string) => { if (target === 'godot') throw new Error('boom'); return []; };\n",
  );
  assert.deepEqual(runSdkParity({ root: throwing, contract: {} }).errors, [
    'godot: SDK generator failed: boom',
  ]);
}

// 2. Cross-engine required public actor interface gate: verified against emitted
//    runtime/actor outputs, scoped to each method's actual public owner, without
//    requiring optional world-effect methods.
{
  for (const [engine, owner, methods] of [
    ['three', 'AshfoxActor', ['equip', 'setDamageState']],
    ['godot', 'AshfoxActor', ['equip', 'set_damage_state']],
    ['unity', 'AshfoxAssetActor', ['Equip', 'SetDamageState']],
  ]) {
    assert.deepEqual(
      REQUIRED_INTERFACE_METHODS[engine],
      methods.map((method) => ({ owner, method })),
    );
  }

  const ifaceError = (engine, owner, method) =>
    `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`;

  const runInterfaceFixture = (emittedByEngine, options = {}) => {
    const root = makeFixture();
    if (options.uncomposed) {
      for (const [rel, text] of Object.entries(options.uncomposed)) writeFile(root, rel, text);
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
      requiredInterface: options.requiredInterface ?? REQUIRED_INTERFACE_METHODS,
    });
  };

  const threeSdk = ({
    actorBody = 'let actor: AshfoxActor; actor = { async equip(socket) {}, async setDamageState(s) {} }; return actor;',
    actorExport = 'export ',
    runtimeExport = 'export ',
    extra = '',
  } = {}) =>
    `${actorExport}interface AshfoxActor { equip(socket: string): void; setDamageState(s: string): void; }\n` +
    'export interface AshfoxRuntime { spawn(): Promise<AshfoxActor>; }\n' +
    `function createActor(): AshfoxActor { ${actorBody} }\n` +
    `${runtimeExport}function createAshfoxRuntime(): AshfoxRuntime { const spawnActor = async () => createActor(); const spawn = () => spawnActor(); return { spawn }; }\n` +
    extra;

  const unityRuntime = (body) => `namespace Ashfox.Runtime { ${body} }`;
  const missingActor = 'return {} as AshfoxActor;';
  const decoyActor =
    'function unusedActor(): AshfoxActor { const actor: AshfoxActor = { equip(socket) {}, setDamageState(s) {} }; return actor; }';

  const badSamples = {
    three: [
      '',
      "equip('hand'); actor.equip('hand');",
      'export class AshfoxActor { private equip(s: string) {} protected setDamageState() {} #equip() {} }\n' +
        'export function createAshfoxRuntime() { return { async spawn(): Promise<AshfoxActor> { return new AshfoxActor(); } }; }',
      'function equip(s: string) {}',
      'export interface AshfoxActor { equip(s: string): void; }',
      '// equip(s) {}\nconst s = "equip(s) {}";',
      threeSdk({ actorBody: missingActor, extra: 'const unrelated = { equip(s: string) {} };' }),
      threeSdk({ actorBody: missingActor, extra: decoyActor }),
      threeSdk({ actorExport: '' }),
      threeSdk({ actorBody: 'return { inner: { equip(s) {} } } as unknown as AshfoxActor;' }),
      threeSdk({ runtimeExport: '' }),
      threeSdk().replace('spawn(): Promise<AshfoxActor>; ', ''),
      threeSdk({
        actorBody:
          'let actor: AshfoxActor = { equip(s) {}, setDamageState(s) {} }; actor = {} as AshfoxActor; return actor;',
      }),
      'export class AshfoxActor { static equip(s: string) {} }\n' +
        'export function createAshfoxRuntime() { return { async spawn(): Promise<AshfoxActor> { return new AshfoxActor(); } }; }',
    ],
    godot: [
      '',
      'equip("hand")\nactor.equip("hand")',
      'class_name AshfoxActor\nfunc _equip(socket: String) -> void:\n\tpass',
      'class_name AshfoxActor\n# func equip(socket: String) -> void:\nvar s := "func equip(socket: String):"',
      'class_name OtherHelper\nclass AshfoxActor:\n\tfunc equip(socket: String) -> void:\n\t\tpass',
      'extends Node3D\nfunc equip(socket: String) -> void:\n\tpass',
      'class_name AshfoxActor\nstatic func equip(socket: String) -> void:\n\tpass',
    ],
    unity: [
      '',
      'Equip("hand"); actor.Equip("hand");',
      unityRuntime(
        'public sealed class AshfoxAssetActor { private void Equip(string s) {} internal void Equip(string s) {} void Equip(string s) {} }',
      ),
      unityRuntime(
        'public sealed class AshfoxAssetActor {\n  // public void Equip(string s) {}\n  string s = "public void Equip(string s) {}";\n}',
      ),
      unityRuntime('internal sealed class AshfoxAssetActor { public void Equip(string s) {} }'),
      unityRuntime(
        'public sealed class OtherHelper { public sealed class AshfoxAssetActor { public void Equip(string s) {} } } public sealed class AshfoxAssetActor {}',
      ),
      'namespace Other.Runtime { public sealed class AshfoxAssetActor { public void Equip(string s) {} } }',
      unityRuntime(
        'public sealed class AshfoxAssetActor { public static void Equip(string s) {} }',
      ),
    ],
  };

  const fileNames = {
    three: 'ashfox-three.ts',
    godot: 'ashfox_actor.gd',
    unity: 'AshfoxAssetActor.cs',
  };
  const checkedEntries = {
    three: { owner: 'AshfoxActor', method: 'equip' },
    godot: { owner: 'AshfoxActor', method: 'equip' },
    unity: { owner: 'AshfoxAssetActor', method: 'Equip' },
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

  // Negative: valid public declarations sitting in uncomposed packages/library/sdk files do not satisfy emitted check.
  const uncomposedRes = runInterfaceFixture(
    {
      three: [{ fileName: 'ashfox-three.ts', content: '' }],
      godot: [{ fileName: 'ashfox_actor.gd', content: '' }],
      unity: [{ fileName: 'AshfoxAssetActor.cs', content: '' }],
    },
    {
      uncomposed: {
        'packages/library/sdk/three/core/unused.ts': threeSdk(),
        'packages/library/sdk/godot/core/unused.gd':
          'class_name AshfoxActor\nfunc equip(socket: String) -> void:\n\tpass\n',
        'packages/library/sdk/unity/core/Unused.cs':
          'namespace Ashfox.Runtime { public sealed class AshfoxAssetActor { public void Equip(string s) {} } }\n',
      },
      requiredInterface: {
        three: [{ owner: 'AshfoxActor', method: 'equip' }],
        godot: [{ owner: 'AshfoxActor', method: 'equip' }],
        unity: [{ owner: 'AshfoxAssetActor', method: 'Equip' }],
      },
    },
  );
  assert.deepEqual(uncomposedRes.errors, [
    ifaceError('three', 'AshfoxActor', 'equip'),
    ifaceError('godot', 'AshfoxActor', 'equip'),
    ifaceError('unity', 'AshfoxAssetActor', 'Equip'),
  ]);

  // Positive: emitted public actor methods pass without any world-effect methods.
  const emittedOk = {
    three: [{ fileName: 'ashfox-three.ts', content: threeSdk() }],
    godot: [
      {
        fileName: 'ashfox_actor.gd',
        content:
          'class_name AshfoxActor\n' +
          'extends Node3D\n' +
          'func equip(socket: String) -> AshfoxActor:\n\treturn null\n' +
          'func set_damage_state(state: String) -> void:\n\tpass\n',
      },
    ],
    unity: [
      {
        fileName: 'AshfoxAssetActor.cs',
        content:
          'namespace Ashfox.Runtime {\n' +
          '  public sealed class AshfoxAssetActor {\n' +
          '    public AshfoxAssetActor Equip(string socket) => null;\n' +
          '    public void SetDamageState(string state) {}\n' +
          '  }\n' +
          '}\n',
      },
    ],
  };
  assert.deepEqual(runInterfaceFixture(emittedOk).errors, []);
}

process.stdout.write('sdkParityEmitted tests passed\n');
