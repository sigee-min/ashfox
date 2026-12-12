'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectDirectoryFiles } = require('../shared');
const { createWorkspaceContext } = require('./workspaceContext');
const {
  inlineSdkStringViolations,
  rawGlbMagicViolations,
  shadowAshfoxLexerViolations,
  stringCoordinateKeyViolations,
} = require('./fitness');
const { readDevelopmentManifest } = require('./manifest');
const {
  dependencyPolicyViolations,
  importBoundaryViolations,
  internalContractsParityViolations,
  tombstoneViolations,
  workspacePolicyViolations,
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

assert.deepEqual(
  tombstoneViolations(['apps/removed/package.json', 'packages/removed/package.json'], (value) =>
    value.startsWith('apps/'),
  ),
  ['quality: removed boundary restored: apps/removed/package.json'],
);

assert.deepEqual(
  workspacePolicyViolations(['apps/forbidden'], {
    required: ['apps/required'],
    forbidden: ['apps/forbidden'],
  }),
  [
    'quality: forbidden workspace restored: apps/forbidden',
    'quality: required workspace is missing: apps/required',
  ],
);

assert.deepEqual(
  dependencyPolicyViolations(
    new Map([
      [
        'apps/site',
        {
          dependencies: {
            '@ashfox/internal-contracts': '0.0.0',
            react: '1.0.0',
          },
        },
      ],
      [
        'apps/cli',
        {
          dependencies: {
            '@ashfox/blockbench-runtime': '0.0.0',
            three: '1.0.0',
          },
        },
      ],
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
const unsafeRules = sourceRulesFor(
  'packages/engine-core/src/example.ts',
  'const value: any = input as unknown as string;\n',
);
assert.ok(unsafeRules.includes('explicit-any'));
assert.ok(unsafeRules.includes('double-assertion'));

const vertexColorRules = (file, source) =>
  sourceRulesFor(file, source).filter((rule) => rule === 'vertex-color-owner').length;
const vertexColorViolations = [
  'const attributes = { COLOR_0: accessor };\n',
  "const attributes = { 'COLOR_0': accessor };\n",
  "const attributes = { ['COLOR_0']: accessor };\n",
  'attrs.COLOR_0 = accessor;\n',
  "attrs['COLOR_0'] = accessor;\n",
  'const colors = values as LinearVertexColors;\n',
  'const albedo = <SrgbRgb>rgb;\n',
  'const tint = rgb as cs.LinearRgb;\n',
  'const tints = rgbs as readonly LinearRgb[];\n',
  'const tint = rgb as ReturnType<typeof toLinear>;\n',
  'const tint = rgb as ReturnType<typeof cs.toLinear>;\n',
  'type L = LinearRgb;\nconst tint = rgb as L;\n',
  'type L = LinearRgb;\ntype M = L;\nconst tint = rgb as M;\n',
  'interface C extends LinearVertexColors {}\nconst colors = values as C;\n',
  'export type L = LinearRgb;\n',
  "import type { LinearRgb as L } from './colorSpace';\n",
  "export { toLinear as decode } from './colorSpace';\n",
  'const srgbToLinear = (c: number) => c;\n',
  'function linearToSrgb(c: number) { return c; }\n',
  'const srgbLin = function (c: number) { return c; };\n',
  'const codec = { srgbToLinear(c: number) { return c; } };\n',
  'const codec = { srgbToLinear: (c: number) => c };\n',
  'class Codec { linearToSrgb(c: number) { return c; } }\n',
  'const decodeGamma = (c: number) => (c > 0.04045 ? c : 0);\n',
  'const encodeGamma = (c: number) => (c > 0.0031308 ? c : 0);\n',
  'const toe = (c: number) => c / 12.92;\n',
  "geometry.setAttribute('color', attribute);\n",
  'geometry.setAttribute(nameVar, attribute);\n',
  'geometry.attributes.color = attribute;\n',
  "geometry.attributes['color'] = attribute;\n",
  'mesh.instanceColor = attribute;\n',
  'mesh.setColorAt(0, tint);\n',
  "mesh['setColorAt'](0, tint);\n",
];
for (const source of vertexColorViolations) {
  assert.equal(vertexColorRules('packages/engine-core/src/example.ts', source), 1, source);
  assert.equal(vertexColorRules('packages/render-core/src/example.ts', source), 1, source);
}
for (const source of [
  'interface Attributes { COLOR_0?: number }\n',
  "const keys = ['COLOR_0'];\n",
  'colors.push(1, 1, 1);\n',
  "geometry.setAttribute('position', attribute);\n",
  'const linearFactor = (r: number) => r;\n',
  'const tint = rgb satisfies LinearRgb;\n',
  'const tint: LinearRgb = toLinear(albedo);\n',
  'type Rgb = SrgbRgb;\nconst cells = new Map<string, Rgb>();\n',
  "import { toLinear, type LinearRgb } from './colorSpace';\n",
  'const read = attrs.COLOR_0;\n',
  'mesh.instanceColor.needsUpdate = true;\n',
  'material.color = tint;\n',
  'const ratio = 0.5;\n',
]) {
  assert.equal(vertexColorRules('packages/engine-core/src/example.ts', source), 0, source);
}
for (const owner of [
  'packages/engine-core/src/export/targets/gltf/mesh/primitive.ts',
  'packages/engine-core/src/textures/colorSpace.ts',
  'packages/engine-core/src/textures/vertexColor.ts',
]) {
  assert.equal(vertexColorRules(owner, vertexColorViolations.join('')), 0, owner);
}
assert.equal(vertexColorRules('apps/site/src/example.ts', vertexColorViolations[0]), 0);

const ctxFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-ctx-test-'));
try {
  fs.mkdirSync(path.join(ctxFixture, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(ctxFixture, 'docs/showcase/dist'), { recursive: true });
  fs.writeFileSync(path.join(ctxFixture, 'scripts/bad.js'), `function ${'lexFast'}() {}\n`);
  fs.writeFileSync(path.join(ctxFixture, 'scripts/badGlb.js'), `const m = ${'0x46546c' + '67'};\n`);
  fs.writeFileSync(path.join(ctxFixture, 'docs/showcase/a.ashfox'), 'model "a" {}\n');
  fs.writeFileSync(path.join(ctxFixture, 'docs/showcase/dist/ignored.ashfox'), 'ignored\n');
  assert.deepStrictEqual(shadowAshfoxLexerViolations(ctxFixture), [{ file: 'scripts/bad.js' }]);
  assert.deepStrictEqual(rawGlbMagicViolations(ctxFixture), [{ file: 'scripts/badGlb.js' }]);
  assert.deepStrictEqual(
    collectDirectoryFiles(path.join(ctxFixture, 'docs/showcase'), { extensions: ['.ashfox'] }).map(
      (e) => e.relative,
    ),
    ['a.ashfox'],
  );
  const coordFile = path.join(ctxFixture, 'packages/engine-core/src/newMod.ts');
  assert.deepStrictEqual(
    stringCoordinateKeyViolations(
      [coordFile],
      new Map([[coordFile, 'const k = cells.get(`${x},${y},${z}`);']]),
      ctxFixture,
    ),
    [{ file: 'packages/engine-core/src/newMod.ts' }],
  );
  const sdkFile = path.join(ctxFixture, 'packages/engine-core/src/sdk/badSdk.ts');
  assert.deepStrictEqual(
    inlineSdkStringViolations(
      [sdkFile],
      new Map([[sdkFile, 'const SHADER = "void main() { gl_FragColor = vec4(1.0); }";']]),
      ctxFixture,
    ),
    [{ file: 'packages/engine-core/src/sdk/badSdk.ts' }],
  );
  assert.deepStrictEqual(
    inlineSdkStringViolations(
      [sdkFile],
      new Map([
        [
          sdkFile,
          `const LINES = [\n${Array.from({ length: 16 }, (_, i) => `  'line ${i}',`).join('\n')}\n].join('\\n');`,
        ],
      ]),
      ctxFixture,
    ),
    [{ file: 'packages/engine-core/src/sdk/badSdk.ts' }],
  );
  const wsCtx = createWorkspaceContext(repoRoot);
  const firstFiles = wsCtx.sourceFiles();
  assert.equal(firstFiles, wsCtx.sourceFiles());
  assert.equal(wsCtx.ast(firstFiles[0]), wsCtx.ast(firstFiles[0]));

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
