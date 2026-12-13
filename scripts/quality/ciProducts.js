'use strict';
const { isDeepStrictEqual } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  buildDomainClosures,
  selectProductScope,
  allEntries,
  buildEntryLookup,
  traceEntryPaths,
  sourceMetadata,
  snapshotPathToRepo,
} = require('./productSubset');
const { hashDomainClosures } = require('./oracleCacheSeed');
const {
  DOMAIN_NAME_TO_KIND,
  resolveDomainBuildEntry,
} = require('@ashfox/asset-build/entries/table');
const ROOT = path.resolve(__dirname, '../..');
const TOOLCHAIN = 'ashfox-product-oracle:3';
const WORKSPACE = 'docs/showcase/.ashfoxworkspace';

const readProductSnapshot = () => {
  const { readSnapshot } = require(resolveDomainBuildEntry('pack'));
  return readSnapshot(path.join(ROOT, WORKSPACE));
};

// A historical workspace may predate the current schema. Only its validation
// diagnostics make the comparison unavailable. Head errors must still surface.
const readBaseWorkspace = (source) => {
  const {
    readDirectoryWorkspace,
    SpriteInputError,
  } = require('@ashfox/engine-core/exports/nonWorld');
  try {
    return readDirectoryWorkspace(source);
  } catch (error) {
    if (error instanceof SpriteInputError && error.detail?.code === 'workspace.config') return null;
    throw error;
  }
};

const previousSnapshot = (snapshot, overlay) => {
  const files = new Map(snapshot.files.map((file) => [file.path, file]));
  for (const [absolute, source] of overlay) {
    const rel = path.relative(ROOT, absolute).replaceAll(path.sep, '/');
    if (!rel.endsWith('.ashfox') || !/^(docs\/showcase|packages\/library\/std)\//.test(rel))
      continue;
    const logical = rel.startsWith('packages/library/std/')
      ? rel.slice('packages/'.length)
      : rel.slice('docs/showcase/'.length);
    if (source === null) files.delete(logical);
    else files.set(logical, { path: logical, source });
  }
  const previous = overlay.get(path.join(ROOT, WORKSPACE));
  const configuration = previous ?? snapshot.configuration;
  const config = previous == null ? snapshot.config : readBaseWorkspace(previous);
  if (!config) return null;
  return {
    ...snapshot,
    configuration,
    config,
    files: [...files.values()],
  };
};

const bundleKind = (scope, closures) => {
  const domains = scope.domains.filter((domain) => domain !== 'std');
  const [worldEntry] = DOMAIN_ENGINE_ENTRIES.worlds;
  if (
    domains.includes('worlds') ||
    scope.packs.some((name) => closures.packs[name].fileSet.has(worldEntry))
  )
    return 'world';
  return domains.length === 1 ? DOMAIN_NAME_TO_KIND[domains[0]] : 'pack';
};

const unionProducts = (head, base, closures) => {
  if (head.reason === 'unprovable-closure' || base.reason === 'unprovable-closure')
    throw new Error('Unresolved product graph');
  const domains = DOMAINS.filter(
    (domain) => head.domains.includes(domain) || base.domains.includes(domain),
  );
  const available = Object.keys(closures.packs);
  const packs = available
    .filter((name) => head.packs.includes(name) || base.packs.includes(name))
    .sort();
  return {
    domains,
    packs,
    reason: 'base and head closures',
    full: domains.length === DOMAINS.length && packs.length === available.length,
  };
};

// Expand native edits for test readers using the same source resolver as the
// oracle. An entry in either revision may import a changed module indirectly.
const fixtureConsumers = (snapshot, changed) => {
  if (!changed?.some((file) => file.endsWith('.ashfox'))) return [];
  const inputs = new Set(changed);
  const meta = sourceMetadata(snapshot);
  const { joinPackagePath } = require('@ashfox/engine-core/exports/nonWorld');
  const files = [];
  for (const seed of allEntries(snapshot.config)) {
    const closure = traceEntryPaths(snapshot.config, meta, [seed]);
    if ([...closure].some((file) => inputs.has(snapshotPathToRepo(file))))
      files.push(snapshotPathToRepo(joinPackagePath(seed.pkg.root, seed.entry.path)));
  }
  return files;
};

const productInputs = (indexes, snapshot = readProductSnapshot()) => {
  const [head, base] = indexes ?? [];
  const closures = buildDomainClosures({ root: ROOT, snapshot, runtime: head?.graphIndex.runtime });
  const keys = hashDomainClosures(closures, SHOWCASE_DOMAINS, TOOLCHAIN, ROOT);
  return (changed) => {
    const fixtures = new Set(fixtureConsumers(snapshot, changed));
    const result = (scope) => ({
      ...scope,
      kind: bundleKind(scope, closures),
      keys,
      fixtures: [...fixtures].sort(),
    });
    const current = selectProductScope(changed, closures);
    let scope = current;
    if (
      base &&
      (!current.full || fixtures.size || changed?.some((file) => file.endsWith('.ashfox')))
    ) {
      const old = previousSnapshot(snapshot, base.overlay);
      if (!old) return result(selectProductScope(null, closures));
      for (const file of fixtureConsumers(old, changed)) fixtures.add(file);
      const previous = buildDomainClosures({
        root: ROOT,
        snapshot: old,
        runtime: base.graphIndex.runtime,
        repoFiles: base.repoFiles,
      });
      scope = unionProducts(current, selectProductScope(changed, previous), closures);
    }

    return result(scope);
  };
};

// Use one real, exported entry per domain plus every edited source consumer.
const representatives = [
  'tideline_heron',
  'wayfinder_dial',
  'firefly_spiral',
  'leaf_steps',
  'kiln_hall',
  'dawn_salt_flats',
];
const configurationChanges = (snapshot, base) => {
  const { config } = snapshot;
  const diff = (list, old) =>
    list.filter(
      (item) =>
        !isDeepStrictEqual(
          item,
          old?.find((candidate) => candidate.name === item.name),
        ),
    );
  const exports = diff(config.exports, base.exports);
  const lookup = buildEntryLookup(
    config,
    snapshot.files,
    require('@ashfox/engine-core/exports/nonWorld'),
  );
  const entries = new Set(
    exports.map((exp) => lookup.get(exp.entry.packageName + ':' + exp.entry.entryName)?.entry),
  );
  for (const pkg of config.packages) {
    const prior = base.packages?.find((candidate) => candidate.name === pkg.name);
    const { entries: current, ...rest } = pkg.manifest;
    const { entries: old, ...before } = prior?.manifest ?? {};
    const changed =
      prior?.root !== pkg.root || !isDeepStrictEqual(rest, before) ? current : diff(current, old);
    for (const entry of changed) entries.add(entry);
  }
  return { entries, packs: new Set(diff(config.packs ?? [], base.packs).map((pack) => pack.name)) };
};

const standardProducts = (scope, changed = [], snapshot = readProductSnapshot(), previous) => {
  const {
    joinPackagePath,
    readDirectoryWorkspace,
  } = require('@ashfox/engine-core/exports/nonWorld');
  const workspaceChanged = changed.includes(WORKSPACE);
  if (workspaceChanged) readDirectoryWorkspace(snapshot.configuration);
  const base = workspaceChanged && previous != null ? readBaseWorkspace(previous) : {};
  if (!base) scope = { ...productInputs(null, snapshot)(null), fixtures: scope.fixtures };
  const meta = sourceMetadata(snapshot);
  const edits = workspaceChanged ? configurationChanges(snapshot, base ?? {}) : null;
  const paths = new Set(
    changed
      ?.filter(
        (file) => file.startsWith('docs/showcase/') || file.startsWith('packages/library/std/'),
      )
      .map((file) =>
        file.slice(file.startsWith('packages/') ? 'packages/'.length : 'docs/showcase/'.length),
      ),
  );
  const entries = [];
  for (const seed of allEntries(snapshot.config)) {
    const { pkg, entry } = seed;
    if (!scope.domains.includes(pkg.name)) continue;
    const files = traceEntryPaths(snapshot.config, meta, [seed]);
    if (
      edits?.entries.has(entry) ||
      representatives.includes(entry.name) ||
      [...files].some((file) => paths.has(file))
    )
      entries.push(joinPackagePath(pkg.root, entry.path));
  }
  return {
    ...scope,
    entries: entries.sort(),
    packSources: selectPackSources(snapshot, scope, entries, edits),
  };
};

const selectPackSources = (snapshot, scope, entries, edits) => {
  const engine = require('@ashfox/engine-core/exports/nonWorld');
  const lookup = buildEntryLookup(snapshot.config, snapshot.files, engine);
  const selected = new Set(entries);
  const names = new Set();
  for (const exp of snapshot.config.exports) {
    const seed = lookup.get(exp.entry.packageName + ':' + exp.entry.entryName);
    if (!seed) throw new Error('Unresolved export: ' + exp.name);
    if (selected.has(engine.joinPackagePath(seed.pkg.root, seed.entry.path))) names.add(exp.name);
  }
  const packSources = {};
  for (const pack of snapshot.config.packs ?? []) {
    if (
      !scope.packs.includes(pack.name) ||
      pack.format !== 'game_assets' ||
      edits?.packs.has(pack.name)
    )
      continue;
    const refs = pack.assets.map((asset) => asset.source);
    const kept = refs.filter((name) => names.has(name));
    packSources[pack.name] = kept.length ? kept : refs.slice(0, 1);
  }
  return packSources;
};

const readOraclePlan = () => {
  const { readPlan } = require('./ciContract.mjs');
  const { scope } = readPlan(process.env.ASHFOX_CI_PLAN);
  if (!scope.products) throw new Error('Missing product plan');
  return scope.products;
};

if (require.main === module) {
  const { keys, domains } = readOraclePlan();
  const lines = SHOWCASE_DOMAINS.filter((domain) => domains.includes(domain)).map(
    (domain) => domain + '=' + keys[domain] + '\n',
  );
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
}
module.exports = {
  standardProducts,
  TOOLCHAIN,
  readOraclePlan,
  productInputs,
  readProductSnapshot,
};
