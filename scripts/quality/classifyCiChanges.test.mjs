import assert from 'node:assert/strict';
import { classifyPreviewScope, ALL_CI_FLAGS } from './classifyCiChanges.mjs';
import { resolveScope } from './ciRevisions.mjs';
const input = { event: 'pull_request' };
const graph = () => [{ cliFiles: new Set() }];
const classify = (changedFiles, products = () => ({ domains: ['models'] })) =>
  resolveScope({ ...input, changedFiles }, graph, products).scope;
for (const file of [
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  '.github/workflows/ci.yml',
  'scripts/config/development-manifest.json',
  'scripts/quality/ciPlan.mjs',
  'scripts/tests/unitTimings.js',
  'unknown.xyz',
  'packages/engine-core/src/index.ts',
  'packages/engine-core/src/exports/model.ts',
  'packages/engine-core/package-lock.json',
  'packages/engine-core/tests/support/common.ts',
]) {
  const scope = classify([file]);
  assert.deepEqual(scope.flags, ALL_CI_FLAGS, file);
  assert.equal(scope.staticTasks, 'all');
  assert.ok(scope.fallback);
}
for (const event of ['push', 'schedule'])
  assert.deepEqual(resolveScope({ event, changedFiles: [] }).scope.flags, ALL_CI_FLAGS);
assert.ok(classify(null).fallback);
assert.equal(classify([]).reason, 'verified empty diff');
assert.deepEqual(classify(['AGENTS.md']).staticTasks, ['commit', 'pr-check']);
const leaf = 'packages/engine-core/src/user/new.ts';
const custom = 'docs/showcase/assets/models/custom.ashfox';
assert.equal(classify([leaf], () => ({ domains: [] })).flags.products, false);
assert.equal(classify([custom]).flags.products, true);
assert.deepEqual(classify([custom, leaf]), classify([leaf, custom, leaf]));
assert.equal(classify(['apps/cli/tests/integration/new.test.ts']).flags.products, false);
assert.ok(
  classify([leaf], () => {
    throw new Error('broken');
  }).fallback,
);
assert.equal(
  classify(['apps/cli/tests/integration/new.test.ts']).staticTasks.includes('test:skill'),
  false,
);
assert.ok(classify(['docs/skills/ashfox/SKILL.md']).staticTasks.includes('test:skill'));
for (const file of [
  'packages/library/sdk/spec/vfx.ts',
  'packages/engine-core/src/sdk/library.ts',
]) {
  const tasks = classify([file]).staticTasks;
  assert.deepEqual(
    tasks.filter((id) => id.startsWith('sdkParity')),
    ['sdkParity', 'sdkParity:test', 'sdkParityEmitted:test'],
  );
}
assert.ok(classify(['scripts/preview/prPreviewGate.mjs']).staticTasks.includes('previewGate:test'));
for (const file of [
  'packages/render-core/src/worldRender.ts',
  'packages/engine-core/src/compiler/world/compile.ts',
  'packages/engine-core/src/exports/model.ts',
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
