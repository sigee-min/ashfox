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
  'packages/engine-core/src/sdk/public.ts: SDK generator source is missing generateRuntimeSdk',
]);
const throwing = makeFixture();
writeFile(
  throwing,
  'packages/engine-core/src/sdk/public.ts',
  "export const generateRuntimeSdk = (t: string) => { if (t === 'bevy') throw new Error('boom'); return []; };\n",
);
assert.deepEqual(runSdkParity({ root: throwing, contract: {} }).errors, [
  'bevy: SDK generator failed: boom',
]);

// 2. Cross-engine required public interface gate.
const ifaceError = (engine, owner, method) =>
  `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`;
const runInterfaceFixture = (emittedByEngine, requiredInterface = REQUIRED_INTERFACE_METHODS) => {
  const root = makeFixture();
  writeFile(
    root,
    'packages/engine-core/src/sdk/public.ts',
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

for (const [engine, fileName, owner, method, samples] of [
  ['three', 'ashfox-three.ts', 'AshfoxActor', 'equip', ['', '// equip(s) {}']],
  ['bevy', 'bevy/src/lib.rs', 'ashfox_bevy', 'AshfoxPlugins', ['', '// pub struct AshfoxPlugins;']],
  ['bevy', 'bevy/src/hooks.rs', 'hooks', 'ASHFOX_ASSET_IDS', ['', '// pub const ASHFOX_ASSET_IDS']],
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
    bevy: [
      { fileName: 'bevy/src/lib.rs', content: 'pub struct AshfoxPlugins;\npub mod hooks;\n' },
      {
        fileName: 'bevy/src/hooks.rs',
        content:
          'pub const ASHFOX_ASSET_IDS: &[&str] = &[];\npub const ASHFOX_HOOK_SCHEMA_IDS: &[&str] = &[];\n',
      },
    ],
  }).errors,
  [],
);

process.stdout.write('sdkParityEmitted tests passed\n');
