'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles, compareText } = require('../shared');
const { loadModuleGraph, reachableFiles } = require('./moduleGraph');
const { isProductInput } = require('./classifyCiChanges.mjs');
const {
  isGlobalProductInput,
  repositoryFiles,
  additionalProductInputs,
} = require('./oracleCacheSeed');

const DOMAINS = Object.freeze('models sprites vfx sounds structures worlds packs std'.split(' '));
const PACKAGE_DOMAINS = Object.freeze('models sprites vfx sounds structures worlds'.split(' '));
const SHOWCASE_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'std'));
const MODULE_GRAPH_ROOTS = Object.freeze(
  'packages/engine-core/src packages/asset-build/src packages/audio-core/src packages/internal-contracts/src library/sdk'.split(
    ' ',
  ),
);
const runtimeEntry = (name) =>
  Object.freeze([
    path.relative(path.resolve(__dirname, '../..'), require.resolve(name)).replace(/\\/g, '/'),
  ]);
const ASSET_BUILD_ENTRY = runtimeEntry('@ashfox/asset-build');
const DOMAIN_ENGINE_ENTRIES = Object.freeze({
  ...Object.fromEntries(SHOWCASE_DOMAINS.map((domain) => [domain, ASSET_BUILD_ENTRY])),
  std: runtimeEntry('@ashfox/engine-core'),
});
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

const collectDirRelFiles = (root, relDir) => {
  const fullDir = path.join(root, relDir);
  if (!fs.existsSync(fullDir)) return [];
  return collectDirectoryFiles(fullDir, { extensions: ['.ashfox'] }).map((entry) =>
    toRepoRel(root, entry.fullPath),
  );
};

const packRefs = (pack) =>
  require('../../packages/asset-build/src/node/packCache').packInputRefs(pack);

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

const collectEntryClosureRepoFiles = (pkg, entry, config, metaByPath, deps) =>
  deps
    .requireEntryClosure(deps.joinPackagePath(pkg.root, entry.path), config.packages, metaByPath)
    .paths.map(snapshotPathToRepo);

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

const boundEntry = (ref, exportByName, entryLookup) => {
  const exp = exportByName.get(ref);
  return exp && entryLookup.get(`${exp.entry.packageName}:${exp.entry.entryName}`);
};

const buildPackClosures = ({
  snapshot,
  metaByPath,
  sharedFiles,
  engineFiles,
  entryLookup,
  deps,
}) => {
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  const packs = {};
  const common = [...(engineFiles ?? []), ...sharedFiles, 'showcase/.ashfoxworkspace'];
  for (const pack of snapshot.config.packs || []) {
    const files = [...common];
    let proven = engineFiles !== null;
    for (const ref of packRefs(pack)) {
      const resolved = boundEntry(ref, exportByName, entryLookup);
      if (!resolved) {
        proven = false;
        continue;
      }
      files.push(
        ...collectEntryClosureRepoFiles(
          resolved.pkg,
          resolved.entry,
          snapshot.config,
          metaByPath,
          deps,
        ),
      );
    }
    packs[pack.name] = makeClosureRecord(proven, files);
  }
  return {
    packs,
    domain: makeClosureRecord(
      engineFiles !== null && Object.values(packs).every((record) => record.proven),
      [...common, ...Object.values(packs).flatMap((record) => record.files)],
    ),
  };
};

const buildDomainClosures = ({ root, snapshot, engineEntries = DOMAIN_ENGINE_ENTRIES }) => {
  const {
    elaborateModelVariants,
    inspectNativeSource,
    joinPackagePath,
  } = require('@ashfox/engine-core');
  const { requireEntryClosure } = require('@ashfox/asset-build');
  const deps = { elaborateModelVariants, joinPackagePath, requireEntryClosure };
  const repoFiles = repositoryFiles(root);
  const sharedFiles = repoFiles.filter(isGlobalProductInput);
  const graph = loadModuleGraph(
    MODULE_GRAPH_ROOTS.map((dir) => path.join(root, dir)),
    root,
    sharedFiles
      .filter((file) => fs.existsSync(path.join(root, file)))
      .map((file) => path.join(root, file)),
  );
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
      ...collectDirRelFiles(root, `showcase/${pkg.root}`),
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
  const stdData = collectDirRelFiles(root, 'library/std');
  domains.std = makeClosureRecord(stdEngine !== null && stdData.length > 0, [
    ...(stdEngine ?? []),
    ...sharedFiles,
    ...stdData,
  ]);
  const unprovable = DOMAINS.some((domain) => !domains[domain]?.proven);
  const additionalInputs = additionalProductInputs(repoFiles, domains, unprovable);
  const addInputs = (records) =>
    Object.freeze(
      Object.fromEntries(
        Object.entries(records).map(([name, record]) => [
          name,
          makeClosureRecord(record.proven, [...record.files, ...additionalInputs]),
        ]),
      ),
    );
  return Object.freeze({
    unprovable,
    domains: addInputs(domains),
    packs: addInputs(packResult.packs),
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
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  for (const pack of snapshot.config.packs || []) {
    const packRecord = closures.packs[pack.name];
    if (!packRecord?.proven) throw new Error(`Pack "${pack.name}" closure is not proven`);
    for (const ref of packRefs(pack)) {
      const resolved = boundEntry(ref, exportByName, entryLookup);
      const repoPath = snapshotPathToRepo(joinPackagePath(resolved.pkg.root, resolved.entry.path));
      if (!packRecord.fileSet.has(repoPath) || !closures.domains.packs.fileSet.has(repoPath)) {
        throw new Error(`Pack "${pack.name}" closure is missing bound entry "${repoPath}"`);
      }
    }
  }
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
    if (!matched && isProductInput(file)) {
      return { full: true, reason: 'unknown-input', domains: [...DOMAINS], packs: allPacks };
    }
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
  entryLookup,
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
    const resolved = entryLookup.get(key);
    return resolved ? keptEntries.has(`${resolved.pkg.name}:${resolved.entry.name}`) : false;
  });
  const keptExportNames = new Set(exports.map((e) => e.name));
  const packs = (snapshot.config.packs || []).filter((pack) => {
    if (allowedPacks && !allowedPacks.has(pack.name)) return false;
    const bound = packRefs(pack).every((ref) => keptExportNames.has(ref));
    if (allowedPacks && !bound)
      throw new Error(`Selected pack "${pack.name}" is missing bound exports`);
    return bound;
  });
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

const allEntries = (config) =>
  config.packages.flatMap((pkg) => pkg.manifest.entries.map((entry) => ({ pkg, entry })));

const traceSeeds = (config, metaByPath, seedList) => {
  const { joinPackagePath } = require('@ashfox/engine-core');
  const { requireEntryClosure } = require('@ashfox/asset-build');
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

const sourceMetadata = (snapshot) => {
  const { inspectNativeSource } = require('@ashfox/engine-core');
  const { validateDeclaredSnapshotFiles } = require('@ashfox/asset-build');
  validateDeclaredSnapshotFiles(snapshot.config, snapshot.files);
  return new Map(snapshot.files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
};

const assertCompleteClosure = (snapshot, metaByPath) => {
  const { assertAllSourcesReachable } = require('../../packages/asset-build/src/node/entryPlan');
  const { visitedFiles } = traceSeeds(snapshot.config, metaByPath, allEntries(snapshot.config));
  assertAllSourcesReachable(snapshot.files, visitedFiles);
};

const narrowSnapshotToDomains = (snapshot, selectedDomains, selectedPacks = null) => {
  const showcaseSet = new Set(selectedDomains.filter((d) => SHOWCASE_DOMAINS.includes(d)));
  const allPackNames = (snapshot.config.packs || []).map((pack) => pack.name);
  const packSet = showcaseSet.has('packs') ? new Set(selectedPacks ?? allPackNames) : new Set();
  if (showcaseSet.size === SHOWCASE_DOMAINS.length && packSet.size === allPackNames.length) {
    return { snapshot, narrowed: false };
  }
  const metaByPath = sourceMetadata(snapshot);
  assertCompleteClosure(snapshot, metaByPath);
  if (showcaseSet.size === 0) return { snapshot: null, narrowed: true };
  const { elaborateModelVariants, joinPackagePath } = require('@ashfox/engine-core');
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, {
    elaborateModelVariants,
    joinPackagePath,
  });
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  const seeds = [];
  for (const domain of PACKAGE_DOMAINS) {
    if (!showcaseSet.has(domain)) continue;
    const pkg = pkgByName.get(domain);
    for (const entry of pkg?.manifest.entries || []) seeds.push({ pkg, entry });
  }
  for (const pack of snapshot.config.packs || []) {
    if (!packSet.has(pack.name)) continue;
    for (const ref of packRefs(pack)) {
      const resolved = boundEntry(ref, exportByName, entryLookup);
      if (!resolved) throw new Error(`Selected pack "${pack.name}" has unresolved export "${ref}"`);
      seeds.push(resolved);
    }
  }
  const { keptEntries, keptModules, visitedFiles } = traceSeeds(snapshot.config, metaByPath, seeds);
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
  const metaByPath = sourceMetadata(snapshot);
  const seeds = snapshot.config.packages.flatMap((pkg) =>
    pkg.manifest.entries.length === 0
      ? []
      : pickSubsetSeedEntries(pkg).map((entry) => ({ pkg, entry })),
  );
  const { keptEntries, keptModules, visitedFiles } = traceSeeds(snapshot.config, metaByPath, seeds);
  assertCompleteClosure(snapshot, metaByPath);
  if (keptEntries.size >= allEntries(snapshot.config).length) return { snapshot, subset: false };
  const { elaborateModelVariants, joinPackagePath } = require('@ashfox/engine-core');
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, {
    elaborateModelVariants,
    joinPackagePath,
  });
  return {
    subset: true,
    snapshot: sliceSnapshotByVisited(
      snapshot,
      keptEntries,
      keptModules,
      visitedFiles,
      null,
      entryLookup,
    ),
  };
};

const assertBundleCoverage = (snapshot, bundle) => {
  const expected = [...snapshot.config.exports, ...(snapshot.config.packs ?? [])].map(
    (item) => item.name,
  );
  const actual = new Set(bundle.catalog.assets.map((asset) => asset.id));
  const fileIds = new Set(bundle.receipt.files.map((file) => file.path.split('/')[1]));
  const missing = expected.filter((id) => !actual.has(id) || !fileIds.has(id));
  if (missing.length || bundle.catalog.assets.length !== expected.length)
    throw new Error(`Product oracle output coverage mismatch: ${missing.join(', ')}`);
};

module.exports = Object.freeze({
  DOMAINS,
  DOMAIN_ENGINE_ENTRIES,
  SHOWCASE_DOMAINS,
  assertBundleCoverage,
  assertDomainClosures,
  buildDomainClosures,
  determinismSubsetSnapshot,
  narrowSnapshotToDomains,
  selectProductScope,
});
