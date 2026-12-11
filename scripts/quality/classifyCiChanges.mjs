import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
 * Repo-wide inputs: the lockfile, root manifest, base tsconfigs, lint/format config, every
 * `.github/**` file and every quality script feed every job, so any change runs the full suite.
 */
const FULL_FALLBACK_EXACT = new Set(['package.json', 'package-lock.json', 'tsconfig.json']);

const FULL_FALLBACK_PREFIXES = Object.freeze([
  'config/',
  '.github/',
  'packages/internal-contracts/',
  'scripts/quality/',
  'scripts/shared/',
]);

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
  'library/std/sound/',
  'packages/engine-core/src/project/sound/',
]);

const VISUAL_PREFIXES = Object.freeze([
  'packages/render-core/',
  'packages/engine-core/',
  'library/',
  'showcase/',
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
  'library/',
  'docs/',
  'scripts/docs/',
  'showcase/',
  'scripts/release/',
]);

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
        !SOUND_EXACT.has(file) &&
        !matchesPrefix(file, SOUND_PREFIXES) &&
        !file.startsWith('showcase/assets/sounds/') &&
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
  if (SOUND_EXACT.has(file) || matchesPrefix(file, SOUND_PREFIXES)) {
    return { engine: true, cli: true, sound: true, products: true, site: true };
  }
  if (file === 'LICENSE' || file.startsWith('docs/') || file.startsWith('scripts/docs/')) {
    return { site: true };
  }
  if (file.startsWith('apps/site/') || file.startsWith('scripts/landing/')) {
    return { site: true, viewer: true };
  }
  if (file.startsWith('scripts/public/') || file.startsWith('assets/')) {
    return { site: true };
  }
  if (file.startsWith('packages/render-core/')) {
    return { cli: true, site: true, viewer: true };
  }
  if (file.startsWith('packages/engine-core/') || file.startsWith('library/')) {
    return { engine: true, cli: true, products: true, site: true, viewer: true };
  }
  if (file.startsWith('showcase/assets/sounds/')) {
    return {
      engine: true,
      cli: true,
      sound: true,
      products: true,
      site: true,
      viewer: true,
    };
  }
  if (file.startsWith('showcase/')) {
    return { engine: true, cli: true, products: true, site: true, viewer: true };
  }
  if (file.startsWith('packages/asset-build/')) {
    return { engine: true, cli: true, sound: true, products: true, site: true };
  }
  if (file.startsWith('apps/cli/')) {
    return { cli: true, sound: true, products: true, site: true };
  }
  if (file.startsWith('scripts/release/sound')) {
    return { cli: true, sound: true, site: true };
  }
  if (file.startsWith('scripts/release/')) {
    return { cli: true, site: true };
  }
  if (file.startsWith('scripts/skill/') || file.startsWith('skills/')) {
    return { cli: true, site: true };
  }
  // Preview script tests run in the unconditional static job.
  if (file.startsWith('scripts/preview/')) return EMPTY_CI_FLAGS;
  if (file.startsWith('scripts/tests/')) {
    return { engine: true, cli: true };
  }
  return ALL_CI_FLAGS;
};

const classifyNormalizedFiles = (normalized) => {
  if (normalized.length === 0) return { ...ALL_CI_FLAGS };

  const result = { ...EMPTY_CI_FLAGS };
  for (const file of normalized) {
    const patch = classifySingleFile(file);
    if (patch === ALL_CI_FLAGS) return { ...ALL_CI_FLAGS };
    applyFlags(result, patch);
    if (file === 'LICENSE' || matchesPrefix(file, DOCS_DELIVERY_PREFIXES)) result.docs = true;
  }
  return result;
};

export const classifyChangedFiles = (files, { eventName = 'pull_request' } = {}) =>
  eventName !== 'pull_request' || !Array.isArray(files)
    ? { ...ALL_CI_FLAGS }
    : classifyNormalizedFiles(normalizeFiles(files));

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
  const output = execFileSync('git', ['diff', '--name-only', '--no-renames', `${baseSha}...HEAD`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
};

/**
 * Fail closed: a missing base, an unreadable diff or any classification error runs the full
 * suite on every track. A null changed-file list distinguishes failure from an empty diff.
 */
export const detectCiChanges = (options, readDiff = readDiffFiles) => {
  if (options.eventName !== 'pull_request') {
    return { flags: { ...ALL_CI_FLAGS }, changedFiles: null };
  }
  try {
    const changedFiles = normalizeFiles(
      options.files !== null ? options.files : readDiff(options.baseSha),
    );
    return { flags: classifyNormalizedFiles(changedFiles), changedFiles };
  } catch (error) {
    console.warn(`::warning::CI change classification failed (${error.message}); running full`);
    return { flags: { ...ALL_CI_FLAGS }, changedFiles: null };
  }
};

const main = () => {
  const options = parseArgs(process.argv.slice(2), process.env);
  const { flags, changedFiles } = detectCiChanges(options);
  const formatted = `${formatGithubOutput(flags)}changed_files=${JSON.stringify(changedFiles)}\n`;
  if (options.githubOutput) {
    appendFileSync(options.githubOutput, formatted, 'utf8');
  }
  const summary = FLAG_ORDER.map((key) => `${key}=${flags[key]}`).join(' ');
  console.log(`Detected CI flags: ${summary}`);
};

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) main();
