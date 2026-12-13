import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { buildTestClosureIndex, implementation } from './ciTestClosure.mjs';
import { selectStaticTasks, classifyStaticTasks, ALL_CI_FLAGS } from './classifyCiChanges.mjs';

const git = (args, root) =>
  execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 ** 2,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const sha = /^[a-f0-9]{40}$/;

export const revisions = (env, root) => {
  const head = git(['rev-parse', 'HEAD'], root).trim();
  if (env.ASHFOX_CI_HEAD_SHA && head !== env.ASHFOX_CI_HEAD_SHA)
    throw new Error('Stale CI checkout');
  const event = env.GITHUB_EVENT_NAME || 'pull_request';
  const base = env.ASHFOX_CI_BASE_SHA || '';
  const input = { event, head, base, changedFiles: null };
  if (event !== 'pull_request' || !sha.test(base)) return input;
  try {
    // Disabling rename detection gives both names as independent deletion and addition records.
    const raw = git(
      ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, head, '--'],
      root,
    );
    if (raw && (!raw.endsWith('\0') || raw.includes('\uFFFD'))) return input;
    const files = raw.split('\0').filter(Boolean);
    if (files.some((file) => file.trim() !== file || file.includes('\\'))) return input;
    return { ...input, changedFiles: [...new Set(files)].sort() };
  } catch {
    return input;
  }
};

// A repository-wide relocation changes ownership but does not rewrite every
// native fixture. Only elide byte-identical moves on a global fallback.
export const productEdits = (input, fallback, root) => {
  let files = input.changedFiles ?? [];
  if (fallback && files.some((file) => file.endsWith('.ashfox'))) {
    const edited = git(
      [
        'diff',
        '--no-ext-diff',
        '--find-renames=100%',
        '--diff-filter=AMT',
        '--name-only',
        '-z',
        input.base,
        input.head,
        '--',
      ],
      root,
    );
    files = edited.split('\0').filter(Boolean);
  }
  const config = 'docs/showcase/.ashfoxworkspace';
  if (!files.includes(config)) return { files };
  const exists = git(['ls-tree', '--name-only', input.base, '--', config], root).trim();
  return {
    files,
    previous: exists ? git(['show', input.base + ':' + config], root) : undefined,
  };
};

const baseOverlay = ({ changedFiles, base }, root) => {
  const files = changedFiles.filter((f) =>
    /\.(?:[cm]?[jt]sx?|ashfox|ashfoxworkspace|json|glsl)$/.test(f),
  );
  const existing = new Set(git(['ls-tree', '-r', '-z', '--name-only', base], root).split('\0'));
  const overlay = new Map(
    files.map((file) => [
      path.resolve(root, file),
      existing.has(file) ? git(['show', base + ':' + file], root) : null,
    ]),
  );
  return { overlay, repoFiles: [...existing].filter(Boolean) };
};

export const revisionGraphs = (input, root) => {
  const { overlay, repoFiles } = baseOverlay(input, root);
  const head = buildTestClosureIndex(root);
  const indexes = [head];
  indexes.push({
    ...(overlay.size ? buildTestClosureIndex(root, new Map(), overlay) : head),
    overlay,
    repoFiles,
  });
  for (const index of indexes) {
    const unresolved = index.unresolved.values().next().value;
    if (unresolved) throw new Error('Unresolved dependency in ' + unresolved);
  }
  for (const file of input.changedFiles) {
    if (!implementation.test(file)) continue;
    const absolute = path.resolve(root, file);
    const modules = indexes.map((index) => index.graphIndex.modules.get(absolute)).filter(Boolean);
    if (!modules.length || modules.some((module) => module.unknown))
      throw new Error('Unresolved implementation input ' + file);
  }
  return indexes;
};

export const fullScope = (input, reason) => ({
  changedFiles: input.changedFiles,
  flags: { ...ALL_CI_FLAGS },
  staticTasks: 'all',
  prettierAll: true,
  fallback: reason,
  products: null,
});

export const resolveScope = (input, graph, productScope) => {
  const { event } = input;
  const changedFiles = input.changedFiles && [...new Set(input.changedFiles)].sort();
  if (event !== 'pull_request') return { scope: fullScope(input, event) };
  if (!changedFiles) return { scope: fullScope(input, 'missing or incomplete diff') };
  const classified = classifyStaticTasks(changedFiles);
  if (classified.staticTasks === 'all')
    return { scope: fullScope(input, 'global or unknown input') };
  try {
    const { flags } = classified;
    const indexes =
      flags.engine || flags.cli || flags.products || flags.sound ? graph() : undefined;
    const products = flags.products ? productScope(changedFiles, indexes) : null;
    if (products?.reason === 'unprovable-closure') throw new Error('Unresolved product graph');
    if (products) flags.products = products.domains.length > 0;
    // Delivery runs the site route and documentation fence fixtures. Neither
    // consumes the CLI bundle or implementation-only workspace edits.
    if (
      indexes &&
      changedFiles.every((f) => /^(?:apps\/cli|packages\/[^/]+)\/(?:src|tests)\//.test(f))
    ) {
      flags.docs = false;
      flags.site = false;
    }
    classified.staticTasks = selectStaticTasks(changedFiles, flags);
    const reason = changedFiles.length
      ? 'changed inputs and reverse dependencies'
      : 'verified empty diff';
    return {
      scope: { ...classified, products, changedFiles, fallback: null, reason },
      indexes,
    };
  } catch (error) {
    return { scope: fullScope(input, error.message) };
  }
};
