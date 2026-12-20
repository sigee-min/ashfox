const assert = require('assert');
const path = require('path');

const {
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  normalizeCycleComponents,
  topLevelLetViolations,
  typedDependencyGraph,
} = require('./architecture');
const {
  baselineRegressionViolations,
  compareCyclesToBaseline,
  validateBaseline,
} = require('./ratchet');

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

// Distinguish runtime vs type-only edges, resolve barrels/reexports, and block cycle growth.
const sdkA = path.join(repoRoot, 'packages/library/sdk/spec/__fixture/a.ts');
const sdkBarrel = path.join(repoRoot, 'packages/library/sdk/spec/__fixture/index.ts');
const sdkB = path.join(repoRoot, 'packages/library/sdk/spec/__fixture/b.ts');
const typeOnlyGraph = typedDependencyGraph(
  [sdkA, sdkB],
  new Map([
    [sdkA, "import { type B } from './b';\nexport type A = { b?: B };\n"],
    [sdkB, "export { type A } from './a';\nexport type B = number;\n"],
  ]),
);
assert.equal(
  normalizeCycleComponents(typeOnlyGraph.runtime, typeOnlyGraph.edgeKinds, 'runtime').length,
  0,
);
assert.equal(normalizeCycleComponents(typeOnlyGraph.all, typeOnlyGraph.edgeKinds, 'all').length, 1);

const barrelGraph = typedDependencyGraph(
  [sdkA, sdkBarrel, sdkB],
  new Map([
    [sdkA, "import { b } from '.';\nexport const a = () => b;\n"],
    [sdkBarrel, "export * from './b';\n"],
    [sdkB, "import { a } from './a';\nexport const b = () => a;\n"],
  ]),
);
const barrelCycles = {
  runtime: normalizeCycleComponents(barrelGraph.runtime, barrelGraph.edgeKinds, 'runtime'),
  all: normalizeCycleComponents(barrelGraph.all, barrelGraph.edgeKinds, 'all'),
};
assert.equal(barrelCycles.runtime.length, 1);
assert.equal(barrelCycles.all.length, 1);
const cycleBaseline = validateBaseline(
  { version: 1, functionMetrics: {}, cycles: barrelCycles },
  { lines: 200, cognitive: 25, nesting: 5 },
);
assert.deepEqual(compareCyclesToBaseline({ cycles: barrelCycles, baseline: cycleBaseline }), []);
const staleCycles = compareCyclesToBaseline({
  cycles: { runtime: [], all: [] },
  baseline: cycleBaseline,
});
assert.ok(staleCycles.length > 0 && staleCycles.every((m) => m.startsWith('stale baseline ')));
const promotedBase = validateBaseline(
  {
    version: 1,
    functionMetrics: {},
    cycles: {
      runtime: [],
      all: normalizeCycleComponents(typeOnlyGraph.all, typeOnlyGraph.edgeKinds, 'all'),
    },
  },
  { lines: 200, cognitive: 25, nesting: 5 },
);
assert.ok(
  baselineRegressionViolations(promotedBase, {
    version: 1,
    functionMetrics: {},
    cycles: {
      runtime: [],
      all: [
        {
          members: promotedBase.cycles.all[0].members,
          edges: promotedBase.cycles.all[0].edges.map((e, i) =>
            i === 0 ? e.replace(' [type]', ' [runtime]') : e,
          ),
        },
      ],
    },
  }).some((m) => m.includes('promoted type -> runtime')),
);

const emptyBaseline = validateBaseline(
  { version: 1, functionMetrics: {}, cycles: { runtime: [], all: [] } },
  { lines: 200, cognitive: 25, nesting: 5 },
);
const relDir = 'packages/library/sdk/spec/__fixture';
const [relA, relB, relIdx] = [`${relDir}/a.ts`, `${relDir}/b.ts`, `${relDir}/index.ts`];
const [aa, ii] = [`${relA} -> ${relA}`, `${relIdx} -> ${relIdx}`];
const [ab, ba] = [`${relA} -> ${relB}`, `${relB} -> ${relA}`];
for (const [label, sources, rtEdges, allEdges] of [
  ['direct self', [[sdkA, "import './a';"]], [aa], [`${aa} [runtime]`]],
  ['barrel self', [[sdkBarrel, "export * from '.';"]], [ii], [`${ii} [runtime]`]],
  ['type self', [[sdkA, "import type { A } from './a'; export type A = 1;"]], [], [`${aa} [type]`]],
  [
    'two-file',
    [
      [sdkA, "import './b';"],
      [sdkB, "import './a';"],
    ],
    [ab, ba],
    [`${ab} [runtime]`, `${ba} [runtime]`],
  ],
  ['singleton', [[sdkA, 'export const x = 1;']], [], []],
  [
    'one-way',
    [
      [sdkA, "import './b';"],
      [sdkB, 'export const y = 2;'],
    ],
    [],
    [],
  ],
]) {
  const srcMap = new Map(sources);
  const graph = typedDependencyGraph([...srcMap.keys()], srcMap);
  const cycles = {
    runtime: normalizeCycleComponents(graph.runtime, graph.edgeKinds, 'runtime'),
    all: normalizeCycleComponents(graph.all, graph.edgeKinds, 'all'),
  };
  assert.deepEqual(
    cycles.runtime.flatMap((c) => c.edges),
    rtEdges,
    `${label} runtime`,
  );
  assert.deepEqual(
    cycles.all.flatMap((c) => c.edges),
    allEdges,
    `${label} all`,
  );
  const violations = compareCyclesToBaseline({ cycles, baseline: emptyBaseline });
  for (const e of rtEdges) assert.ok(violations.includes(`new runtime cycle edge: ${e}`), label);
  for (const e of allEdges) assert.ok(violations.includes(`new all cycle edge: ${e}`), label);
  if (rtEdges.length === 0 && allEdges.length === 0) assert.deepEqual(violations, [], label);
}

console.log('ashfox architecture fixture tests ok');
