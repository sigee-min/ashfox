const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ts = require('typescript');

const {
  analyzeProgramUnusedExports,
  inspectUnusedExports,
  scriptAndSiteFindings,
  repositoryScripts,
  orphanDeclarationFiles,
  packageExportEntries,
  publicExportGraph,
  unreachableModules,
} = require('./deadcode');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-deadcode-'));
try {
  const jsRoot = path.join(fixture, 'js');
  fs.mkdirSync(path.join(jsRoot, 'apps/site/src'), { recursive: true });
  fs.writeFileSync(path.join(jsRoot, 'apps/site/src/site.js'), 'export const internalOnly=1;');
  fs.writeFileSync(
    path.join(jsRoot, 'apps/site/src/probe.test.mjs'),
    "import {internalOnly} from './site.js';",
  );
  const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd: jsRoot });
  git('init', '-q');
  git('add', '.');
  assert.deepEqual(repositoryScripts(jsRoot), ['export const internalOnly=1;']);
  assert.deepEqual(scriptAndSiteFindings({ repoRoot: jsRoot }).unusedExports, [
    { file: 'apps/site/src/site.js', symbol: 'internalOnly' },
  ]);
  fs.writeFileSync(
    path.join(jsRoot, 'apps/site/src/landing.js'),
    "import {internalOnly} from './site.js';",
  );
  assert.deepEqual(scriptAndSiteFindings({ repoRoot: jsRoot }).unusedExports, []);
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
    [
      ['testProbe', 'test-only'],
      ['testedSeam', 'test-only'],
    ],
    'an export only tests read must fail, including symbols used locally',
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
      'void testOnly;',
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

  // Transitive barrel-hidden dead modules & test-only barrel re-exports
  const barrelRoot = path.join(fixture, 'barrel-transitive');
  fs.mkdirSync(path.join(barrelRoot, 'src/barrel'), { recursive: true });
  fs.mkdirSync(path.join(barrelRoot, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(barrelRoot, 'src/index.ts'),
    "import { live, starLive } from './barrel';\nexport const api = live + starLive;\n",
  );
  fs.writeFileSync(
    path.join(barrelRoot, 'src/barrel/index.ts'),
    [
      "export { live } from './live';",
      "export { dead } from './dead';",
      "export * from './starLive';",
      "export * from './starDead';",
    ].join('\n') + '\n',
  );
  fs.writeFileSync(path.join(barrelRoot, 'src/barrel/live.ts'), 'export const live = 1;\n');
  fs.writeFileSync(
    path.join(barrelRoot, 'src/barrel/dead.ts'),
    "import { deadHelper } from './deadHelper';\nexport const dead = deadHelper;\n",
  );
  fs.writeFileSync(
    path.join(barrelRoot, 'src/barrel/deadHelper.ts'),
    'export const deadHelper = 2;\n',
  );
  fs.writeFileSync(path.join(barrelRoot, 'src/barrel/starLive.ts'), 'export const starLive = 3;\n');
  fs.writeFileSync(path.join(barrelRoot, 'src/barrel/starDead.ts'), 'export const starDead = 4;\n');
  fs.writeFileSync(
    path.join(barrelRoot, 'tests/barrel.test.ts'),
    "import { dead } from '../src/barrel';\nvoid dead;\n",
  );
  assert.deepStrictEqual(
    unreachableModules({
      root: path.join(barrelRoot, 'src'),
      entries: ['index.ts'],
      options: {},
    }),
    [
      path.join(barrelRoot, 'src/barrel/dead.ts').replace(/\\/g, '/'),
      path.join(barrelRoot, 'src/barrel/deadHelper.ts').replace(/\\/g, '/'),
      path.join(barrelRoot, 'src/barrel/starDead.ts').replace(/\\/g, '/'),
    ],
    'transitive reachability must catch barrel-re-exported dead files and their dependencies',
  );
  const barrelProgram = ts.createProgram(
    [
      path.join(barrelRoot, 'src/index.ts'),
      path.join(barrelRoot, 'src/barrel/index.ts'),
      path.join(barrelRoot, 'src/barrel/live.ts'),
      path.join(barrelRoot, 'src/barrel/dead.ts'),
      path.join(barrelRoot, 'src/barrel/deadHelper.ts'),
      path.join(barrelRoot, 'src/barrel/starLive.ts'),
      path.join(barrelRoot, 'src/barrel/starDead.ts'),
      path.join(barrelRoot, 'tests/barrel.test.ts'),
    ],
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      noLib: true,
    },
  );
  const barrelFindings = analyzeProgramUnusedExports({
    program: barrelProgram,
    entryFiles: new Set(['src/index.ts']),
    baseRoot: barrelRoot,
  }).map((f) => [f.file, f.symbol, f.kind]);
  assert.deepStrictEqual(barrelFindings, [
    ['src/barrel/dead.ts', 'dead', 'test-only'],
    ['src/barrel/starDead.ts', 'starDead', 'unused'],
    ['src/barrel/index.ts', 'dead', 'test-only'],
    ['src/barrel/index.ts', 'starDead', 'unused'],
  ]);

  // Orphan .d.ts positive & negative fixtures
  const dtsRoot = path.join(fixture, 'dts-fixture');
  fs.mkdirSync(path.join(dtsRoot, 'packages/pkg/src'), { recursive: true });
  fs.mkdirSync(path.join(dtsRoot, 'scripts/shared'), { recursive: true });
  fs.writeFileSync(
    path.join(dtsRoot, 'package.json'),
    JSON.stringify({ workspaces: ['packages/*'] }),
  );
  fs.writeFileSync(
    path.join(dtsRoot, 'packages/pkg/package.json'),
    JSON.stringify({ name: 'pkg', types: './src/index.d.ts', exports: { '.': './src/index.js' } }),
  );
  fs.writeFileSync(path.join(dtsRoot, 'packages/pkg/src/index.js'), 'export const ok = 1;\n');
  fs.writeFileSync(path.join(dtsRoot, 'packages/pkg/src/index.d.ts'), 'export const ok: number;\n');
  fs.writeFileSync(
    path.join(dtsRoot, 'packages/pkg/src/consumer.ts'),
    "import shader from './a.glsl';\nvoid shader;\n",
  );
  fs.writeFileSync(
    path.join(dtsRoot, 'packages/pkg/src/shaders.d.ts'),
    "declare module '*.glsl' { const s: string; export default s; }\n",
  );
  fs.writeFileSync(
    path.join(dtsRoot, 'packages/pkg/src/stale.d.ts'),
    'export const dead: number;\n',
  );
  fs.writeFileSync(
    path.join(dtsRoot, 'packages/pkg/src/unusedAmbient.d.ts'),
    "declare module 'never-imported' {}\n",
  );
  fs.writeFileSync(path.join(dtsRoot, 'scripts/shared/helper.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(dtsRoot, 'scripts/shared/helper.d.ts'), 'export {};\n');
  assert.deepStrictEqual(
    orphanDeclarationFiles({
      repoRoot: dtsRoot,
      scopeRoots: ['packages', 'scripts'],
    }),
    ['packages/pkg/src/stale.d.ts', 'packages/pkg/src/unusedAmbient.d.ts'],
    'orphanDeclarationFiles must catch stale/unconsumed .d.ts while preserving types, paired, and live ambient .d.ts',
  );

  // Regression 1: pure `export *` barrel traversed by live named import stays reachable while dead sibling stays flagged
  const starBarrelRoot = path.join(fixture, 'star-barrel');
  fs.mkdirSync(path.join(starBarrelRoot, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(starBarrelRoot, 'src/index.ts'),
    "import { x } from './barrel';\nexport const api = x;\n",
  );
  fs.writeFileSync(
    path.join(starBarrelRoot, 'src/barrel.ts'),
    "export * from './value';\nexport * from './deadSibling';\n",
  );
  fs.writeFileSync(
    path.join(starBarrelRoot, 'src/value.ts'),
    'export const x = 1;\nexport const unusedInValue = 2;\n',
  );
  fs.writeFileSync(
    path.join(starBarrelRoot, 'src/deadSibling.ts'),
    'export const deadSibling = 3;\n',
  );
  assert.deepStrictEqual(
    unreachableModules({
      root: path.join(starBarrelRoot, 'src'),
      entries: ['index.ts'],
      options: {},
    }),
    [path.join(starBarrelRoot, 'src/deadSibling.ts').replace(/\\/g, '/')],
    'pure export * barrel must stay reachable while unconsumed export * sibling remains unreachable',
  );
  const starBarrelProgram = ts.createProgram(
    [
      path.join(starBarrelRoot, 'src/index.ts'),
      path.join(starBarrelRoot, 'src/barrel.ts'),
      path.join(starBarrelRoot, 'src/value.ts'),
      path.join(starBarrelRoot, 'src/deadSibling.ts'),
    ],
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      noLib: true,
    },
  );
  assert.deepStrictEqual(
    analyzeProgramUnusedExports({
      program: starBarrelProgram,
      entryFiles: new Set(['src/index.ts']),
      baseRoot: starBarrelRoot,
    }).map((f) => [f.file, f.symbol, f.kind]),
    [
      ['src/value.ts', 'unusedInValue', 'unused'],
      ['src/deadSibling.ts', 'deadSibling', 'unused'],
      ['src/barrel.ts', 'unusedInValue', 'unused'],
      ['src/barrel.ts', 'deadSibling', 'unused'],
    ],
  );

  // Regression 2: namespace member access `import * as value from './value'; value.x`
  const nsRoot = path.join(fixture, 'ns-member');
  fs.mkdirSync(path.join(nsRoot, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(nsRoot, 'src/index.ts'),
    "import * as value from './value';\nexport const y = value.x;\n",
  );
  fs.writeFileSync(path.join(nsRoot, 'src/value.ts'), 'export const x = 1;\nexport const z = 2;\n');
  assert.deepStrictEqual(
    unreachableModules({
      root: path.join(nsRoot, 'src'),
      entries: ['index.ts'],
      options: {},
    }),
    [],
    'namespace member access value.x must mark value.ts as reachable',
  );
  const nsProgram = ts.createProgram(
    [path.join(nsRoot, 'src/index.ts'), path.join(nsRoot, 'src/value.ts')],
    {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      target: ts.ScriptTarget.ES2022,
      noLib: true,
    },
  );
  assert.deepStrictEqual(
    analyzeProgramUnusedExports({
      program: nsProgram,
      entryFiles: new Set(['src/index.ts']),
      baseRoot: nsRoot,
    }).map((f) => [f.file, f.symbol, f.kind]),
    [['src/value.ts', 'z', 'unused']],
    'namespace member access marks x used while keeping unused sibling z flagged',
  );
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('ashfox deadcode fixture tests ok');
