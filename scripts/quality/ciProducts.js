'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  buildDomainClosures,
  selectProductScope,
} = require('./productSubset');
const { hashDomainClosures, hydrateDomainCaches } = require('./oracleCacheSeed');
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
    if (!rel.endsWith('.ashfox')) continue;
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
      });
      scope = unionProducts(current, selectProductScope(changed, previous), closures);
    }

    return { ...scope, kind: bundleKind(scope, closures), keys };
  };
};

const readOraclePlan = () => {
  const { readPlan } = require('./ciContract.mjs');
  const { scope } = readPlan(process.env.ASHFOX_CI_PLAN);
  if (!scope.products) throw new Error('Missing product plan');
  return scope.products;
};

const hydrateSite = () => {
  const showcase = path.join(ROOT, 'docs/showcase');
  return hydrateDomainCaches(
    path.join(showcase, '.ashfox-cache-domains'),
    path.join(showcase, '.ashfox-cache'),
    SHOWCASE_DOMAINS,
  );
};

if (require.main === module) {
  const { keys, domains } = readOraclePlan();
  const selected = process.env.SITE_PLANNED === 'true' ? SHOWCASE_DOMAINS : domains;
  const lines = SHOWCASE_DOMAINS.filter((domain) => selected.includes(domain)).map(
    (domain) => domain + '=' + keys[domain] + '\n',
  );
  fs.appendFileSync(process.env.GITHUB_OUTPUT, lines.join(''));
}
module.exports = { hydrateSite, TOOLCHAIN, readOraclePlan, productInputs, readProductSnapshot };
