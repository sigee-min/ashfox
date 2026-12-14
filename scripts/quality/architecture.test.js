const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  ashfoxLineLengthViolations,
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  disableDirectiveViolations,
  topLevelLetViolations,
} = require('./architecture');
const {
  ownerContractViolations,
  testLayoutViolations,
} = require('./layout');

const repoRoot = path.resolve(__dirname, '..', '..');
const engineIndex = path.join(repoRoot, 'packages/engine-core/src/index.ts');
const assetBuildIndex = path.join(repoRoot, 'packages/asset-build/src/index.ts');
const aliasCycle = dependencyGraph(
  [engineIndex, assetBuildIndex],
  new Map([
    [engineIndex, "import '@ashfox/asset-build';"],
    [assetBuildIndex, "import '@ashfox/engine-core';"],
  ]),
);
assert.equal(
  dependencyCycles(aliasCycle).length,
  1,
  'workspace alias imports must participate in cycle detection',
);

assert.deepEqual(
  ownerContractViolations(
    [
      'packages/example/src/owner/contract.ts',
      'packages/example/src/owner/exampleContract.ts',
      'packages/example/src/exampleContract/reader.ts',
      'packages/example/src/owner/exampleContracts.ts',
      'packages/example/src/owner/example-contract.ts',
      'packages/example/src/example-contracts/reader.ts',
    ],
    'contract',
  ),
  [
    {
      file: 'packages/example/src/owner/exampleContract.ts',
      reason: 'contract files must be named contract',
    },
    {
      file: 'packages/example/src/exampleContract/reader.ts',
      reason: 'contract owner directory repeats its role: exampleContract',
    },
    {
      file: 'packages/example/src/owner/exampleContracts.ts',
      reason: 'contract files must be named contract',
    },
    {
      file: 'packages/example/src/owner/example-contract.ts',
      reason: 'contract files must be named contract',
    },
    {
      file: 'packages/example/src/example-contracts/reader.ts',
      reason: 'contract owner directory repeats its role: example-contracts',
    },
  ],
  'contract responsibility belongs to an owner contract.ts file',
);

const testLayoutPolicy = {
  testFileSuffix: '.test',
  testFileExtension: '.ts',
};

assert.deepEqual(
  testLayoutViolations(
    [
      'packages/example/tests/root.test.ts',
      'packages/example/tests/texture/textureRaster.test.ts',
      'packages/example/tests/texture/overlyDescriptiveRasterName.test.ts',
      'packages/example/tests/texture/role-mask.test.ts',
      'packages/example/tests/texture/runtime.test.js',
      'packages/example/tests/unowned/reader.test.ts',
      'packages/example/tests/support/supportReader.ts',
      'packages/example/tests/support/overlyDescriptiveHelperName.ts',
      'packages/example/tests/texture/verydescriptiverastervalidation.test.ts',
    ],
    testLayoutPolicy,
  ),
  [
    {
      file: 'packages/example/tests/root.test.ts',
      reason: 'test must live under an owner directory',
    },
    {
      file: 'packages/example/tests/texture/textureRaster.test.ts',
      reason: 'test stem repeats owner prefix: texture',
    },
    {
      file: 'packages/example/tests/texture/runtime.test.js',
      reason: 'test files must use .test.ts',
    },
    {
      file: 'packages/example/tests/support/supportReader.ts',
      reason: 'test stem repeats owner prefix: support',
    },
  ],
  'tests and their support code use owner-scoped filenames',
);

const projectSource = path.join(
  repoRoot,
  'packages/engine-core/src/project/program/asset/parse.ts',
);
const compilerTarget = path.join(
  repoRoot,
  'packages/engine-core/src/compiler/program/asset/instantiate.ts',
);
const aliasInversion = dependencyGraph(
  [projectSource, compilerTarget],
  new Map([
    [projectSource, "import '@ashfox/engine-core/compiler/program/asset/instantiate';"],
    [compilerTarget, ''],
  ]),
);
assert.equal(
  dependencyDirectionViolations(aliasInversion).length,
  1,
  'workspace alias imports must participate in layer checks',
);

const constraintSource = path.join(
  repoRoot,
  'packages/engine-core/src/project/program/asset/parse.ts',
);
const tokenReaderTarget = path.join(
  repoRoot,
  'packages/engine-core/src/compiler/program/asset/instantiate.ts',
);
const constraintReaderInversion = dependencyGraph(
  [constraintSource, tokenReaderTarget],
  new Map([
    [constraintSource, "import '../../../compiler/program/asset/instantiate';"],
    [tokenReaderTarget, ''],
  ]),
);
assert.deepEqual(
  dependencyDirectionViolations(constraintReaderInversion),
  [
    {
      source: 'packages/engine-core/src/project/program/asset/parse.ts',
      target: 'packages/engine-core/src/compiler/program/asset/instantiate.ts',
    },
  ],
  'the project parser cannot depend on compiler planning',
);

const compilerLetFile = path.join(repoRoot, 'packages/engine-core/src/compiler/fixture.ts');
const exportLetFile = path.join(repoRoot, 'packages/engine-core/src/export/fixture.ts');
const okProjectLetFile = path.join(repoRoot, 'packages/engine-core/src/project/fixture.ts');
assert.deepEqual(
  topLevelLetViolations(
    [compilerLetFile, exportLetFile, okProjectLetFile],
    new Map([
      [
        compilerLetFile,
        'let cache = null;\nexport const fn = () => { let inner = 1; return inner; };\n',
      ],
      [exportLetFile, 'export const a = () => { let x = 2; return x; };\n'],
      [okProjectLetFile, 'let okInProject = 1;\n'],
    ]),
    repoRoot,
  ),
  [{ file: 'packages/engine-core/src/compiler/fixture.ts', line: 1, name: 'cache' }],
  'top-level let gate rejects compiler/export module globals while allowing local let',
);

const fitnessFixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-fitness-'));
try {
  const scriptFile = path.join(fitnessFixtureRoot, 'scripts/veryLongDescriptiveFilename.js');
  const okSiteFile = path.join(fitnessFixtureRoot, 'apps/site/src/ok.js');
  const badDisableFile = path.join(fitnessFixtureRoot, 'packages/demo/bad.ts');
  fs.mkdirSync(path.dirname(scriptFile), { recursive: true });
  fs.mkdirSync(path.dirname(okSiteFile), { recursive: true });
  fs.mkdirSync(path.dirname(badDisableFile), { recursive: true });
  fs.writeFileSync(scriptFile, 'const a = 1;\n'.repeat(650));
  fs.writeFileSync(okSiteFile, 'const b = 2;\n'.repeat(10));
  fs.writeFileSync(badDisableFile, `/* ${'eslint-' + 'disable'} no-console */\nconst c = 3;\n`);
  assert.deepEqual(
    disableDirectiveViolations(fitnessFixtureRoot),
    [{ file: 'packages/demo/bad.ts', line: 1 }],
    'disable directive gate catches lint suppression comments',
  );
  const badAshfox = path.join(fitnessFixtureRoot, 'packages/library/std/bad.ashfox');
  fs.mkdirSync(path.dirname(badAshfox), { recursive: true });
  fs.writeFileSync(badAshfox, `ashfox 1\n${'a'.repeat(305)}\n    coverage = ${'1'.repeat(320)};\n`);
  assert.deepEqual(ashfoxLineLengthViolations(fitnessFixtureRoot, 300), [
    { file: 'packages/library/std/bad.ashfox', line: 2, length: 305, maxLength: 300 },
    { file: 'packages/library/std/bad.ashfox', line: 3, length: 336, maxLength: 300 },
  ]);
} finally {
  fs.rmSync(fitnessFixtureRoot, { recursive: true, force: true });
}

console.log('ashfox architecture fixture tests ok');
