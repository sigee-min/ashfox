'use strict';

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

// 1. Generator entrypoint fails closed when absent, missing export, or throwing.
const entrypointError =
  'packages/engine-core/src/sdk/index.ts: SDK generator source is missing generateRuntimeSdk';
assert.deepEqual(runSdkParity({ root: makeFixture(), contract: {} }).errors, [entrypointError]);
const absentExport = makeFixture();
writeFile(absentExport, 'packages/engine-core/src/sdk/index.ts', 'export const other = 1;\n');
assert.deepEqual(runSdkParity({ root: absentExport, contract: {} }).errors, [entrypointError]);
const throwing = makeFixture();
writeFile(
  throwing,
  'packages/engine-core/src/sdk/index.ts',
  "export const generateRuntimeSdk = (t: string) => { if (t === 'godot') throw new Error('boom'); return []; };\n",
);
assert.deepEqual(runSdkParity({ root: throwing, contract: {} }).errors, [
  'godot: SDK generator failed: boom',
]);

// 2. Cross-engine required public actor interface gate.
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

const threeSdk = (
  actorBody = 'let actor: AshfoxActor; actor = { async equip(socket) {}, async setDamageState(s) {} }; return actor;',
) =>
  'export interface AshfoxActor { equip(socket: string): void; setDamageState(s: string): void; }\n' +
  'export interface AshfoxRuntime { spawn(): Promise<AshfoxActor>; }\n' +
  `function createActor(): AshfoxActor { ${actorBody} }\n` +
  'export function createAshfoxRuntime(): AshfoxRuntime { return { spawn: async () => createActor() }; }\n';

const unityRuntime = (body) => `namespace Ashfox.Runtime { ${body} }`;

const badSamples = {
  three: [
    '',
    'export class AshfoxActor { private equip(s: string) {} static equip2() {} }\n' +
      'export function createAshfoxRuntime() { return { async spawn(): Promise<AshfoxActor> { return new AshfoxActor(); } }; }',
    '// equip(s) {}\nconst s = "equip(s) {}";',
    threeSdk('return {} as AshfoxActor;') + 'const unrelated = { equip(s: string) {} };',
  ],
  godot: [
    '',
    'class_name AshfoxActor\nfunc _equip(socket: String) -> void:\n\tpass',
    'class_name AshfoxActor\n# func equip(socket: String) -> void:\nvar s := "func equip(socket: String):"',
    'class_name AshfoxActor\nstatic func equip(socket: String) -> void:\n\tpass',
  ],
  unity: [
    '',
    unityRuntime('public sealed class AshfoxAssetActor { private void Equip(string s) {} }'),
    unityRuntime('public sealed class AshfoxAssetActor { // public void Equip(string s) {}\n }'),
    'namespace Other.Runtime { public sealed class AshfoxAssetActor { public void Equip(string s) {} } }',
    unityRuntime('public sealed class AshfoxAssetActor { public static void Equip(string s) {} }'),
  ],
};

const fileNames = {
  three: 'ashfox-three.ts',
  godot: 'ashfox_actor.gd',
  unity: 'AshfoxAssetActor.cs',
};
const checked = {
  three: { owner: 'AshfoxActor', method: 'equip' },
  godot: { owner: 'AshfoxActor', method: 'equip' },
  unity: { owner: 'AshfoxAssetActor', method: 'Equip' },
};

for (const engine of ['three', 'godot', 'unity']) {
  const { owner, method } = checked[engine];
  for (const sample of badSamples[engine]) {
    const res = runInterfaceFixture(
      { [engine]: [{ fileName: fileNames[engine], content: sample }] },
      { requiredInterface: { [engine]: [{ owner, method }] } },
    );
    assert.ok(res.errors.includes(ifaceError(engine, owner, method)), `${engine}: ${sample}`);
  }
}

// Uncomposed source files do not satisfy emitted check.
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
      three: [checked.three],
      godot: [checked.godot],
      unity: [checked.unity],
    },
  },
);
assert.deepEqual(uncomposedRes.errors, [
  ifaceError('three', 'AshfoxActor', 'equip'),
  ifaceError('godot', 'AshfoxActor', 'equip'),
  ifaceError('unity', 'AshfoxAssetActor', 'Equip'),
]);

// Positive: emitted public actor methods pass.
assert.deepEqual(
  runInterfaceFixture({
    three: [{ fileName: 'ashfox-three.ts', content: threeSdk() }],
    godot: [
      {
        fileName: 'ashfox_actor.gd',
        content:
          'class_name AshfoxActor\nextends Node3D\nfunc equip(s: String) -> AshfoxActor:\n\treturn null\nfunc set_damage_state(s: String) -> void:\n\tpass\n',
      },
    ],
    unity: [
      {
        fileName: 'AshfoxAssetActor.cs',
        content: unityRuntime(
          'public sealed class AshfoxAssetActor { public AshfoxAssetActor Equip(string s) => null; public void SetDamageState(string s) {} }',
        ),
      },
    ],
  }).errors,
  [],
);

process.stdout.write('sdkParityEmitted tests passed\n');
