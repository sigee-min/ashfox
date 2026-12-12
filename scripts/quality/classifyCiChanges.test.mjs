import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  ALL_CI_FLAGS,
  EMPTY_CI_FLAGS,
  classifyChangedFiles,
  classifyPreviewScope,
  classifyStaticTasks,
  detectCiChanges,
  formatGithubOutput,
} from './classifyCiChanges.mjs';
const require = createRequire(import.meta.url);
const { GROUPS } = require('./runParallelChecks.js');
// Non-PR events always run full verification.
assert.deepEqual(classifyChangedFiles(['README.md'], { eventName: 'push' }), ALL_CI_FLAGS);
assert.deepEqual(classifyChangedFiles(['docs/index.md'], { eventName: 'schedule' }), ALL_CI_FLAGS);

// Missing or empty diff falls back conservatively to full verification.
assert.deepEqual(classifyChangedFiles(null), ALL_CI_FLAGS);
assert.deepEqual(classifyChangedFiles([]), ALL_CI_FLAGS);
assert.deepEqual(classifyChangedFiles(['', '   ']), ALL_CI_FLAGS);

// Workflow, root config, lockfile, and unknown paths fall back conservatively.
for (const file of [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.build.json',
  '.github/workflows/ci.yml',
  '.github/actions/setup-workspace/action.yml',
  'packages/internal-contracts/src/index.js',
  'scripts/shared/index.js',
  'scripts/config/eslint.config.js',
  'scripts/quality/unknownNewGate.js',
  '.github/CONTRIBUTING.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/workflows/nightly.yml',
  '.github/release-please/manifest.json',
  'unknown-top-level-file.txt',
]) {
  assert.deepEqual(
    classifyStaticTasks([file]),
    { flags: ALL_CI_FLAGS, staticTasks: 'all', prettierAll: true },
    `expected full fallback for ${file}`,
  );
}

// Meta-only changes skip all heavy tracks.
for (const file of [
  'README.md',
  'CHANGELOG.md',
  'AGENTS.md',
  '.gitignore',
  '.agents/skills/open-pr/SKILL.md',
]) {
  assert.deepEqual(classifyChangedFiles([file]), EMPTY_CI_FLAGS, `expected meta-only for ${file}`);
}

const withFlags = (patch) => ({ ...EMPTY_CI_FLAGS, ...patch });
const ENGINE_FULL = withFlags({
  engine: true,
  cli: true,
  products: true,
  site: true,
  docs: true,
  viewer: true,
});

// Docs-only changes trigger site and docs delivery without engine/cli/sound/products/viewer.
for (const file of ['docs/architecture/codebase.md', 'scripts/docs/build.js']) {
  assert.deepEqual(classifyChangedFiles([file]), withFlags({ site: true, docs: true }), file);
}

// Site-only and landing-only changes trigger site and viewer without engine/cli/sound.
for (const file of ['apps/site/scripts/build.mjs', 'scripts/landing/viewer.js']) {
  assert.deepEqual(
    classifyChangedFiles([file]),
    withFlags({ products: true, site: true, viewer: true }),
    file,
  );
}
for (const file of ['apps/site/assets/brand/logo.svg', 'scripts/public/build.js']) {
  assert.deepEqual(classifyChangedFiles([file]), withFlags({ site: true }), file);
}

const RENDER_FULL = withFlags({ products: true, cli: true, site: true, docs: true, viewer: true });
assert.deepEqual(
  classifyChangedFiles(['packages/engine-core/src/compiler/world/compile.ts']),
  ENGINE_FULL,
);
assert.deepEqual(classifyChangedFiles(['packages/render-core/src/worldRender.ts']), RENDER_FULL);

// Sound-specific engine/library/audio changes trigger sound, engine, cli, products, and site.
for (const file of [
  'packages/audio-core/src/index.ts',
  'packages/library/std/sound/hit.ashfox',
  'packages/engine-core/src/compiler/directory/sound.ts',
  'packages/engine-core/src/project/sound/read.ts',
]) {
  assert.deepEqual(
    classifyChangedFiles([file]),
    {
      ...EMPTY_CI_FLAGS,
      engine: true,
      cli: true,
      sound: true,
      products: true,
      site: true,
      docs: true,
    },
    `expected sound+site flags for ${file}`,
  );
}

// Showcase sound changes also trigger docs and viewer (part of docs/showcase/).
assert.deepEqual(classifyChangedFiles(['docs/showcase/assets/sounds/storm.ashfox']), ALL_CI_FLAGS);

// Showcase changes trigger docs as well because showcase.zip is built by scripts/docs/build.js.
assert.deepEqual(classifyChangedFiles(['docs/showcase/models/goblin.ashfox']), {
  ...EMPTY_CI_FLAGS,
  engine: true,
  cli: true,
  products: true,
  site: true,
  docs: true,
  viewer: true,
});

// CLI changes trigger cli, sound, products, site, and docs (ashfox-cli.tgz).
assert.deepEqual(classifyChangedFiles(['apps/cli/src/main.ts']), {
  ...EMPTY_CI_FLAGS,
  cli: true,
  sound: true,
  products: true,
  site: true,
  docs: true,
});

// The docs-delivery closure includes every bundled workspace and embedded input,
// but not CLI test plumbing, site-only or metadata changes.
for (const file of [
  'packages/engine-core/src/compiler/world/compile.ts',
  'packages/render-core/src/worldRender.ts',
  'packages/asset-build/src/node/build.ts',
  'packages/audio-core/src/index.ts',
  'packages/library/sdk/three/v185/worldLife.ts',
  'apps/cli/src/main.ts',
  'scripts/release/stable.js',
  'docs/guides/workspace.md',
  'LICENSE',
]) {
  assert.equal(classifyChangedFiles([file]).docs, true, file);
}
for (const file of [
  'scripts/tests/pool.js',
  'scripts/skill/test.js',
  'apps/site/scripts/build.mjs',
  'scripts/landing/build.js',
  'README.md',
]) {
  assert.equal(classifyChangedFiles([file]).docs, false, file);
}

// Multi-file union combines flags cleanly and normalizes backslashes.
assert.deepEqual(
  classifyChangedFiles([
    'docs\\guides\\workspace.md',
    'packages\\render-core\\src\\worldRender.ts',
  ]),
  RENDER_FULL,
);

// GitHub output formatting emits deterministic key=value lines.
assert.equal(
  formatGithubOutput({
    engine: true,
    cli: false,
    sound: false,
    products: true,
    site: true,
    docs: false,
    viewer: false,
  }),
  'engine=true\ncli=false\nsound=false\nproducts=true\nsite=true\ndocs=false\nviewer=false\n',
);

// The detector fails closed: a push runs everything without reading a diff; a PR whose base
// diff cannot be read, or whose classification throws, runs the full suite on every track.
const pr = { eventName: 'pull_request', baseSha: 'abc', files: null };
const unreadable = () => {
  throw new Error('fatal: bad revision');
};
const quiet = (run) => {
  const warn = console.warn;
  const warnings = [];
  console.warn = (line) => warnings.push(line);
  try {
    return { result: run(), warnings };
  } finally {
    console.warn = warn;
  }
};
assert.deepEqual(
  detectCiChanges({ ...pr, eventName: 'push' }, () => assert.fail('push reads no diff')),
  { flags: ALL_CI_FLAGS, changedFiles: null, staticTasks: 'all', prettierAll: true },
);
const failed = quiet(() => detectCiChanges(pr, unreadable));
assert.deepEqual(failed.result, {
  flags: ALL_CI_FLAGS,
  changedFiles: null,
  staticTasks: 'all',
  prettierAll: true,
});
assert.match(failed.warnings[0], /classification failed \(fatal: bad revision\); running full/);
const missingBase = quiet(() => detectCiChanges({ ...pr, baseSha: '' }));
assert.deepEqual(missingBase.warnings, [
  '::warning::CI change classification failed (no PR base sha); running full',
]);
assert.deepEqual(missingBase.result, {
  flags: ALL_CI_FLAGS,
  changedFiles: null,
  staticTasks: 'all',
  prettierAll: true,
});
const docsOnly = detectCiChanges(pr, () => ['docs/index.md']);
assert.deepEqual(
  { flags: docsOnly.flags, changedFiles: docsOnly.changedFiles, prettierAll: docsOnly.prettierAll },
  {
    flags: { ...EMPTY_CI_FLAGS, site: true, docs: true },
    changedFiles: ['docs/index.md'],
    prettierAll: false,
  },
  'a readable docs-only diff scopes to the docs and site tracks',
);
assert.ok(
  docsOnly.staticTasks.includes('doctest') && docsOnly.staticTasks.includes('doctest:test'),
);
assert.ok(!docsOnly.staticTasks.includes('tsc:main') && !docsOnly.staticTasks.includes('deadcode'));
assert.deepEqual(
  detectCiChanges(pr, () => []),
  { flags: ALL_CI_FLAGS, changedFiles: [], staticTasks: 'all', prettierAll: true },
  'an empty diff runs full',
);
const renderOnly = detectCiChanges({ ...pr, files: ['packages/render-core/src/a.ts'] }, unreadable);
assert.deepEqual(
  { flags: renderOnly.flags, changedFiles: renderOnly.changedFiles },
  {
    flags: RENDER_FULL,
    changedFiles: ['packages/render-core/src/a.ts'],
  },
  'explicit --files skip the diff read',
);
assert.deepEqual(
  detectCiChanges(pr, () => [
    '.github/workflows/ci.yml',
    ' packages\\engine-core\\tests\\program\\a.test.ts ',
  ]),
  {
    flags: ALL_CI_FLAGS,
    changedFiles: ['.github/workflows/ci.yml', 'packages/engine-core/tests/program/a.test.ts'],
    staticTasks: 'all',
    prettierAll: true,
  },
  'full-track classification still publishes the complete normalized diff',
);

console.log('classifyCiChanges.test ok');

// Preview script tests run in the unconditional static job; workflow changes still run full.
assert.deepEqual(classifyChangedFiles(['scripts/preview/prPreviewGate.mjs']), EMPTY_CI_FLAGS);
assert.deepEqual(classifyChangedFiles(['.github/workflows/pr-preview.yml']), ALL_CI_FLAGS);

for (const file of [
  'packages/render-core/src/worldRender.ts',
  'packages/engine-core/src/compiler/world/compile.ts',
  'packages/library/std/core/look/presets.ashfox',
  'docs/showcase/assets/worlds/metro_crossing.ashfox',
  'packages/asset-build/src/index.ts',
  'apps/cli/src/observe/operations.ts',
  'packages\\render-core\\src\\worldRender.ts',
]) {
  assert.deepEqual(classifyPreviewScope([file]), { visual: true }, file);
}

for (const file of [
  'packages/audio-core/src/index.ts',
  'packages/library/std/sound/hit.ashfox',
  'packages/engine-core/src/compiler/directory/sound.ts',
  'packages/engine-core/src/project/sound/read.ts',
  'docs/showcase/assets/sounds/storm.ashfox',
  'docs/guides/observe.md',
  'README.md',
  'scripts/config/development-manifest.json',
  'scripts/preview/prPreviewGate.mjs',
  'apps/site/src/landing.js',
  'apps/cli/src/main.ts',
  'apps/cli/src/observe-extra.ts',
  'package.json',
  'package-lock.json',
  '.github/workflows/ci.yml',
  '.github/workflows/pr-preview.yml',
]) {
  assert.deepEqual(classifyPreviewScope([file]), { visual: false }, file);
}
assert.deepEqual(classifyPreviewScope(null), { visual: false });
assert.deepEqual(classifyPreviewScope([]), { visual: false });
assert.deepEqual(
  classifyPreviewScope([
    'docs/showcase/assets/sounds/storm.ashfox',
    'package.json',
    'packages/library/sdk/spec/look.ts',
  ]),
  { visual: true },
);

// Phase 1 input-owner table: timings-only diff sets no track and selects no file/track tasks.
for (const file of [
  'scripts/config/ci-test-timings.json',
  'scripts/config/ci-test-volatile.json',
]) {
  const result = classifyStaticTasks([file]);
  assert.deepEqual(result.flags, EMPTY_CI_FLAGS, `${file} sets no track`);
  assert.deepEqual(result.staticTasks, ['commit', 'pr-check'], `${file} selects PR metadata only`);
  assert.equal(result.prettierAll, false);
}

// Engine src + timings file gives exact engine closure without quality self-tests or sound/release.
const engineWithTimings = classifyStaticTasks([
  'packages/engine-core/src/compiler/world/compile.ts',
  'scripts/config/ci-test-timings.json',
]);
assert.deepEqual(engineWithTimings.flags, ENGINE_FULL);
assert.equal(engineWithTimings.prettierAll, false);
const hasAll = (result, list, label) => {
  for (const task of list.split(' '))
    assert.ok(result.staticTasks.includes(task), `${label} includes ${task}`);
};
const hasNone = (result, list, label) => {
  for (const task of list.split(' '))
    assert.ok(!result.staticTasks.includes(task), `${label} skips ${task}`);
};
hasAll(
  engineWithTimings,
  'prettier tsc:main tsc:tests deadcode complexity architecture check zeroLegacy sdkParity sdkParity:test sdkParityEmitted:test doctest doctest:test test:skill commit pr-check',
  'engine closure',
);
hasNone(
  engineWithTimings,
  'docs:build docs:test site:build site:viewer site:studio site:check public:build public:test deadcode:test complexity:test architecture:test manifest manifest:test check:test scriptArch scriptArch:test commit:test prCheck:test ciClassify:test ciShardPlan:test ciTimings:test ciWorkflow:test ciCpuMeter:test previewGate:test previewPublish:test release:validate release:validate:test release:publish:test release:stable:test audit audio-core:test release:sound',
  'engine closure',
);

// PR #1126 engine-core src edit sets site/docs tracks (for parallel test shards) while keeping static fast.
const pr1126 = classifyStaticTasks(['packages/engine-core/src/immutable.ts']);
assert.deepEqual(pr1126.flags, ENGINE_FULL);
assert.equal(pr1126.staticTasks.length, 16);
hasNone(pr1126, 'docs:build docs:test site:build site:viewer site:studio site:check', 'pr1126');

// Leaf engine-core *.test.ts files skip cli/products/site/docs/viewer; shared test fixtures stay fail-closed.
const engineLeafTest = classifyStaticTasks([
  'packages/engine-core/tests/audit/circulation.test.ts',
]);
assert.deepEqual(engineLeafTest.flags, withFlags({ engine: true }));
assert.deepEqual(classifyPreviewScope(['packages/engine-core/tests/audit/circulation.test.ts']), {
  visual: false,
});
hasNone(engineLeafTest, 'doctest doctest:test test:skill complexity', 'engine leaf test');
for (const fixture of [
  'packages/engine-core/tests/project/worldwirefix.ts',
  'packages/engine-core/tests/export/fixture.ts',
  'packages/engine-core/package.json',
]) {
  assert.deepEqual(classifyChangedFiles([fixture]), ENGINE_FULL, `fail-closed: ${fixture}`);
}

// Scoped non-source config and quality gate owners.
const manifestEdit = classifyStaticTasks(['scripts/config/development-manifest.json']);
assert.deepEqual(manifestEdit.flags, EMPTY_CI_FLAGS);
assert.equal(manifestEdit.prettierAll, true);
hasAll(
  manifestEdit,
  'architecture architecture:test manifest manifest:test check check:test scriptArch scriptArch:test deadcode deadcode:test prettier',
  'manifest edit',
);
const schemaEdit = classifyStaticTasks(['scripts/config/development-manifest.schema.json']);
assert.deepEqual(schemaEdit.flags, EMPTY_CI_FLAGS);
assert.equal(schemaEdit.prettierAll, false);
hasAll(schemaEdit, 'manifest architecture check deadcode scriptArch', 'manifest schema');
hasNone(schemaEdit, 'prettier', 'manifest schema');
const starterEdit = classifyStaticTasks(['scripts/release/project/assets.mjs']);
assert.equal(starterEdit.prettierAll, false);
hasAll(starterEdit, 'release:validate architecture', 'release starter');
assert.equal(starterEdit.flags.docs, true);
hasNone(starterEdit, 'prettier', 'release starter');
for (const dir of ['dist', 'build', 'coverage', 'node_modules', '.ashfox']) {
  hasNone(classifyStaticTasks([`apps/cli/${dir}/probe.js`]), 'prettier', dir);
}

// Scan coverage: scripts, landing, showcase, SDK boundaries, and skill docs keep their gates.
const landingScript = classifyStaticTasks(['scripts/landing/viewer.js']);
assert.equal(landingScript.flags.site, true);
hasAll(landingScript, 'architecture deadcode zeroLegacy', 'landing script');
hasAll(classifyStaticTasks(['scripts/docs/build.js']), 'architecture deadcode', 'docs script');
hasAll(
  classifyStaticTasks(['docs/showcase/models/goblin.ashfox']),
  'architecture',
  'showcase asset',
);
hasAll(
  classifyStaticTasks(['packages/library/sdk/three/v185/worldLife.ts']),
  'check architecture deadcode zeroLegacy',
  'three sdk source',
);
const skillOnly = classifyStaticTasks(['docs/skills/ashfox/SKILL.md']);
assert.equal(skillOnly.flags.docs, false);
hasAll(skillOnly, 'doctest doctest:test zeroLegacy test:skill', 'skill-only');

// Helper-only closure: manifest helpers, release helpers, and unitTimings trigger all consumers.
const manifestHelper = classifyStaticTasks(['scripts/quality/manifest/contract.js']);
assert.deepEqual(manifestHelper.flags, EMPTY_CI_FLAGS);
hasAll(
  manifestHelper,
  'manifest manifest:test architecture architecture:test check check:test complexity complexity:test deadcode deadcode:test commit commit:test pr-check prCheck:test release:validate release:validate:test release:publish:test release:stable:test',
  'manifest helper',
);
hasAll(
  classifyStaticTasks(['scripts/release/artifacts.js']),
  'release:validate release:publish:test release:stable:test',
  'release artifacts helper',
);
hasAll(
  classifyStaticTasks(['scripts/release/promote.js']),
  'release:validate release:stable:test',
  'release promote helper',
);
hasAll(
  classifyStaticTasks(['scripts/tests/unitTimings.js']),
  'tests:test ciShardPlan:test ciTimings:test ciWorkflow:test ciClassify:test ciCpuMeter:test manifest:test',
  'unitTimings helper',
);

// Planner changes must also exercise the workflow's delivery-only planning regression.
const plannerOnly = classifyStaticTasks(['scripts/quality/ciShardPlan.mjs']);
assert.deepEqual(plannerOnly.flags, EMPTY_CI_FLAGS);
hasAll(plannerOnly, 'ciShardPlan:test ciWorkflow:test', 'shard planner');

const prettierCfg = classifyStaticTasks(['scripts/config/prettier.config.js']);
assert.deepEqual(prettierCfg.flags, EMPTY_CI_FLAGS);
assert.equal(prettierCfg.prettierAll, true);
assert.ok(
  prettierCfg.staticTasks.includes('prettier') && !prettierCfg.staticTasks.includes('tsc:main'),
);

const testsTsconfig = classifyStaticTasks(['scripts/config/tsconfig.tests.json']);
assert.deepEqual(testsTsconfig.flags, EMPTY_CI_FLAGS);
assert.ok(
  testsTsconfig.staticTasks.includes('tsc:tests') &&
    !testsTsconfig.staticTasks.includes('tsc:main'),
);

const deadcodeTsconfig = classifyStaticTasks(['scripts/config/tsconfig.deadcode.json']);
assert.deepEqual(deadcodeTsconfig.flags, EMPTY_CI_FLAGS);
assert.ok(
  deadcodeTsconfig.staticTasks.includes('deadcode') &&
    !deadcodeTsconfig.staticTasks.includes('tsc:main'),
);

const deadcodeScript = classifyStaticTasks(['scripts/quality/deadcode.js']);
assert.deepEqual(deadcodeScript.flags, EMPTY_CI_FLAGS);
assert.ok(
  deadcodeScript.staticTasks.includes('deadcode') &&
    deadcodeScript.staticTasks.includes('deadcode:test'),
);
assert.ok(
  !deadcodeScript.staticTasks.includes('complexity') &&
    !deadcodeScript.staticTasks.includes('ciWorkflow:test'),
);

const productsScript = classifyStaticTasks(['scripts/quality/products.js']);
assert.deepEqual(productsScript.flags, { ...EMPTY_CI_FLAGS, products: true });

// Every STATIC task has at least one concrete input path that selects it.
const trackProbe = {
  engine: 'packages/engine-core/src/index.ts',
  cli: 'apps/cli/src/main.ts',
  docs: 'docs/index.md',
  site: 'apps/site/scripts/build.mjs',
  sound: 'packages/audio-core/src/index.ts',
};
for (const task of GROUPS.static) {
  const { inputs } = task;
  const sample =
    inputs.files?.[0] ??
    (inputs.prefixes?.[0] ? `${inputs.prefixes[0]}probe.ts` : null) ??
    (inputs.tracks?.[0] ? trackProbe[inputs.tracks[0]] : null) ??
    'packages/engine-core/src/probe.ts';
  const result = classifyStaticTasks([sample]);
  const selected = result.staticTasks === 'all' || result.staticTasks.includes(task.name);
  assert.ok(selected, `STATIC task ${task.name} must be selectable by ${sample}`);
}
