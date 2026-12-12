import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

export const EMPTY_CI_FLAGS = Object.freeze({
  engine: false,
  cli: false,
  sound: false,
  products: false,
  site: false,
  docs: false,
  viewer: false,
});

const FLAG_ORDER = Object.freeze(Object.keys(ALL_CI_FLAGS));

/**
 * Repo-wide inputs: root manifests, base tsconfigs, every `.github/**` file, shared script
 * helpers, and internal contracts feed every job, so any change runs the full suite.
 */
const FULL_FALLBACK_EXACT = new Set(['package.json', 'package-lock.json', 'tsconfig.json']);

const FULL_FALLBACK_PREFIXES = Object.freeze([
  '.github/',
  'packages/internal-contracts/',
  'scripts/shared/',
]);

/** Input-owner table for non-source config and quality files (anything unlisted falls back full). */
const PLANNER_ONLY_FILES = new Set([
  'scripts/config/ci-test-timings.json',
  'scripts/config/ci-test-volatile.json',
]);

const PRODUCTS_QUALITY_FILES = new Set([
  'scripts/quality/products.js',
  'scripts/quality/products.test.js',
  'scripts/quality/productSubset.js',
  'scripts/quality/gltfGate.js',
  'scripts/quality/moduleGraph.js',
  'scripts/tests/tsRegister.js',
  'scripts/tests/discovery.js',
  'scripts/quality/domainEntries.test.js',
  'scripts/quality/oracleCacheSeed.js',
  'scripts/quality/oracleCacheSeed.test.js',
]);

const KNOWN_SCOPED_FILES = new Set([
  ...PLANNER_ONLY_FILES,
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
  if (file.startsWith('scripts/tests/')) return { engine: true, cli: true };
  return ALL_CI_FLAGS;
};

// The product oracle uses the same owner decision when no closure matches a changed path.
export const isProductInput = (file) => Boolean(classifySingleFile(file).products);

const matchesTaskInputs = (task, normalized, flags) => {
  const { inputs } = task;
  if (inputs.alwaysOnPr) return true;
  if ((inputs.tracks ?? []).some((track) => Boolean(flags[track]))) return true;
  const files = inputs.files ?? [];
  const prefixes = inputs.prefixes ?? [];
  if (normalized.some((file) => files.includes(file) || matchesPrefix(file, prefixes))) return true;
  return (inputs.patterns ?? []).some((pattern) => normalized.some((file) => pattern.test(file)));
};

const classifyNormalized = (normalized) => {
  if (normalized.length === 0) {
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
      !isEngineLeafTest(file) &&
      (file === 'LICENSE' || matchesPrefix(file, DOCS_DELIVERY_PREFIXES))
    ) {
      flags.docs = true;
    }
  }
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
  // Prettier's exact inputs change its configuration, so they require full formatting.
  const prettierAll = normalized.some((file) => byName.get('prettier').inputs.files.includes(file));
  return { flags, staticTasks, prettierAll };
};

export const classifyStaticTasks = (files, { eventName = 'pull_request' } = {}) =>
  eventName !== 'pull_request' || !Array.isArray(files)
    ? { flags: { ...ALL_CI_FLAGS }, staticTasks: 'all', prettierAll: true }
    : classifyNormalized(normalizeFiles(files));

export const classifyChangedFiles = (files, options = {}) =>
  classifyStaticTasks(files, options).flags;

export const formatGithubOutput = (flags) =>
  `${FLAG_ORDER.map((key) => `${key}=${Boolean(flags[key])}`).join('\n')}\n`;

const parseArgs = (argv, env) => {
  const options = {
    eventName: env.GITHUB_EVENT_NAME || 'pull_request',
    baseSha: '',
    githubOutput: env.GITHUB_OUTPUT || '',
    files: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event') options.eventName = argv[++i] ?? '';
    else if (arg === '--base') options.baseSha = argv[++i] ?? '';
    else if (arg === '--github-output') options.githubOutput = argv[++i] ?? '';
    else if (arg === '--files') {
      const value = argv[++i] ?? '';
      options.files = value ? value.split(',').filter(Boolean) : [];
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return options;
};

/** Changed paths of the PR head against its base; throws when the base diff cannot be read. */
const readDiffFiles = (baseSha) => {
  if (!baseSha) throw new Error('no PR base sha');
  const output = execFileSync(
    'git',
    ['diff', '--name-only', '-z', '--no-renames', `${baseSha}...HEAD`],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return output.split('\0').filter(Boolean);
};

/**
 * Fail closed: a missing base, an unreadable diff or any classification error runs the full
 * suite on every track. A null changed-file list distinguishes failure from an empty diff.
 */
export const detectCiChanges = (
  options,
  readDiff = readDiffFiles,
  productScope = (files) => require('./products.js').affectedProducts(files),
) => {
  if (options.eventName !== 'pull_request') {
    return {
      flags: { ...ALL_CI_FLAGS },
      changedFiles: null,
      staticTasks: 'all',
      prettierAll: true,
    };
  }
  try {
    const changedFiles = normalizeFiles(
      options.files !== null ? options.files : readDiff(options.baseSha),
    );
    const { flags, staticTasks, prettierAll } = classifyNormalized(changedFiles);
    // Path ownership can prove a hit, but only the oracle's own dependency
    // graph can prove a miss for code outside direct product roots.
    if (!flags.products && changedFiles.some((file) => /\.[cm]?[jt]sx?$/u.test(file))) {
      const scope = productScope(changedFiles);
      if (scope.full)
        return {
          flags: { ...ALL_CI_FLAGS },
          changedFiles: null,
          staticTasks: 'all',
          prettierAll: true,
        };
      flags.products = scope.domains.length > 0;
    }
    return { flags, changedFiles, staticTasks, prettierAll };
  } catch (error) {
    console.warn(`::warning::CI change classification failed (${error.message}); running full`);
    return {
      flags: { ...ALL_CI_FLAGS },
      changedFiles: null,
      staticTasks: 'all',
      prettierAll: true,
    };
  }
};

const main = () => {
  const options = parseArgs(process.argv.slice(2), process.env);
  const { flags, changedFiles, staticTasks, prettierAll } = detectCiChanges(options);
  const serializedTasks = staticTasks === 'all' ? 'all' : JSON.stringify(staticTasks);
  const formatted =
    `${formatGithubOutput(flags)}` +
    `changed_files=${JSON.stringify(changedFiles)}\n` +
    `static_tasks=${serializedTasks}\n` +
    `prettier_all=${Boolean(prettierAll)}\n`;
  if (options.githubOutput) {
    appendFileSync(options.githubOutput, formatted, 'utf8');
  }
  const summary = FLAG_ORDER.map((key) => `${key}=${flags[key]}`).join(' ');
  const taskSummary = staticTasks === 'all' ? 'all' : `${staticTasks.length} tasks`;
  console.log(`Detected CI flags: ${summary} (static_tasks=${taskSummary})`);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) queueMicrotask(main);
