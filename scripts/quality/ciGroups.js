const w = (s) => s.split(' ');
const PRETTIER_ARGS = Object.freeze(
  w(
    '--config scripts/config/prettier.config.js --ignore-path scripts/config/.prettierignore --check {apps,packages,scripts}/**/*.{ts,tsx,js,mjs,cjs}',
  ),
);
// Keep executable paths literal so the deadcode gate can discover runner entrypoints.
const node = (name, file, extra = {}) => ({ name, cmd: process.execPath, args: [file], ...extra });
const bin = (name, tool, args) => ({
  name,
  cmd: process.execPath,
  bin: tool,
  args: [...args],
});

const BASE_GROUPS = Object.freeze({
  quality: [
    bin('prettier', 'prettier/bin/prettier.cjs', PRETTIER_ARGS),
    node('tsc:build', 'scripts/quality/ciTypes.mjs'),
    node('doctest', 'scripts/quality/doctest.js'),
    node('doctest:test', 'scripts/quality/doctest.test.js'),
    node('tests:test', 'scripts/tests/test.js'),
    node('complexity', 'scripts/quality/complexity.js'),
    node('complexity:test', 'scripts/quality/complexity.test.js'),
    node('architecture', 'scripts/quality/architecture.js'),
    node('dogfood:test', 'scripts/quality/dogfood.test.js'),
    node('architecture:test', 'scripts/quality/architecture.test.js'),
    node('manifest', 'scripts/quality/manifest/index.js'),
    node('manifest:test', 'scripts/quality/manifest/test.js'),
    node('check', 'scripts/quality/check.js'),
    node('vocabulary:test', 'scripts/quality/vocabulary.test.js'),
    node('check:test', 'scripts/quality/check.test.js'),
    node('scriptArch', 'scripts/quality/scriptArchitecture.js'),
    node('scriptArch:test', 'scripts/quality/scriptArchitecture.test.js'),
    node('commit', 'scripts/quality/commitConvention.js'),
    node('commit:test', 'scripts/quality/commitConvention.test.js'),
    node('ciInventory:test', 'scripts/quality/ciInventory.test.mjs'),
    node('previewGate:test', 'scripts/preview/prPreviewGate.test.mjs'),
    node('previewPublish:test', 'scripts/preview/prPreviewPublish.test.mjs'),
    node('ciProjects:test', 'scripts/quality/ciProjects.test.mjs'),
    node('ciTiers:test', 'scripts/quality/ciTiers.test.mjs'),
    node('ciWorkflow:test', 'scripts/quality/ciWorkflow.test.mjs'),
    node('ciCpuMeter:test', 'scripts/quality/ciCpuMeter.test.mjs'),
    node('zeroLegacy', 'scripts/quality/zeroLegacy.js'),
    node('zeroLegacy:test', 'scripts/quality/zeroLegacy.test.js'),
    node('sdkParity', 'scripts/quality/sdkParity.js'),
    node('sdkParity:test', 'scripts/quality/sdkParity.test.js'),
    node('sdkParityEmitted:test', 'scripts/quality/sdkParityEmitted.test.js'),
  ],
  deadcode: [
    node('deadcode', 'scripts/quality/deadcode.js'),
    node('deadcode:test', 'scripts/quality/deadcode.test.js'),
  ],
  release: [
    node('release:validate', 'scripts/release/validate.js'),
    node('release:validate:test', 'scripts/release/validate.test.js'),
    node('release:publish:test', 'scripts/release/publish.test.js'),
    node('release:stable:test', 'scripts/release/stable.test.js'),
  ],
});

const DOCS_BUILD_TASK = node('docs:build', 'scripts/docs/build.js', {});

const SITE_CHECKS = [
  node('site:tests', 'apps/site/scripts/runTests.mjs'),
  node('public:build', 'scripts/public/build.js'),
  node('public:test', 'scripts/public/test.js', { needs: ['public:build'] }),
].map((task) => ({ ...task, needs: ['site:build', ...(task.needs ?? [])] }));

const SITE = Object.freeze([
  DOCS_BUILD_TASK,
  node('site:build', 'apps/site/scripts/build.mjs', { needs: ['docs:build'] }),
  ...SITE_CHECKS,
]);

const DOCS = Object.freeze([
  DOCS_BUILD_TASK,
  node('docs:test', 'scripts/docs/test.js', { needs: ['docs:build'] }),
]);

const STATIC = Object.freeze([
  ...BASE_GROUPS.deadcode,
  ...BASE_GROUPS.quality,
  node('audit', 'scripts/quality/audit.js'),
  ...BASE_GROUPS.release,
  node('test:skill', 'scripts/skill/test.js'),
  node('audio-core:test', 'packages/audio-core/run.js', {}),
  node('release:sound', 'scripts/release/sound.js', {}),
]);

const GROUPS = Object.freeze({ ...BASE_GROUPS, static: STATIC, site: SITE, docs: DOCS });

module.exports = Object.freeze({ GROUPS });
