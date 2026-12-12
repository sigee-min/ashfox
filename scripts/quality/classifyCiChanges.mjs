import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { GROUPS } = require('./runParallelChecks.js');

export const ALL_CI_FLAGS = Object.freeze({
  engine: true,
  cli: true,
  sound: true,
  products: true,
  site: true,
  docs: true,
  viewer: true,
});

const EMPTY_CI_FLAGS = Object.freeze({
  engine: false,
  cli: false,
  sound: false,
  products: false,
  site: false,
  docs: false,
  viewer: false,
});

/**
 * Repo-wide inputs: root manifests, base tsconfigs, every `.github/**` file, shared script
 * helpers, and internal contracts feed every job, so any change runs the full suite.
 */
const FULL_FALLBACK_EXACT = new Set(['package.json', 'package-lock.json', 'tsconfig.json']);

const FULL_FALLBACK_PREFIXES = Object.freeze([
  '.github/',
  'scripts/config/',
  'scripts/tests/',
  'packages/asset-build/src/entries/',
  'packages/asset-build/src/node/domainEntries.ts',
  'scripts/quality/ci',
  'scripts/quality/module',
  'scripts/quality/classifyCiChanges',
  'scripts/quality/runParallelChecks',
  'scripts/quality/taskTelemetry',
  'scripts/quality/manifest/',
  'packages/engine-core/tests/support/',
  'apps/cli/tests/integration/support/',
  'packages/internal-contracts/',
  'scripts/shared/',
]);

/** Input-owner table for non-source config and quality files (anything unlisted falls back full). */
const PRODUCTS_QUALITY_FILES = new Set([
  'scripts/quality/products.js',
  'scripts/quality/products.test.js',
  'scripts/quality/productSubset.js',
  'scripts/quality/productSlice.js',
  'scripts/quality/gltfGate.js',
  'scripts/quality/moduleGraph.js',
  'scripts/tests/tsRegister.js',
  'scripts/tests/discovery.js',
  'scripts/quality/domainEntries.test.js',
  'scripts/quality/oracleCacheSeed.js',
  'scripts/quality/oracleCacheSeed.test.js',
]);

const KNOWN_SCOPED_FILES = new Set([
  ...GROUPS.static
    .flatMap((task) => task.inputs.files ?? [])
    .filter((file) => file.startsWith('scripts/config/') || file.startsWith('scripts/quality/')),
]);

const KNOWN_QUALITY_PREFIXES = Object.freeze(['scripts/quality/manifest/']);

const META_EXACT = new Set([
  'README.md',
  'CHANGELOG.md',
  'AGENTS.md',
  '.gitignore',
  '.gitattributes',
  '.git-blame-ignore-revs',
]);

const META_PREFIXES = Object.freeze(['.agents/']);

const SOUND_EXACT = new Set(['packages/engine-core/src/compiler/directory/sound.ts']);

const SOUND_PREFIXES = Object.freeze([
  'packages/audio-core/',
  'packages/library/std/sound/',
  'packages/engine-core/src/project/sound/',
]);

const VISUAL_PREFIXES = Object.freeze([
  'packages/render-core/',
  'packages/engine-core/',
  'packages/library/',
  'docs/showcase/',
  'packages/asset-build/',
  'apps/cli/src/observe/',
]);

// Docs delivery packages the CLI and showcase; this is the input closure, including
// all workspaces and embedded sources that can change the bundled CLI.
const DOCS_DELIVERY_PREFIXES = Object.freeze([
  'apps/cli/',
  'packages/engine-core/',
  'packages/render-core/',
  'packages/asset-build/',
  'packages/audio-core/',
  'packages/library/',
  'docs/',
  'scripts/docs/',
  'docs/showcase/',
  'scripts/release/',
]);

// Leaf engine-core *.test.ts files are never bundled into the CLI, site, or docs delivery;
// non-test fixtures under packages/engine-core/tests/ (e.g. worldwirefix.ts, export/fixture.ts)
// stay fail-closed under the packages/engine-core/ prefix.
const ENGINE_LEAF_TEST_RE = /^packages\/engine-core\/tests\/.+\.test\.ts$/u;

const isEngineLeafTest = (file) => ENGINE_LEAF_TEST_RE.test(file);

const matchesPrefix = (file, prefixes) => prefixes.some((prefix) => file.startsWith(prefix));

const isFullFallback = (file) =>
  FULL_FALLBACK_EXACT.has(file) ||
  /^(?:apps|packages)\/[^/]+\/(?:package\.json|run\.js|tsconfig.*\.json)$/.test(file) ||
  /^tsconfig\.[^/]+\.json$/u.test(file) ||
  matchesPrefix(file, FULL_FALLBACK_PREFIXES);

const isMetaOnly = (file) => META_EXACT.has(file) || matchesPrefix(file, META_PREFIXES);

const normalizeFiles = (files) =>
  files
    .map((entry) =>
      String(entry ?? '')
        .replace(/\\/g, '/')
        .trim(),
    )
    .filter(Boolean);

export const classifyPreviewScope = (files) => ({
  visual:
    Array.isArray(files) &&
    normalizeFiles(files).some(
      (file) =>
        !isMetaOnly(file) &&
        !isFullFallback(file) &&
        !isEngineLeafTest(file) &&
        !SOUND_EXACT.has(file) &&
        !matchesPrefix(file, SOUND_PREFIXES) &&
        !file.startsWith('docs/showcase/assets/sounds/') &&
        matchesPrefix(file, VISUAL_PREFIXES),
    ),
});

const applyFlags = (target, patch) => {
  for (const [key, value] of Object.entries(patch)) {
    if (value) target[key] = true;
  }
};

const classifySingleFile = (file) => {
  if (isFullFallback(file)) return ALL_CI_FLAGS;
  if (/^apps\/cli\/tests\//.test(file)) return { cli: true };
  if (/^packages\/audio-core\/tests\//.test(file)) return { sound: true };
  if (isMetaOnly(file)) return EMPTY_CI_FLAGS;
  if (PRODUCTS_QUALITY_FILES.has(file)) {
    return file.startsWith('scripts/tests/')
      ? { engine: true, cli: true, products: true }
      : { products: true };
  }
  if (KNOWN_SCOPED_FILES.has(file) || matchesPrefix(file, KNOWN_QUALITY_PREFIXES)) {
    return EMPTY_CI_FLAGS;
  }
  if (SOUND_EXACT.has(file) || matchesPrefix(file, SOUND_PREFIXES)) {
    return { engine: true, cli: true, sound: true, products: true, site: true };
  }
  if (
    file === 'LICENSE' ||
    (file.startsWith('docs/') && !matchesPrefix(file, ['docs/showcase/', 'docs/skills/'])) ||
    file.startsWith('scripts/docs/')
  ) {
    return { site: true };
  }
  if (file.startsWith('apps/site/') || file.startsWith('scripts/landing/')) {
    return { products: true, site: true, viewer: true };
  }
  if (file.startsWith('scripts/public/')) {
    return { site: true };
  }
  if (file.startsWith('packages/render-core/')) {
    return { products: true, cli: true, site: true, viewer: true };
  }
  if (isEngineLeafTest(file)) {
    return { engine: true };
  }
  if (file.startsWith('packages/engine-core/') || file.startsWith('packages/library/')) {
    return { engine: true, cli: true, products: true, site: true, viewer: true };
  }
  if (file.startsWith('docs/showcase/assets/sounds/')) {
    return { engine: true, cli: true, sound: true, products: true, site: true, viewer: true };
  }
  if (file.startsWith('docs/showcase/')) {
    return { engine: true, cli: true, products: true, site: true, viewer: true };
  }
  if (file.startsWith('packages/asset-build/')) {
    return { engine: true, cli: true, sound: true, products: true, site: true };
  }
  if (file.startsWith('apps/cli/')) {
    return { cli: true, sound: true, products: true, site: true };
  }
  if (file.startsWith('scripts/release/sound')) {
    return { products: true, cli: true, sound: true, site: true };
  }
  if (file.startsWith('scripts/release/')) {
    return { products: true, cli: true, site: true };
  }
  if (file.startsWith('scripts/skill/') || file.startsWith('docs/skills/')) {
    return { cli: true, site: true };
  }
  if (file.startsWith('scripts/preview/')) return EMPTY_CI_FLAGS;
  return ALL_CI_FLAGS;
};

// The product oracle uses the same owner decision when no closure matches a changed path.
export const isProductInput = (file) =>
  !/^packages\/(?:engine-core|audio-core|asset-build)\/src\/.+\.tsx?$/.test(file) &&
  Boolean(classifySingleFile(file).products);

const matchesTaskInputs = (task, normalized, flags) => {
  const { inputs } = task;
  if (inputs.alwaysOnPr) return true;
  if ((inputs.tracks ?? []).some((track) => Boolean(flags[track]))) return true;
  const files = inputs.files ?? [];
  const prefixes = inputs.prefixes ?? [];
  if (normalized.some((file) => files.includes(file) || matchesPrefix(file, prefixes))) return true;
  return (inputs.patterns ?? []).some((pattern) => normalized.some((file) => pattern.test(file)));
};

export const selectStaticTasks = (normalized, flags) => {
  const byName = new Map(GROUPS.static.map((task) => [task.name, task]));
  const selected = new Set(
    GROUPS.static
      .filter((task) => matchesTaskInputs(task, normalized, flags))
      .map((task) => task.name),
  );
  for (const name of selected) {
    for (const need of byName.get(name)?.needs ?? []) selected.add(need);
  }
  const staticTasks = GROUPS.static
    .filter((task) => selected.has(task.name))
    .map((task) => task.name);
  return staticTasks;
};
const classifyNormalized = (normalized) => {
  if (normalized.some((file) => !file)) {
    return { flags: { ...ALL_CI_FLAGS }, staticTasks: 'all', prettierAll: true };
  }
  const flags = { ...EMPTY_CI_FLAGS };
  for (const file of normalized) {
    const patch = classifySingleFile(file);
    if (patch === ALL_CI_FLAGS) {
      return { flags: { ...ALL_CI_FLAGS }, staticTasks: 'all', prettierAll: true };
    }
    applyFlags(flags, patch);
    if (
      !file.includes('/tests/') &&
      !file.startsWith('docs/skills/') &&
      (file === 'LICENSE' || matchesPrefix(file, DOCS_DELIVERY_PREFIXES))
    ) {
      flags.docs = true;
    }
  }
  const byName = new Map(GROUPS.static.map((task) => [task.name, task]));
  const staticTasks = selectStaticTasks(normalized, flags);
  // Prettier's exact inputs change its configuration, so they require full formatting.
  const prettierAll = normalized.some((file) => byName.get('prettier').inputs.files.includes(file));
  return { flags, staticTasks, prettierAll };
};

export const classifyStaticTasks = (files, { eventName = 'pull_request' } = {}) =>
  eventName !== 'pull_request' || !Array.isArray(files)
    ? { flags: { ...ALL_CI_FLAGS }, staticTasks: 'all', prettierAll: true }
    : classifyNormalized([...new Set(files)].sort());

export const classifyChangedFiles = (files, options = {}) =>
  classifyStaticTasks(files, options).flags;
