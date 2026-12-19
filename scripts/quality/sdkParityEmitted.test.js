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

// 1. Generator entrypoint fails closed when absent or throwing.
assert.deepEqual(runSdkParity({ root: makeFixture(), contract: {} }).errors, [
  'packages/engine-core/src/sdk/index.ts: SDK generator source is missing generateRuntimeSdk',
]);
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
const ifaceError = (engine, owner, method) =>
  `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`;
const runInterfaceFixture = (emittedByEngine, requiredInterface = REQUIRED_INTERFACE_METHODS) => {
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/index.ts',
    `const EMITTED = ${JSON.stringify(emittedByEngine)};\n` +
      'export const generateRuntimeSdk = (target: string) => EMITTED[target as keyof typeof EMITTED] ?? [];\n',
  );
  return runSdkParity({ root, contract: {}, requiredInterface });
};
const threeSdk =
  'export interface AshfoxActor { equip(socket: string): void; setDamageState(s: string): void; }\n' +
  'export interface AshfoxRuntime { spawn(): Promise<AshfoxActor>; }\n' +
  'function createActor(): AshfoxActor { return { async equip() {}, async setDamageState() {} }; }\n' +
  'export function createAshfoxRuntime(): AshfoxRuntime { return { spawn: async () => createActor() }; }\n';
const unityRuntime = (body) => `namespace Ashfox.Runtime { ${body} }`;

for (const [engine, fileName, owner, method, samples] of [
  ['three', 'ashfox-three.ts', 'AshfoxActor', 'equip', ['', '// equip(s) {}']],
  [
    'godot',
    'ashfox_actor.gd',
    'AshfoxActor',
    'equip',
    ['', 'class_name AshfoxActor\nstatic func equip(s: String) -> void:\n\tpass'],
  ],
  [
    'unity',
    'AshfoxAssetActor.cs',
    'AshfoxAssetActor',
    'Equip',
    ['', unityRuntime('public sealed class AshfoxAssetActor { private void Equip(string s) {} }')],
  ],
]) {
  for (const sample of samples) {
    const res = runInterfaceFixture(
      { [engine]: [{ fileName, content: sample }] },
      { [engine]: [{ owner, method }] },
    );
    assert.ok(res.errors.includes(ifaceError(engine, owner, method)), `${engine}: ${sample}`);
  }
}

assert.deepEqual(
  runInterfaceFixture({
    three: [{ fileName: 'ashfox-three.ts', content: threeSdk }],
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
