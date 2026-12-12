'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  buildDomainClosures,
  selectProductScope,
  allEntries,
  traceEntryPaths,
  sourceMetadata,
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
  const configuration = overlay.get(path.join(ROOT, WORKSPACE)) ?? snapshot.configuration;
  const { readDirectoryWorkspace } = require('@ashfox/engine-core/exports/nonWorld');
  return {
    ...snapshot,
    configuration,
    config: readDirectoryWorkspace(configuration),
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

const productInputs = (indexes, snapshot = readProductSnapshot()) => {
  const [head, base] = indexes ?? [];
  const closures = buildDomainClosures({ root: ROOT, snapshot, runtime: head?.graphIndex.runtime });
  const keys = hashDomainClosures(closures, SHOWCASE_DOMAINS, TOOLCHAIN, ROOT);
  return (changed) => {
    const current = selectProductScope(changed, closures);
    let scope = current;
    if (base && !current.full) {
      const previous = buildDomainClosures({
        root: ROOT,
        snapshot: previousSnapshot(snapshot, base.overlay),
        runtime: base.graphIndex.runtime,
        repoFiles: base.repoFiles,
      });
      scope = unionProducts(current, selectProductScope(changed, previous), closures);
    }

    return { ...scope, kind: bundleKind(scope, closures), keys };
  };
};

// Use one real, exported entry per domain plus every edited source consumer.
const representatives = [
  'red_fox',
  'iron_sword',
  'hearth_embers',
  'claw_hit',
  'blacksmith',
  'cbd_towers',
];
const standardProducts = (scope, changed = [], snapshot = readProductSnapshot()) => {
  const { joinPackagePath } = require('@ashfox/engine-core/exports/nonWorld');
  const meta = sourceMetadata(snapshot);
  const paths = new Set(
    changed
      ?.filter((file) => file.startsWith('docs/showcase/'))
      .map((file) => file.slice('docs/showcase/'.length)),
  );
  const entries = [];
  for (const seed of allEntries(snapshot.config)) {
    const { pkg, entry } = seed;
    if (!scope.domains.includes(pkg.name)) continue;
    const files = traceEntryPaths(snapshot.config, meta, [seed]);
    if (representatives.includes(entry.name) || [...files].some((file) => paths.has(file)))
      entries.push(joinPackagePath(pkg.root, entry.path));
  }
  return { ...scope, entries: entries.sort() };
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
