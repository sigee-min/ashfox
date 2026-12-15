const assert = require('assert');
const path = require('path');

const {
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  topLevelLetViolations,
} = require('./architecture');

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

console.log('ashfox architecture fixture tests ok');
