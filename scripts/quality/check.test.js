'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectDirectoryFiles } = require('../shared');
const { createWorkspaceContext, getProgram, getVirtualProgram } = require('./workspaceContext');
const { limitsFromManifest, readBaseline } = require('./ratchet');
const { readDevelopmentManifest } = require('./manifest');
const {
  dependencyPolicyViolations,
  importBoundaryViolations,
  internalContractsParityViolations,
  workspacePolicyViolations,
  repositoryPolicyViolations,
} = require('./repositoryPolicyGate');
const { assertSourcePatternRegistryMatches, sourcePatternFindings } = require('./patterns');

const repoRoot = path.resolve(__dirname, '..', '..');
const manifest = readDevelopmentManifest(repoRoot);
const prettierConfig = require('../../scripts/config/prettier.config');

// Prettier owns formatting; its options must stay derived from the manifest style.
assert.equal(manifest.engineering.style.formatter, 'prettier');
assert.equal(prettierConfig.useTabs, false);
assert.equal(prettierConfig.jsxSingleQuote, false);
assert.equal(prettierConfig.trailingComma, 'all');
assert.equal(prettierConfig.arrowParens, 'always');
assert.equal(prettierConfig.endOfLine, 'lf');
assert.equal(prettierConfig.printWidth, manifest.engineering.style.printWidth);
assert.equal(prettierConfig.tabWidth, manifest.engineering.style.indentSpaces);
assert.equal(prettierConfig.singleQuote, manifest.engineering.style.quotes === 'single');
assert.equal(prettierConfig.semi, manifest.engineering.style.semicolons === 'required');

assert.deepEqual(workspacePolicyViolations([], { required: ['apps/required'] }), [
  'quality: required workspace is missing: apps/required',
]);
assert.deepEqual(
  dependencyPolicyViolations(
    new Map([
      ['apps/site', { dependencies: { '@ashfox/internal-contracts': '0.0.0', react: '1.0.0' } }],
      ['apps/cli', { dependencies: { '@ashfox/blockbench-runtime': '0.0.0', three: '1.0.0' } }],
    ]),
    [
      {
        workspace: 'apps/site',
        sections: ['dependencies'],
        mode: 'allow-only',
        values: ['@ashfox/internal-contracts'],
      },
      {
        workspace: 'apps/cli',
        sections: ['dependencies'],
        mode: 'deny-prefixes',
        values: ['@ashfox/blockbench-'],
      },
    ],
  ),
  [
    'quality: apps/site cannot depend on react',
    'quality: apps/cli cannot depend on @ashfox/blockbench-runtime',
  ],
);

const boundary = {
  source: 'apps/site/',
  allowedExternalImports: ['@ashfox/internal-contracts'],
  forbiddenExternalPrefixes: ['@ashfox/'],
  forbiddenExternalPackageRoots: ['react', 'three'],
  forbiddenRelativeTargets: ['apps/cli/', 'packages/engine-core/'],
};
assert.deepEqual(
  importBoundaryViolations({
    repoRoot: '/repo',
    filePath: '/repo/apps/site/src/page.js',
    specifiers: [
      '@ashfox/internal-contracts',
      '@ashfox/engine-core',
      'react/jsx-runtime',
      '../../cli/src/main',
    ],
    boundary,
  }),
  [
    'quality: apps/site/ crosses product boundary in ' +
      'apps/site/src/page.js: @ashfox/engine-core',
    'quality: apps/site/ crosses product boundary in ' + 'apps/site/src/page.js: react/jsx-runtime',
    'quality: apps/site/ crosses product boundary in apps/site/src/page.js',
  ],
);

const sourcePolicies = manifest.quality.forbiddenSourcePatterns;
assert.doesNotThrow(() => assertSourcePatternRegistryMatches(sourcePolicies));
assert.throws(
  () => assertSourcePatternRegistryMatches(sourcePolicies.slice(1)),
  /do not match development-manifest\.json/,
);

const sourceRulesFor = (file, source) =>
  sourcePatternFindings(path.join(repoRoot, file), file, source, sourcePolicies).map(
    (finding) => finding.rule,
  );
assert.ok(
  sourceRulesFor('packages/engine-core/src/example.ts', "console.log('blocked');\n").includes(
    'console-in-src',
  ),
);
assert.deepEqual(sourceRulesFor('docs/example.ts', "console.log('outside');\n"), []);
assert.deepEqual(
  sourceRulesFor(
    'packages/engine-core/src/example.ts',
    "const example = 'as any or as unknown as';",
  ),
  [],
);
const unsafeRules = sourceRulesFor(
  'packages/engine-core/src/example.ts',
  'const value: any = input as unknown as string;\n',
);
assert.ok(unsafeRules.includes('explicit-any'));
assert.ok(unsafeRules.includes('double-assertion'));

for (const root of ['packages/engine-core/src', 'packages/library/sdk/spec']) {
  assert.deepEqual(sourceRulesFor(root + '/example.ts', "const id = 'std/core/index';"), []);
  for (const value of ["'std/core/look/presets'", '`std/${key}`']) {
    assert.deepEqual(sourceRulesFor(root + '/example.ts', 'const id = ' + value), ['std-import']);
    assert.deepEqual(sourceRulesFor(root + '/example.test.ts', 'const id = ' + value), []);
  }
}

const ctxFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-ctx-test-'));
try {
  fs.writeFileSync(path.join(ctxFixture, 'package.json'), '{}');
  const scriptPolicy = {
    workspacePolicy: { required: [] },
    packageDependencyPolicies: [],
    sourceImportBoundaries: [],
  };
  const engine = '../packages/engine-core/src';
  for (const dir of ['apps/dist', 'scripts/build', 'scripts/node_modules']) {
    fs.mkdirSync(path.join(ctxFixture, dir), { recursive: true });
    fs.writeFileSync(path.join(ctxFixture, dir, 'ignored.js'), `require('../${engine}/private')`);
  }
  fs.writeFileSync(
    path.join(ctxFixture, 'scripts/public.js'),
    `require('${engine}'); import('${engine}/index.ts');`,
  );
  assert.deepEqual(repositoryPolicyViolations(ctxFixture, scriptPolicy), []);
  fs.writeFileSync(
    path.join(ctxFixture, 'scripts/bad.js'),
    `require('${engine}/compiler/private')`,
  );
  fs.writeFileSync(path.join(ctxFixture, 'apps/bad.js'), `import('${engine}/model')`);
  assert.deepEqual(repositoryPolicyViolations(ctxFixture, scriptPolicy), [
    `quality: scripts/bad.js imports private engine module ${engine}/compiler/private; use the public engine barrel`,
    `quality: apps/bad.js imports private engine module ${engine}/model; use the public engine barrel`,
  ]);

  for (const owner of ['apps/site/', 'packages/render-core/', 'packages/engine-core/']) {
    const rule = manifest.architecture.sourceImportBoundaries.find((r) => r.source === owner);
    const consumer = path.join(ctxFixture, owner, 'src');
    fs.mkdirSync(consumer, { recursive: true });
    fs.writeFileSync(
      path.join(consumer, 'probe.ts'),
      [
        "import type { X } from '../../../packages/library/sdk/spec/look';",
        "import { observation } from '../../../packages/library/sdk/three/observation';",
        "readEmbeddedSource('three/core/actor.ts');",
        "export * from '@ashfox/library/sdk/three/core/runtime';",
        "type T = import('../../../packages/library/sdk/spec/../content/worldLife').T;",
        "require(/* native */ '@ashfox/sdk/bevy/look');",
        "require(path.join(repoRoot, 'packages/library/sdk/three/core/actor.ts'));",
        'import(`../../../packages/library/sdk/three/adapters/v185`);',
      ].join('\n'),
    );
    const failures = repositoryPolicyViolations(ctxFixture, {
      ...scriptPolicy,
      sourceImportBoundaries: [rule],
    });
    assert.equal(
      failures.filter((message) => message.includes('probe.ts')).length,
      owner === 'packages/engine-core/' ? 6 : 5,
      owner,
    );
  }

  fs.mkdirSync(path.join(ctxFixture, 'docs/showcase/dist'), { recursive: true });
  fs.writeFileSync(path.join(ctxFixture, 'docs/showcase/a.ashfox'), 'model "a" {}\n');
  fs.writeFileSync(path.join(ctxFixture, 'docs/showcase/dist/ignored.ashfox'), 'ignored\n');
  assert.deepStrictEqual(
    collectDirectoryFiles(path.join(ctxFixture, 'docs/showcase'), { extensions: ['.ashfox'] }).map(
      (e) => e.relative,
    ),
    ['a.ashfox'],
  );
  const wsCtx = createWorkspaceContext(repoRoot);
  const firstFiles = wsCtx.sourceFiles();
  assert.equal(firstFiles, wsCtx.sourceFiles());
  assert.equal(new Set(firstFiles).size, firstFiles.length, 'sourceFiles must have no duplicates');
  for (const sdkRoot of [
    'packages/library/sdk/shader-core/',
    'packages/library/sdk/spec/',
    'packages/library/sdk/three/',
  ]) {
    assert.ok(
      firstFiles.some((f) => path.relative(repoRoot, f).replace(/\\/g, '/').startsWith(sdkRoot)),
      `sourceFiles must include ${sdkRoot}`,
    );
    assert.ok(
      !wsCtx
        .workspaceSourceRoots()
        .some((f) =>
          path.relative(repoRoot, f).replace(/\\/g, '/').startsWith(sdkRoot.slice(0, -1)),
        ),
      `workspaceSourceRoots must not include non-workspace ${sdkRoot}`,
    );
  }
  assert.equal(wsCtx.ast(firstFiles[0]), wsCtx.ast(firstFiles[0]));
  assert.throws(
    () =>
      readBaseline(repoRoot, limitsFromManifest(manifest), path.join(ctxFixture, 'missing.json')),
    /Missing quality baseline/,
  );
  const badBaseline = path.join(ctxFixture, 'bad.json');
  fs.writeFileSync(badBaseline, '{');
  assert.throws(
    () => readBaseline(repoRoot, limitsFromManifest(manifest), badBaseline),
    /Malformed quality baseline/,
  );

  // Cold, warm, and edited program reuse keyed by root, options, scriptKind, and content revision.
  const progFile = path.join(ctxFixture, 'prog.ts');
  fs.writeFileSync(progFile, 'export const v = 1;\n');
  const progOpts = { noLib: true, target: 99 };
  const pCold = getProgram({ root: ctxFixture, fileNames: [progFile], options: progOpts });
  const pWarm = getProgram({ root: ctxFixture, fileNames: [progFile], options: progOpts });
  assert.equal(pCold, pWarm, 'warm getProgram must reuse cached program');
  fs.writeFileSync(progFile, 'export const v = 2;\n');
  const pEdited = getProgram({ root: ctxFixture, fileNames: [progFile], options: progOpts });
  assert.notEqual(pEdited, pCold, 'edited file content must invalidate cached program');

  const vCold = getVirtualProgram('virtual.ts', 'export const a = 1;');
  const vWarm = getVirtualProgram('virtual.ts', 'export const a = 1;');
  const vEdited = getVirtualProgram('virtual.ts', 'export const a = 2;');
  assert.equal(vCold.program, vWarm.program, 'warm virtualProgram must reuse cached program');
  assert.notEqual(vEdited.program, vCold.program, 'edited virtual content must invalidate cache');

  assert.deepStrictEqual(
    internalContractsParityViolations(
      path.join(repoRoot, 'packages/internal-contracts/src/index.js'),
      path.join(repoRoot, 'packages/internal-contracts/src/index.d.ts'),
    ),
    [],
    '@ashfox/internal-contracts index.js and index.d.ts exports must match 1:1',
  );
  const parityJs = path.join(ctxFixture, 'ic.js');
  const parityDts = path.join(ctxFixture, 'ic.d.ts');
  fs.writeFileSync(parityJs, 'module.exports = { a: 1, b: 2 };\n');
  fs.writeFileSync(parityDts, 'export declare const a: number;\nexport declare const c: number;\n');
  assert.deepStrictEqual(internalContractsParityViolations(parityJs, parityDts), [
    'quality: @ashfox/internal-contracts export "b" missing from index.d.ts',
    'quality: @ashfox/internal-contracts declaration "c" missing from index.js',
  ]);
} finally {
  fs.rmSync(ctxFixture, { recursive: true, force: true });
}

console.log('ashfox quality fixture tests ok');
