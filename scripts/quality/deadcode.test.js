const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ts = require('typescript');

const {
  analyzeProgramUnusedExports,
  inspectUnusedExports,
  packageExportEntries,
  publicExportGraph,
  unreachableModules,
} = require('./deadcode');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-deadcode-'));
try {
  fs.mkdirSync(path.join(fixture, 'owner'));
  fs.writeFileSync(path.join(fixture, 'index.ts'), "export { value } from './owner/value';\n");
  fs.writeFileSync(path.join(fixture, 'owner/value.ts'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(fixture, 'owner/dead.ts'), 'export const dead = 1;\n');
  assert.deepStrictEqual(
    unreachableModules({
      root: fixture,
      entries: ['index.ts'],
      options: {},
    }),
    [path.join(fixture, 'owner/dead.ts').replace(/\\/g, '/')],
  );
  fs.writeFileSync(
    path.join(fixture, 'index.ts'),
    "export { value } from './owner/value';\n" + "export { dead } from './owner/dead';\n",
  );
  assert.deepStrictEqual(
    unreachableModules({
      root: fixture,
      entries: ['index.ts'],
      options: {},
    }),
    [],
  );

  const publicExports = new Set(['fixture/src/index.ts:publicValue']);
  const output = [
    'fixture/src/index.ts:1 - publicValue',
    'fixture/src/internal.ts:1 - internalDead',
    'fixture/src/used.ts:1 - usedHelper (used in module)',
  ].join('\n');
  assert.deepStrictEqual(
    inspectUnusedExports({ output, publicExports }).map((entry) => [entry.symbol, entry.kind]),
    [
      ['internalDead', 'unused'],
      ['usedHelper', 'module-local'],
    ],
    'unused and module-local internal exports must fail while public exports pass',
  );
  assert.deepStrictEqual(
    inspectUnusedExports({
      output: [
        'fixture/src/types.d.ts:1 - DeclaredShape (used in module)',
        'fixture/src/env.ts:1 - SCRIPT_TINT (used in module)',
      ].join('\n'),
      publicExports,
      scripts: ["import { SCRIPT_TINT } from '../fixture/src/env.ts';\n"],
    }),
    [],
    'declaration files and exports read by repository scripts are not module-local',
  );
  assert.deepStrictEqual(
    inspectUnusedExports({
      output: 'fixture/src/index.ts:1 - publicValue',
      productionOutput: [
        'fixture/src/index.ts:1 - publicValue',
        'fixture/src/probe.ts:1 - testProbe',
        'fixture/src/seam.ts:1 - testedSeam (used in module)',
      ].join('\n'),
      publicExports,
    }).map((entry) => [entry.symbol, entry.kind]),
    [['testProbe', 'test-only']],
    'an export only tests read must fail, while a module-used export that tests also read passes',
  );
  assert.deepStrictEqual(
    inspectUnusedExports({
      output,
      publicExports,
      allowances: [{ file: 'fixture/src/internal.ts', symbol: 'internalDead' }],
    }).map((entry) => entry.symbol),
    ['internalDead', 'usedHelper'],
    'the gate must not accept an allowance list that hides unused exports',
  );
  assert.deepStrictEqual(
    inspectUnusedExports({
      output,
      publicExports,
      declaredExports: new Map([['fixture/src/index.ts', new Set(['publicValue'])]]),
    }),
    [],
    'exports the compiler does not declare must not be reported',
  );

  const packageRoot = path.join(fixture, 'package');
  fs.mkdirSync(path.join(packageRoot, 'src/tools'), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      exports: {
        '.': './src/index.ts',
        './tools/*': './src/tools/*.ts',
      },
    }),
  );
  fs.writeFileSync(path.join(packageRoot, 'src/index.ts'), 'export {};\n');
  fs.writeFileSync(path.join(packageRoot, 'src/tools/paint.ts'), 'export const paint = true;\n');
  const exported = [...packageExportEntries(packageRoot)];
  assert.equal(exported.length, 2);
  assert.ok(exported.some((entry) => entry.endsWith('/src/index.ts')));
  assert.ok(exported.some((entry) => entry.endsWith('/src/tools/paint.ts')));

  const renderCoreRoot = path.join(__dirname, '../../packages/render-core');
  assert.deepStrictEqual(
    [...packageExportEntries(renderCoreRoot)].sort(),
    [
      'packages/render-core/src/capture/buildCaptureTimeline.ts',
      'packages/render-core/src/capture/gifCaptureSurface.ts',
      'packages/render-core/src/index.ts',
      'packages/render-core/src/observation/browser.ts',
      'packages/render-core/src/observation/contract.ts',
    ],
    'render-core exports only its explicit consumer subpaths, never a wildcard surface',
  );

  fs.writeFileSync(
    path.join(packageRoot, 'src/index.ts'),
    "export { publicValue } from './owner/value';\n",
  );
  fs.mkdirSync(path.join(packageRoot, 'src/owner'), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'src/owner/value.ts'),
    'export const publicValue = 1;\nexport const internalDead = 2;\n',
  );
  const publicGraph = publicExportGraph(
    {
      fileNames: [
        path.join(packageRoot, 'src/index.ts'),
        path.join(packageRoot, 'src/owner/value.ts'),
      ],
      options: {
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Node10,
        target: ts.ScriptTarget.ES2020,
      },
    },
    new Set(['src/index.ts']),
    packageRoot,
  );
  assert.ok(publicGraph.has('src/index.ts:publicValue'));
  assert.ok(publicGraph.has('src/owner/value.ts:publicValue'));
  assert.ok(!publicGraph.has('src/owner/value.ts:internalDead'));

  const webRoot = path.join(fixture, 'web');
  fs.mkdirSync(path.join(webRoot, 'types'), { recursive: true });
  fs.writeFileSync(path.join(webRoot, 'main.tsx'), "import './view';\n");
  fs.writeFileSync(path.join(webRoot, 'view.ts'), 'export {};\n');
  fs.writeFileSync(path.join(webRoot, 'dynamic.ts'), 'export {};\n');
  fs.writeFileSync(path.join(webRoot, 'types/ambient.d.ts'), "declare module 'asset';\n");
  fs.writeFileSync(path.join(webRoot, 'orphan.ts'), 'export {};\n');
  assert.deepStrictEqual(
    unreachableModules({
      root: webRoot,
      entries: ['main.tsx', 'dynamic.ts', 'types/ambient.d.ts'],
      options: {},
    }),
    [path.join(webRoot, 'orphan.ts').replace(/\\/g, '/')],
  );
  const astRoot = path.join(fixture, 'ast');
  fs.mkdirSync(path.join(astRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(astRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(astRoot, 'src/index.ts'), "export { pub } from './mod';\n");
  fs.writeFileSync(
    path.join(astRoot, 'src/mod.ts'),
    [
      'export const pub = 1;',
      'export const dead = 2;',
      'export const localOnly = 3;',
      'export const usedLocal = localOnly + 1;',
      'export const testOnly = 4;',
      'export const shared = 5;',
    ].join('\n'),
  );
  fs.writeFileSync(
    path.join(astRoot, 'src/consumer.ts'),
    "import { shared } from './mod';\nexport const out = shared;\n",
  );
  fs.writeFileSync(
    path.join(astRoot, 'tests/mod.test.ts'),
    "import { testOnly } from '../src/mod';\nvoid testOnly;\n",
  );
  const astProgram = ts.createProgram(
    [
      path.join(astRoot, 'src/index.ts'),
      path.join(astRoot, 'src/mod.ts'),
      path.join(astRoot, 'src/consumer.ts'),
      path.join(astRoot, 'tests/mod.test.ts'),
    ],
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      noLib: true,
    },
  );
  const astFindings = analyzeProgramUnusedExports({
    program: astProgram,
    entryFiles: new Set(['src/index.ts']),
    baseRoot: astRoot,
  }).map((f) => [f.file, f.symbol, f.kind]);
  assert.deepStrictEqual(astFindings, [
    ['src/mod.ts', 'dead', 'unused'],
    ['src/mod.ts', 'localOnly', 'module-local'],
    ['src/mod.ts', 'usedLocal', 'unused'],
    ['src/mod.ts', 'testOnly', 'test-only'],
    ['src/consumer.ts', 'out', 'unused'],
  ]);
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('ashfox deadcode fixture tests ok');
