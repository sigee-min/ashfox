const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ts = require('typescript');

const {
  analyzeProgramUnusedExports,
  scriptAndSiteFindings,
  repositoryScripts,
  orphanDeclarationFiles,
  packageExportEntries,
  publicExportGraph,
  unreachableModules,
} = require('./deadcode');

const TS_OPTS = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Node10,
  target: ts.ScriptTarget.ES2022,
  noLib: true,
};

const writeFiles = (root, files) => {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
};

const unusedIn = (root, rels, scripts) =>
  analyzeProgramUnusedExports({
    program: ts.createProgram(
      rels.map((r) => path.join(root, r)),
      TS_OPTS,
    ),
    entryFiles: new Set(['src/index.ts']),
    baseRoot: root,
    ...(scripts ? { scripts } : {}),
  }).map((f) => [f.file, f.symbol, f.kind]);

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-deadcode-'));
try {
  // 1. Script & site unused export + unreachable check
  const jsRoot = path.join(fixture, 'js');
  writeFiles(jsRoot, {
    'apps/site/src/site.js': 'export const internalOnly=1;',
    'apps/site/src/probe.test.mjs': "import {internalOnly} from './site.js';",
  });
  const git = (...args) => require('node:child_process').execFileSync('git', args, { cwd: jsRoot });
  git('init', '-q');
  git('add', '.');
  assert.deepEqual(repositoryScripts(jsRoot), ['export const internalOnly=1;']);
  assert.deepEqual(scriptAndSiteFindings({ repoRoot: jsRoot }).unusedExports, [
    { file: 'apps/site/src/site.js', symbol: 'internalOnly' },
  ]);
  writeFiles(jsRoot, { 'apps/site/src/landing.js': "import {internalOnly} from './site.js';" });
  assert.deepEqual(scriptAndSiteFindings({ repoRoot: jsRoot }).unusedExports, []);
  const contract = 'packages/internal-contracts/src';
  writeFiles(jsRoot, {
    [`${contract}/entry.ts`]: "export { value } from './live';",
    [`${contract}/live.ts`]: 'export const value = 1;',
    [`${contract}/dead.ts`]: 'export const unused = 2;',
  });
  assert.deepEqual(
    scriptAndSiteFindings({ repoRoot: jsRoot, entryFiles: [`${contract}/entry.ts`] }).unreachable,
    [`${contract}/dead.ts`],
  );

  // 2. Package export entries, render-core contract, and public export graph
  const pkgRoot = path.join(fixture, 'package');
  writeFiles(pkgRoot, {
    'package.json': JSON.stringify({
      exports: { '.': './src/index.ts', './tools/*': './src/tools/*.ts' },
    }),
    'src/index.ts': "export { publicValue } from './owner/value';\n",
    'src/tools/paint.ts': 'export const paint = true;\n',
    'src/owner/value.ts': 'export const publicValue = 1;\nexport const internalDead = 2;\n',
  });
  const exported = [...packageExportEntries(pkgRoot)];
  assert.equal(exported.length, 2);
  assert.ok(exported.some((e) => e.endsWith('/src/tools/paint.ts')));
  assert.deepStrictEqual(
    [...packageExportEntries(path.join(__dirname, '../../packages/render-core'))].sort(),
    [
      'packages/render-core/src/build.ts',
      'packages/render-core/src/capture/buildCaptureTimeline.ts',
      'packages/render-core/src/capture/gifCaptureSurface.ts',
      'packages/render-core/src/index.ts',
      'packages/render-core/src/observation/browser.ts',
      'packages/render-core/src/observation/contract.ts',
    ],
  );
  const publicGraph = publicExportGraph(
    {
      fileNames: [path.join(pkgRoot, 'src/index.ts'), path.join(pkgRoot, 'src/owner/value.ts')],
      options: TS_OPTS,
    },
    new Set(['src/index.ts']),
    pkgRoot,
  );
  assert.ok(publicGraph.has('src/index.ts:publicValue'));
  assert.ok(publicGraph.has('src/owner/value.ts:publicValue'));
  assert.ok(!publicGraph.has('src/owner/value.ts:internalDead'));

  // 3. AST unused/module-local/test-only/script-only & namespace member access
  const astRoot = path.join(fixture, 'ast');
  const astFiles = {
    'src/index.ts':
      "export { pub } from './mod';\nimport * as ns from './ns';\nexport const y = ns.x;\n",
    'src/mod.ts':
      'export const pub = 1;\nexport const dead = 2;\nexport const localOnly = 3;\n' +
      'export const usedLocal = localOnly + 1;\nexport const testOnly = 4;\nvoid testOnly;\n' +
      'export const shared = 5;\nexport const scriptOnly = 6;\nvoid scriptOnly;\n',
    'src/ns.ts': 'export const x = 1;\nexport const z = 2;\n',
    'src/consumer.ts': "import { shared } from './mod';\nexport const out = shared;\n",
    'tests/mod.test.ts': "import { testOnly } from '../src/mod';\nvoid testOnly;\n",
  };
  writeFiles(astRoot, astFiles);
  assert.deepStrictEqual(
    unusedIn(astRoot, Object.keys(astFiles), ["import { scriptOnly } from '../src/mod.ts';"]),
    [
      ['src/mod.ts', 'dead', 'unused'],
      ['src/mod.ts', 'localOnly', 'module-local'],
      ['src/mod.ts', 'usedLocal', 'unused'],
      ['src/mod.ts', 'testOnly', 'test-only'],
      ['src/ns.ts', 'z', 'unused'],
      ['src/consumer.ts', 'out', 'unused'],
    ],
  );

  // 4. Transitive barrel-hidden dead modules & export * re-exports
  const barrelRoot = path.join(fixture, 'barrel');
  const barrelFiles = {
    'src/index.ts':
      "import { live, starLive } from './barrel';\nexport const api = live + starLive;\n",
    'src/barrel/index.ts':
      "export { live } from './live';\nexport { dead } from './dead';\n" +
      "export * from './starLive';\nexport * from './starDead';\n",
    'src/barrel/live.ts': 'export const live = 1;\n',
    'src/barrel/dead.ts':
      "import { deadHelper } from './deadHelper';\nexport const dead = deadHelper;\n",
    'src/barrel/deadHelper.ts': 'export const deadHelper = 2;\n',
    'src/barrel/starLive.ts': 'export const starLive = 3;\nexport const unusedInStar = 9;\n',
    'src/barrel/starDead.ts': 'export const starDead = 4;\n',
    'tests/barrel.test.ts': "import { dead } from '../src/barrel';\nvoid dead;\n",
  };
  writeFiles(barrelRoot, barrelFiles);
  assert.deepStrictEqual(
    unreachableModules({ root: path.join(barrelRoot, 'src'), entries: ['index.ts'], options: {} }),
    ['dead.ts', 'deadHelper.ts', 'starDead.ts'].map((f) =>
      path.join(barrelRoot, 'src/barrel', f).replace(/\\/g, '/'),
    ),
  );
  assert.deepStrictEqual(unusedIn(barrelRoot, Object.keys(barrelFiles)), [
    ['src/barrel/dead.ts', 'dead', 'test-only'],
    ['src/barrel/starLive.ts', 'unusedInStar', 'unused'],
    ['src/barrel/starDead.ts', 'starDead', 'unused'],
    ['src/barrel/index.ts', 'dead', 'test-only'],
    ['src/barrel/index.ts', 'unusedInStar', 'unused'],
    ['src/barrel/index.ts', 'starDead', 'unused'],
  ]);

  // 5. Orphan .d.ts positive & negative fixtures
  const dtsRoot = path.join(fixture, 'dts');
  writeFiles(dtsRoot, {
    'package.json': JSON.stringify({ workspaces: ['packages/*'] }),
    'packages/pkg/package.json': JSON.stringify({
      name: 'pkg',
      types: './src/index.d.ts',
      exports: { '.': './src/index.js' },
    }),
    'packages/pkg/src/index.js': 'export const ok = 1;\n',
    'packages/pkg/src/index.d.ts': 'export const ok: number;\n',
    'packages/pkg/src/consumer.ts': "import shader from './a.glsl';\nvoid shader;\n",
    'packages/pkg/src/shaders.d.ts':
      "declare module '*.glsl' { const s: string; export default s; }\n",
    'packages/pkg/src/stale.d.ts': 'export const dead: number;\n',
    'packages/pkg/src/unusedAmbient.d.ts': "declare module 'never-imported' {}\n",
    'scripts/shared/helper.js': 'module.exports = {};\n',
    'scripts/shared/helper.d.ts': 'export {};\n',
  });
  assert.deepStrictEqual(
    orphanDeclarationFiles({ repoRoot: dtsRoot, scopeRoots: ['packages', 'scripts'] }),
    ['packages/pkg/src/stale.d.ts', 'packages/pkg/src/unusedAmbient.d.ts'],
  );
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('ashfox deadcode fixture tests ok');
