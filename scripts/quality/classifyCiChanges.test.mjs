import assert from 'node:assert/strict';
import {
  ALL_CI_FLAGS,
  EMPTY_CI_FLAGS,
  classifyChangedFiles,
  classifyPreviewScope,
  detectCiChanges,
  formatGithubOutput,
} from './classifyCiChanges.mjs';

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
  'config/development-manifest.json',
  '.github/workflows/ci.yml',
  'scripts/quality/ciTestJob.mjs',
  '.github/actions/setup-workspace/action.yml',
  'packages/internal-contracts/src/index.js',
  'scripts/shared/index.js',
  'scripts/quality/classifyCiChanges.mjs',
  'scripts/quality/ciShardPlan.mjs',
  'scripts/quality/products.js',
  'scripts/quality/gltfGate.js',
  'scripts/quality/deadcode.js',
  'config/eslint.config.js',
  '.github/CONTRIBUTING.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.github/workflows/nightly.yml',
  '.github/release-please/manifest.json',
  'unknown-top-level-file.txt',
]) {
  assert.deepEqual(
    classifyChangedFiles([file]),
    ALL_CI_FLAGS,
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

// Docs-only changes trigger site and docs delivery without engine/cli/sound/products/viewer.
assert.deepEqual(classifyChangedFiles(['docs/architecture/codebase.md']), {
  ...EMPTY_CI_FLAGS,
  site: true,
  docs: true,
});
assert.deepEqual(classifyChangedFiles(['scripts/docs/build.js']), {
  ...EMPTY_CI_FLAGS,
  site: true,
  docs: true,
});

// Site-only and landing-only changes trigger site and viewer without engine/cli/products/sound.
assert.deepEqual(classifyChangedFiles(['apps/site/scripts/build.mjs']), {
  ...EMPTY_CI_FLAGS,
  site: true,
  viewer: true,
});
assert.deepEqual(classifyChangedFiles(['scripts/landing/viewer.js']), {
  ...EMPTY_CI_FLAGS,
  site: true,
  viewer: true,
});
assert.deepEqual(classifyChangedFiles(['assets/brand/logo.svg']), {
  ...EMPTY_CI_FLAGS,
  site: true,
});
assert.deepEqual(classifyChangedFiles(['scripts/public/build.js']), {
  ...EMPTY_CI_FLAGS,
  site: true,
});

// Engine-core and render-core changes trigger site in addition to engine/CLI checks.
assert.deepEqual(classifyChangedFiles(['packages/engine-core/src/compiler/world/compile.ts']), {
  ...EMPTY_CI_FLAGS,
  engine: true,
  cli: true,
  products: true,
  site: true,
  docs: true,
  viewer: true,
});
assert.deepEqual(classifyChangedFiles(['packages/render-core/src/worldRender.ts']), {
  ...EMPTY_CI_FLAGS,
  cli: true,
  site: true,
  docs: true,
  viewer: true,
});

// Sound-specific engine/library/audio changes trigger sound, engine, cli, products, and site.
for (const file of [
  'packages/audio-core/src/index.ts',
  'library/std/sound/hit.ashfox',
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

// Showcase sound changes also trigger docs and viewer (part of showcase/).
assert.deepEqual(classifyChangedFiles(['showcase/assets/sounds/storm.ashfox']), ALL_CI_FLAGS);

// Showcase changes trigger docs as well because showcase.zip is built by scripts/docs/build.js.
assert.deepEqual(classifyChangedFiles(['showcase/models/goblin.ashfox']), {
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
  'library/sdk/three/v185/worldLife.ts',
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
  {
    ...EMPTY_CI_FLAGS,
    cli: true,
    site: true,
    docs: true,
    viewer: true,
  },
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
  { flags: ALL_CI_FLAGS, changedFiles: null },
);
const failed = quiet(() => detectCiChanges(pr, unreadable));
assert.deepEqual(failed.result, { flags: ALL_CI_FLAGS, changedFiles: null });
assert.match(failed.warnings[0], /classification failed \(fatal: bad revision\); running full/);
assert.deepEqual(quiet(() => detectCiChanges({ ...pr, baseSha: '' })).result, {
  flags: ALL_CI_FLAGS,
  changedFiles: null,
});
assert.deepEqual(
  detectCiChanges(pr, () => ['docs/index.md']),
  { flags: { ...EMPTY_CI_FLAGS, site: true, docs: true }, changedFiles: ['docs/index.md'] },
  'a readable docs-only diff scopes to the docs and site tracks',
);
assert.deepEqual(
  detectCiChanges(pr, () => []),
  { flags: ALL_CI_FLAGS, changedFiles: [] },
  'an empty diff runs full',
);
assert.deepEqual(
  detectCiChanges({ ...pr, files: ['packages/render-core/src/a.ts'] }, unreadable),
  {
    flags: { ...EMPTY_CI_FLAGS, cli: true, site: true, docs: true, viewer: true },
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
  'library/std/core/look/presets.ashfox',
  'showcase/assets/worlds/metro_crossing.ashfox',
  'packages/asset-build/src/index.ts',
  'apps/cli/src/observe/operations.ts',
  'packages\\render-core\\src\\worldRender.ts',
]) {
  assert.deepEqual(classifyPreviewScope([file]), { visual: true }, file);
}

for (const file of [
  'packages/audio-core/src/index.ts',
  'library/std/sound/hit.ashfox',
  'packages/engine-core/src/compiler/directory/sound.ts',
  'packages/engine-core/src/project/sound/read.ts',
  'showcase/assets/sounds/storm.ashfox',
  'docs/guides/observe.md',
  'README.md',
  'config/development-manifest.json',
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
    'showcase/assets/sounds/storm.ashfox',
    'package.json',
    'library/sdk/spec/look.ts',
  ]),
  { visual: true },
);
