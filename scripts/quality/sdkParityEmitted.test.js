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
const { runSdkParity } = require('./sdkParity');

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

process.stdout.write('sdkParityEmitted tests passed\n');
