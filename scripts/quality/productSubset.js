'use strict';

/**
 * Per-domain product closure, scope selection, snapshot narrowing, and determinism subset
 * for the product oracle (#1081).
 */
const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles, compareText } = require('../shared');
const { loadModuleGraph, reachableFiles } = require('./moduleGraph');

const DOMAINS = Object.freeze('models sprites vfx sounds structures worlds packs std'.split(' '));
const PACKAGE_DOMAINS = Object.freeze('models sprites vfx sounds structures worlds'.split(' '));
const SHOWCASE_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'std'));
const MODULE_GRAPH_ROOTS = Object.freeze(
  'packages/engine-core/src packages/asset-build/src packages/audio-core/src packages/internal-contracts/src library/sdk/spec'.split(
    ' ',
  ),
);
const SHARED_DATA_DIRS = Object.freeze(['packages/internal-contracts/src', 'library/sdk/spec']);
const ASSET_BUILD_ENTRY = Object.freeze(['packages/asset-build/src/index.ts']);
const DOMAIN_ENGINE_ENTRIES = Object.freeze({
  models: ASSET_BUILD_ENTRY,
  sprites: ASSET_BUILD_ENTRY,
  vfx: ASSET_BUILD_ENTRY,
  sounds: ASSET_BUILD_ENTRY,
  structures: ASSET_BUILD_ENTRY,
  worlds: ASSET_BUILD_ENTRY,
  packs: ASSET_BUILD_ENTRY,
  std: Object.freeze(['packages/engine-core/src/index.ts']),
});
const GLOBAL_PRODUCT_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  ...['products.js', 'products.test.js', 'productSubset.js', 'gltfGate.js', 'moduleGraph.js'].map(
    (f) => `scripts/quality/${f}`,
  ),
  'scripts/quality/oracleCacheSeed.js',
  'scripts/quality/oracleCacheSeed.test.js',
]);
const GLOBAL_PRODUCT_PREFIXES = Object.freeze(
  '.github/ scripts/shared/ packages/internal-contracts/ library/sdk/spec/ apps/cli/'.split(' '),
);
const PREFERRED_SUBSET_ENTRIES = Object.freeze({
  models: 'goblin_raider',
  sprites: 'iron_sword',
  sounds: 'storm',
  vfx: 'flame_cleave',
  structures: 'tavern',
  worlds: ['thornhold_basin', 'metro_crossing'],
});

const toRepoRel = (root, filePath) => path.relative(root, filePath).replace(/\\/g, '/');

const snapshotPathToRepo = (snapPath) =>
  snapPath.startsWith('library/') ? snapPath : `showcase/${snapPath}`;

const collectDirRelFiles = (root, relDir, extensions) => {
  const fullDir = path.join(root, relDir);
  if (!fs.existsSync(fullDir)) return [];
  return collectDirectoryFiles(fullDir, extensions ? { extensions } : {}).map((entry) =>
    toRepoRel(root, entry.fullPath),
  );
};

const isGlobalProductInput = (file) =>
  GLOBAL_PRODUCT_EXACT.has(file) ||
  /^tsconfig\.[^/]+\.json$/u.test(file) ||
  GLOBAL_PRODUCT_PREFIXES.some((prefix) => file.startsWith(prefix));

const makeClosureRecord = (proven, files) => {
  const sorted = [...new Set(files)].sort(compareText);
  return Object.freeze({ proven, files: Object.freeze(sorted), fileSet: new Set(sorted) });
};

const resolveEngineFiles = (graph, root, entries) => {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const reached = reachableFiles(
    graph,
    entries.map((entry) => path.join(root, entry)),
  );
  if (!reached) return null;
  return [...reached].map((file) => toRepoRel(root, file));
};

const collectEntryClosureRepoFiles = (pkg, entry, config, metaByPath, deps) => {
  const closure = deps.requireEntryClosure(
    deps.joinPackagePath(pkg.root, entry.path),
    config.packages,
    metaByPath,
  );
  return [...closure.paths].map(snapshotPathToRepo);
};

const buildEntryLookup = (config, files, deps) => {
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const lookup = new Map();
  for (const pkg of config.packages) {
    for (const entry of pkg.manifest.entries) {
      const target = { pkg, entry };
      lookup.set(`${pkg.name}:${entry.name}`, target);
      const fullPath = deps.joinPackagePath(pkg.root, entry.path);
      const file = fileByPath.get(fullPath);
      if (!file || !file.source.includes('variant ')) continue;
      for (const variant of deps.elaborateModelVariants(file.source, fullPath)) {
        lookup.set(`${pkg.name}:${variant.modelId}`, target);
      }
    }
  }
  return lookup;
};

const buildPackClosures = ({
  snapshot,
  metaByPath,
  sharedFiles,
  engineFiles,
  entryLookup,
  deps,
}) => {
  const exportByName = new Map((snapshot.config.exports || []).map((exp) => [exp.name, exp]));
  const packs = {};
  let allProven = engineFiles !== null;
  const allPackFiles = [...(engineFiles ?? []), ...sharedFiles, 'showcase/.ashfoxworkspace'];
  for (const pack of snapshot.config.packs || []) {
    const files = [...(engineFiles ?? []), ...sharedFiles, 'showcase/.ashfoxworkspace'];
    let proven = engineFiles !== null;
    for (const asset of pack.assets || []) {
      const exp = exportByName.get(asset.source);
      const resolved = exp
        ? entryLookup.get(`${exp.entry.packageName}:${exp.entry.entryName}`)
        : null;
      if (!resolved) {
        proven = false;
        allProven = false;
        continue;
      }
      for (const file of collectEntryClosureRepoFiles(
        resolved.pkg,
        resolved.entry,
        snapshot.config,
        metaByPath,
        deps,
      )) {
        files.push(file);
        allPackFiles.push(file);
      }
    }
    packs[pack.name] = makeClosureRecord(proven, files);
  }
  return { packs, domain: makeClosureRecord(allProven, allPackFiles) };
};

const buildDomainClosures = ({ root, snapshot, engineEntries = DOMAIN_ENGINE_ENTRIES }) => {
  const {
    elaborateModelVariants,
    inspectNativeSource,
    joinPackagePath,
  } = require('@ashfox/engine-core');
  const { requireEntryClosure } = require('@ashfox/asset-build');
  const deps = { elaborateModelVariants, joinPackagePath, requireEntryClosure };
  const graph = loadModuleGraph(
    MODULE_GRAPH_ROOTS.map((dir) => path.join(root, dir)),
    root,
  );
  const sharedFiles = SHARED_DATA_DIRS.flatMap((dir) => collectDirRelFiles(root, dir));
  const metaByPath = new Map(
    snapshot.files.map((file) => [file.path, inspectNativeSource(file.source, file.path)]),
  );
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, deps);
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  const domains = {};
  for (const domain of PACKAGE_DOMAINS) {
    const engineFiles = resolveEngineFiles(graph, root, engineEntries[domain]);
    const pkg = pkgByName.get(domain);
    if (!engineFiles || !pkg) {
      domains[domain] = makeClosureRecord(false, sharedFiles);
      continue;
    }
    const files = [
      ...engineFiles,
      ...sharedFiles,
      'showcase/.ashfoxworkspace',
      ...collectDirRelFiles(root, `showcase/${pkg.root}`, ['.ashfox']),
    ];
    for (const entry of pkg.manifest.entries) {
      files.push(...collectEntryClosureRepoFiles(pkg, entry, snapshot.config, metaByPath, deps));
    }
    domains[domain] = makeClosureRecord(true, files);
  }
  const packResult = buildPackClosures({
    snapshot,
    metaByPath,
    sharedFiles,
    engineFiles: resolveEngineFiles(graph, root, engineEntries.packs),
    entryLookup,
    deps,
  });
  domains.packs = packResult.domain;
  const stdEngine = resolveEngineFiles(graph, root, engineEntries.std);
  const stdData = collectDirRelFiles(root, 'library/std', ['.ashfox']);
  domains.std = makeClosureRecord(stdEngine !== null && stdData.length > 0, [
    ...(stdEngine ?? []),
    ...sharedFiles,
    ...stdData,
  ]);
  const unprovable = DOMAINS.some((domain) => !domains[domain]?.proven);
  return Object.freeze({
    unprovable,
    domains: Object.freeze(domains),
    packs: Object.freeze(packResult.packs),
  });
};

/** Guard check (AC2): every domain and pack closure must be proven and contain all its entry points. */
const assertDomainClosures = (closures, snapshot, engineEntries = DOMAIN_ENGINE_ENTRIES) => {
  const { elaborateModelVariants, joinPackagePath } = require('@ashfox/engine-core');
  const deps = { elaborateModelVariants, joinPackagePath };
  if (closures.unprovable) throw new Error('Domain closure is unprovable');
  for (const domain of DOMAINS) {
    const record = closures.domains[domain];
    if (!record?.proven) throw new Error(`Domain "${domain}" closure is not proven`);
    for (const entry of engineEntries[domain] ?? []) {
      if (!record.fileSet.has(entry)) {
        throw new Error(`Domain "${domain}" closure is missing engine entry "${entry}"`);
      }
    }
  }
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  for (const domain of PACKAGE_DOMAINS) {
    const pkg = pkgByName.get(domain);
    for (const entry of pkg.manifest.entries) {
      const repoPath = snapshotPathToRepo(joinPackagePath(pkg.root, entry.path));
      if (!closures.domains[domain].fileSet.has(repoPath)) {
        throw new Error(`Domain "${domain}" closure is missing entry "${repoPath}"`);
      }
    }
  }
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, deps);
  const exportByName = new Map((snapshot.config.exports || []).map((exp) => [exp.name, exp]));
  for (const pack of snapshot.config.packs || []) {
    const packRecord = closures.packs[pack.name];
    if (!packRecord?.proven) throw new Error(`Pack "${pack.name}" closure is not proven`);
    for (const asset of pack.assets || []) {
      const exp = exportByName.get(asset.source);
      const resolved = entryLookup.get(`${exp.entry.packageName}:${exp.entry.entryName}`);
      const repoPath = snapshotPathToRepo(joinPackagePath(resolved.pkg.root, resolved.entry.path));
      if (!packRecord.fileSet.has(repoPath) || !closures.domains.packs.fileSet.has(repoPath)) {
        throw new Error(`Pack "${pack.name}" closure is missing bound entry "${repoPath}"`);
      }
    }
  }
};

const selectFallbackForUnmatched = (file, selectedDomains, allShowcase) => {
  if (file.startsWith('library/std/')) {
    selectedDomains.add('std');
    return;
  }
  if (!file.startsWith('showcase/assets/')) return;
  const segment = file.slice('showcase/assets/'.length).split('/')[0];
  if (PACKAGE_DOMAINS.includes(segment)) selectedDomains.add(segment);
  else for (const domain of allShowcase) selectedDomains.add(domain);
};

const selectProductScope = (changedFiles, closures) => {
  const allPacks = Object.keys(closures.packs).sort(compareText);
  if (closures.unprovable || !Array.isArray(changedFiles) || changedFiles.length === 0) {
    return {
      full: true,
      reason: closures.unprovable ? 'unprovable-closure' : 'full-scope',
      domains: [...DOMAINS],
      packs: allPacks,
    };
  }
  const normalized = changedFiles
    .map((file) => String(file).replace(/\\/g, '/').trim())
    .filter(Boolean);
  if (normalized.length === 0 || normalized.some(isGlobalProductInput)) {
    return { full: true, reason: 'shared-input', domains: [...DOMAINS], packs: allPacks };
  }
  const selectedDomains = new Set();
  const selectedPacks = new Set();
  for (const file of normalized) {
    let matched = false;
    for (const domain of DOMAINS) {
      if (!closures.domains[domain].fileSet.has(file)) continue;
      selectedDomains.add(domain);
      matched = true;
    }
    for (const [packName, record] of Object.entries(closures.packs)) {
      if (!record.fileSet.has(file)) continue;
      selectedPacks.add(packName);
      selectedDomains.add('packs');
      matched = true;
    }
    if (!matched) selectFallbackForUnmatched(file, selectedDomains, SHOWCASE_DOMAINS);
  }
  const domains = DOMAINS.filter((domain) => selectedDomains.has(domain));
  return {
    full: domains.length === DOMAINS.length && selectedPacks.size === allPacks.length,
    reason: 'closure',
    domains,
    packs: [...selectedPacks].sort(compareText),
  };
};

const sliceSnapshotByVisited = (
  snapshot,
  keptEntries,
  keptModules,
  visitedFiles,
  allowedPacks,
  entryLookup = null,
) => {
  const rawPkgs = snapshot.config.packages
    .map((pkg) => {
      const entries = pkg.manifest.entries.filter((e) => keptEntries.has(`${pkg.name}:${e.name}`));
      const modules = (pkg.manifest.modules || []).filter((m) =>
        keptModules.has(`${pkg.name}:${m.subpath}`),
      );
      if (entries.length === 0 && modules.length === 0) return null;
      return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
    })
    .filter(Boolean);
  const keptPkgNames = new Set(rawPkgs.map((pkg) => pkg.name));
  const packages = rawPkgs.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      dependencies: (pkg.manifest.dependencies || []).filter((d) => keptPkgNames.has(d.name)),
    },
  }));
  const exports = snapshot.config.exports.filter((exp) => {
    const key = `${exp.entry.packageName}:${exp.entry.entryName}`;
    if (keptEntries.has(key)) return true;
    const resolved = entryLookup?.get(key);
    return resolved ? keptEntries.has(`${resolved.pkg.name}:${resolved.entry.name}`) : false;
  });
  const keptExportNames = new Set(exports.map((e) => e.name));
  const packs = (snapshot.config.packs || []).filter(
    (pack) =>
      (!allowedPacks || allowedPacks.has(pack.name)) &&
      (pack.assets || []).every((asset) => keptExportNames.has(asset.source)),
  );
  const nextConfig = { ...snapshot.config, packages, exports, packs };
  return {
    ...snapshot,
    config: nextConfig,
    configuration: JSON.stringify(nextConfig),
    files: snapshot.files.filter((file) => visitedFiles.has(file.path)),
  };
};

const collectKeptFromVisited = (config, visitedFiles, joinPackagePath) => {
  const keptEntries = new Set();
  const keptModules = new Set();
  for (const pkg of config.packages) {
    for (const entry of pkg.manifest.entries) {
      if (visitedFiles.has(joinPackagePath(pkg.root, entry.path))) {
        keptEntries.add(`${pkg.name}:${entry.name}`);
      }
    }
    for (const mod of pkg.manifest.modules || []) {
      if (visitedFiles.has(joinPackagePath(pkg.root, mod.path))) {
        keptModules.add(`${pkg.name}:${mod.subpath}`);
      }
    }
  }
  return { keptEntries, keptModules };
};

const pickSubsetSeedEntries = (pkg) => {
  const preferred = PREFERRED_SUBSET_ENTRIES[pkg.name];
  const names = Array.isArray(preferred) ? preferred : preferred ? [preferred] : [];
  const matched = names
    .map((name) => pkg.manifest.entries.find((e) => e.name === name))
    .filter(Boolean);
  return matched.length > 0 ? matched : [pkg.manifest.entries[0]];
};

const traceSeeds = (config, files, seedList) => {
  const { inspectNativeSource, joinPackagePath } = require('@ashfox/engine-core');
  const { requireEntryClosure } = require('@ashfox/asset-build');
  const metaByPath = new Map(files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
  const visitedFiles = new Set();
  for (const { pkg, entry } of seedList) {
    const closure = requireEntryClosure(
      joinPackagePath(pkg.root, entry.path),
      config.packages,
      metaByPath,
    );
    for (const file of closure.paths) visitedFiles.add(file);
  }
  return { ...collectKeptFromVisited(config, visitedFiles, joinPackagePath), visitedFiles };
};

const narrowSnapshotToDomains = (snapshot, selectedDomains, selectedPacks = null) => {
  const showcaseSet = new Set(selectedDomains.filter((d) => SHOWCASE_DOMAINS.includes(d)));
  const allPackNames = (snapshot.config.packs || []).map((pack) => pack.name);
  const packSet = showcaseSet.has('packs')
    ? new Set(selectedPacks && selectedPacks.length > 0 ? selectedPacks : allPackNames)
    : new Set();
  if (showcaseSet.size === SHOWCASE_DOMAINS.length && packSet.size === allPackNames.length) {
    return { snapshot, narrowed: false };
  }
  if (showcaseSet.size === 0) return { snapshot: null, narrowed: true };
  const { elaborateModelVariants, joinPackagePath } = require('@ashfox/engine-core');
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, {
    elaborateModelVariants,
    joinPackagePath,
  });
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  const exportByName = new Map((snapshot.config.exports || []).map((exp) => [exp.name, exp]));
  const seeds = [];
  for (const domain of PACKAGE_DOMAINS) {
    if (!showcaseSet.has(domain)) continue;
    const pkg = pkgByName.get(domain);
    for (const entry of pkg?.manifest.entries || []) seeds.push({ pkg, entry });
  }
  for (const pack of snapshot.config.packs || []) {
    if (!packSet.has(pack.name)) continue;
    for (const asset of pack.assets || []) {
      const exp = exportByName.get(asset.source);
      const resolved = exp
        ? entryLookup.get(`${exp.entry.packageName}:${exp.entry.entryName}`)
        : null;
      if (resolved) seeds.push(resolved);
    }
  }
  const { keptEntries, keptModules, visitedFiles } = traceSeeds(
    snapshot.config,
    snapshot.files,
    seeds,
  );
  return {
    narrowed: true,
    snapshot: sliceSnapshotByVisited(
      snapshot,
      keptEntries,
      keptModules,
      visitedFiles,
      packSet,
      entryLookup,
    ),
  };
};

const determinismSubsetSnapshot = (snapshot) => {
  const totalEntries = snapshot.config.packages.reduce(
    (sum, p) => sum + p.manifest.entries.length,
    0,
  );
  const seeds = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.length === 0
      ? []
      : pickSubsetSeedEntries(pkg).map((entry) => ({ pkg, entry })),
  );
  const { keptEntries, keptModules, visitedFiles } = traceSeeds(
    snapshot.config,
    snapshot.files,
    seeds,
  );
  if (keptEntries.size >= totalEntries) return { snapshot, subset: false };
  return {
    subset: true,
    snapshot: sliceSnapshotByVisited(snapshot, keptEntries, keptModules, visitedFiles, null),
  };
};

module.exports = Object.freeze({
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  assertDomainClosures,
  buildDomainClosures,
  determinismSubsetSnapshot,
  narrowSnapshotToDomains,
  selectProductScope,
});
