'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { collectDirectoryFiles, compareText } = require('../shared');
const { register } = require('../tests/tsRegister');
const { loadModuleGraph, reachableFiles } = require('./moduleGraph');
const { isProductInput } = require('./classifyCiChanges.mjs');
const {
  isGlobalProductInput,
  repositoryFiles,
  additionalProductInputs,
} = require('./oracleCacheSeed');

register();
const {
  DOMAIN_BUILD_ENTRIES,
  DOMAIN_NAME_TO_KIND,
  FULL_PUBLIC_BUILD_ENTRY,
  FULL_PUBLIC_ENGINE_ENTRY,
  resolveDomainBuildEntry,
  selectBundleBuildEntry,
} = require('@ashfox/asset-build/entries/table');

const DOMAINS = Object.freeze('models sprites vfx sounds structures worlds packs std'.split(' '));
const PACKAGE_DOMAINS = Object.freeze('models sprites vfx sounds structures worlds'.split(' '));
const SHOWCASE_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'std'));
const NON_WORLD_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'worlds'));
const WORLD_COMPILER_PREFIX = 'packages/engine-core/src/compiler/world/';
const MODULE_GRAPH_ROOTS = Object.freeze(
  'packages/engine-core/src packages/asset-build/src packages/audio-core/src packages/internal-contracts/src library/sdk'.split(
    ' ',
  ),
);
const runtimeEntry = (name) =>
  Object.freeze([
    path.relative(path.resolve(__dirname, '../..'), require.resolve(name)).replace(/\\/g, '/'),
  ]);
const FULL_PUBLIC_PATHS = Object.freeze({
  build: runtimeEntry(FULL_PUBLIC_BUILD_ENTRY),
  engine: runtimeEntry(FULL_PUBLIC_ENGINE_ENTRY),
});
const UNMAPPED_DOMAINS = Symbol('unmappedDomains');
const KIND_ENTRIES = Symbol('kindEntries');
const resolveDomainEngineEntries = (kindEntries = DOMAIN_BUILD_ENTRIES) => {
  const unmapped = new Set();
  const mapped = {};
  for (const domain of DOMAINS) {
    const kind = DOMAIN_NAME_TO_KIND[domain];
    const ok = kind && Object.hasOwn(kindEntries, kind) && typeof kindEntries[kind] === 'string';
    if (!ok) unmapped.add(domain);
    mapped[domain] = runtimeEntry(
      kind === 'std'
        ? resolveDomainBuildEntry(kind, kindEntries)
        : selectBundleBuildEntry([kind], kindEntries),
    );
  }
  if (unmapped.size > 0) mapped[UNMAPPED_DOMAINS] = unmapped;
  mapped[KIND_ENTRIES] = kindEntries;
  return Object.freeze(mapped);
};
const DOMAIN_ENGINE_ENTRIES = resolveDomainEngineEntries();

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

const nonWorldEngine = () => require('@ashfox/engine-core/exports/nonWorld');
const planLayout = () => require('../../packages/asset-build/src/node/planLayout');
const buildPackClosures = (ctx) => {
  const { snapshot, metaByPath, sharedFiles, packsEngine, traceWorker, entryLookup, deps } = ctx;
  const entryPaths = new Set(
    allEntries(snapshot.config).map(({ pkg, entry }) => deps.joinPackagePath(pkg.root, entry.path)),
  );
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  const packs = {};
  const common = [...sharedFiles, 'showcase/.ashfoxworkspace'];
  for (const pack of snapshot.config.packs || []) {
    const bindings = packRefs(pack).map((ref) => boundEntry(ref, exportByName, entryLookup));
    const seeds = bindings.filter(Boolean);
    const visitedFiles = traceEntryPaths(snapshot.config, metaByPath, seeds);
    const kinds = [...visitedFiles]
      .filter((file) => entryPaths.has(file))
      .map((file) => metaByPath.get(file)?.kind);
    const workerFiles = traceWorker(kinds);
    packs[pack.name] = makeClosureRecord(seeds.length === bindings.length && workerFiles !== null, [
      ...common,
      ...[...visitedFiles].map(snapshotPathToRepo),
      ...(workerFiles ?? []),
    ]);
  }
  return {
    packs,
    domain: makeClosureRecord(
      packsEngine.proven && Object.values(packs).every((record) => record.proven),
      [
        ...common,
        ...(packsEngine.files ?? []),
        ...Object.values(packs).flatMap((record) => record.files),
      ],
    ),
  };
};

const resolveDomainEngineResult = (graph, root, engineEntries, domain) => {
  const unmapped = engineEntries[UNMAPPED_DOMAINS]?.has(domain) === true;
  const declared = engineEntries[domain];
  const missing = !Array.isArray(declared) || declared.length === 0;
  const fallback = domain === 'std' ? FULL_PUBLIC_PATHS.engine : FULL_PUBLIC_PATHS.build;
  const files = resolveEngineFiles(graph, root, missing ? fallback : declared);
  return { files, proven: !unmapped && !missing && files !== null };
};

const buildDomainClosures = ({ root, snapshot, engineEntries = DOMAIN_ENGINE_ENTRIES }) => {
  const { elaborateModelVariants, inspectNativeSource, joinPackagePath } = nonWorldEngine();
  const deps = {
    elaborateModelVariants,
    joinPackagePath,
    requireEntryClosure: planLayout().requireEntryClosure,
  };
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
  const traceWorker = (kinds) =>
    resolveEngineFiles(
      graph,
      root,
      runtimeEntry(selectBundleBuildEntry(kinds, engineEntries[KIND_ENTRIES])),
    );
  for (const domain of PACKAGE_DOMAINS) {
    const engine = resolveDomainEngineResult(graph, root, engineEntries, domain);
    const pkg = pkgByName.get(domain);
    if (!engine.files || !pkg) {
      domains[domain] = makeClosureRecord(false, [...(engine.files ?? []), ...sharedFiles]);
      continue;
    }
    const files = [
      ...engine.files,
      ...sharedFiles,
      'showcase/.ashfoxworkspace',
      ...collectDirRelFiles(root, `showcase/${pkg.root}`),
    ];
    for (const entry of pkg.manifest.entries) {
      files.push(...collectEntryClosureRepoFiles(pkg, entry, snapshot.config, metaByPath, deps));
    }
    domains[domain] = makeClosureRecord(engine.proven, files);
  }
  const packsEngine = resolveDomainEngineResult(graph, root, engineEntries, 'packs');
  const packResult = buildPackClosures({
    snapshot,
    metaByPath,
    sharedFiles,
    packsEngine,
    traceWorker,
    entryLookup,
    deps,
  });
  domains.packs = packResult.domain;
  const stdEngine = resolveDomainEngineResult(graph, root, engineEntries, 'std');
  const stdData = collectDirRelFiles(root, 'library/std');
  domains.std = makeClosureRecord(stdEngine.proven && stdData.length > 0, [
    ...(stdEngine.files ?? []),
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

const assertWorldCompilerIsolation = (closures) => {
  for (const domain of NON_WORLD_DOMAINS) {
    const hit = closures.domains[domain].files.find((f) => f.startsWith(WORLD_COMPILER_PREFIX));
    if (hit) throw new Error(`Non-world domain "${domain}" closure reaches world compiler: ${hit}`);
  }
  if (!closures.domains.worlds.files.some((f) => f.startsWith(WORLD_COMPILER_PREFIX))) {
    throw new Error('Worlds domain closure is missing world compiler files');
  }
};

/** Guard check (AC2/AC3): closures must be proven, cover all entries, and keep non-world domains off compiler/world/**. */
const assertDomainClosures = (closures, snapshot, engineEntries = DOMAIN_ENGINE_ENTRIES) => {
  const { elaborateModelVariants, joinPackagePath } = nonWorldEngine();
  if (closures.unprovable) throw new Error('Domain closure is unprovable');
  for (const domain of DOMAINS) {
    const record = closures.domains[domain];
    if (!record?.proven) throw new Error(`Domain "${domain}" closure is not proven`);
    for (const entry of engineEntries[domain] ?? []) {
      if (!record.fileSet.has(entry))
        throw new Error(`Domain "${domain}" closure is missing engine entry "${entry}"`);
    }
  }
  assertWorldCompilerIsolation(closures);
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  for (const domain of PACKAGE_DOMAINS) {
    const pkg = pkgByName.get(domain);
    for (const entry of pkg.manifest.entries) {
      const repoPath = snapshotPathToRepo(joinPackagePath(pkg.root, entry.path));
      if (!closures.domains[domain].fileSet.has(repoPath))
        throw new Error(`Domain "${domain}" closure is missing entry "${repoPath}"`);
    }
  }
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, {
    elaborateModelVariants,
    joinPackagePath,
  });
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  for (const pack of snapshot.config.packs || []) {
    const packRecord = closures.packs[pack.name];
    if (!packRecord?.proven) throw new Error(`Pack "${pack.name}" closure is not proven`);
    for (const ref of packRefs(pack)) {
      const resolved = boundEntry(ref, exportByName, entryLookup);
      const repoPath = snapshotPathToRepo(joinPackagePath(resolved.pkg.root, resolved.entry.path));
      if (!packRecord.fileSet.has(repoPath) || !closures.domains.packs.fileSet.has(repoPath))
        throw new Error(`Pack "${pack.name}" closure is missing bound entry "${repoPath}"`);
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

const sliceSnapshotByVisited = (snapshot, kept, allowedPacks, entryLookup) => {
  const { keptEntries, keptModules, visitedFiles } = kept;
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

const allEntries = (config) =>
  config.packages.flatMap((pkg) => pkg.manifest.entries.map((entry) => ({ pkg, entry })));

const traceEntryPaths = (config, metaByPath, seedList) => {
  const { joinPackagePath } = nonWorldEngine();
  const { requireEntryClosure } = planLayout();
  const visitedFiles = new Set();
  for (const { pkg, entry } of seedList) {
    for (const file of requireEntryClosure(
      joinPackagePath(pkg.root, entry.path),
      config.packages,
      metaByPath,
    ).paths) {
      visitedFiles.add(file);
    }
  }
  return visitedFiles;
};

const sourceMetadata = (snapshot) => {
  const { inspectNativeSource } = nonWorldEngine();
  planLayout().validateDeclaredSnapshotFiles(snapshot.config, snapshot.files);
  return new Map(snapshot.files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
};

const assertCompleteClosure = (snapshot, metaByPath) => {
  const { assertAllSourcesReachable } = require('../../packages/asset-build/src/node/entryPlan');
  const visitedFiles = traceEntryPaths(snapshot.config, metaByPath, allEntries(snapshot.config));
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
  const { elaborateModelVariants, joinPackagePath } = nonWorldEngine();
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
  const visitedFiles = traceEntryPaths(snapshot.config, metaByPath, seeds);
  const kept = {
    ...collectKeptFromVisited(snapshot.config, visitedFiles, joinPackagePath),
    visitedFiles,
  };
  return {
    narrowed: true,
    snapshot: sliceSnapshotByVisited(snapshot, kept, packSet, entryLookup),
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
  NON_WORLD_DOMAINS,
  SHOWCASE_DOMAINS,
  WORLD_COMPILER_PREFIX,
  assertBundleCoverage,
  assertDomainClosures,
  buildDomainClosures,
  narrowSnapshotToDomains,
  resolveDomainEngineEntries,
  selectProductScope,
});
