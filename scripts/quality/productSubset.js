'use strict';

const path = require('node:path');
const { compareText } = require('../shared');
const { register } = require('../tests/tsRegister');
const { loadModuleGraph, reachableFiles } = require('./moduleGraph');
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
} = require('@ashfox/asset-build/entries/table');

const DOMAINS = Object.freeze('models sprites vfx sounds structures worlds packs std'.split(' '));
const PACKAGE_DOMAINS = Object.freeze('models sprites vfx sounds structures worlds'.split(' '));
const SHOWCASE_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'std'));
const NON_WORLD_DOMAINS = Object.freeze(DOMAINS.filter((domain) => domain !== 'worlds'));
const WORLD_COMPILER_PREFIX = 'packages/engine-core/src/compiler/world/';
const MODULE_GRAPH_ROOTS = Object.freeze(
  'packages/engine-core/src packages/asset-build/src packages/audio-core/src packages/internal-contracts/src packages/library/sdk'.split(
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
const resolveDomainEngineEntries = (kindEntries = DOMAIN_BUILD_ENTRIES) => {
  const unmapped = new Set();
  const mapped = {};
  for (const domain of DOMAINS) {
    const kind = DOMAIN_NAME_TO_KIND[domain];
    const ok = kind && Object.hasOwn(kindEntries, kind) && typeof kindEntries[kind] === 'string';
    if (!ok) unmapped.add(domain);
    mapped[domain] = runtimeEntry(resolveDomainBuildEntry(kind, kindEntries));
  }
  if (unmapped.size > 0) mapped[UNMAPPED_DOMAINS] = unmapped;
  return Object.freeze(mapped);
};
const DOMAIN_ENGINE_ENTRIES = resolveDomainEngineEntries();

const toRepoRel = (root, filePath) => path.relative(root, filePath).replace(/\\/g, '/');
const snapshotPathToRepo = (snapPath) =>
  snapPath.startsWith('library/') ? `packages/${snapPath}` : `docs/showcase/${snapPath}`;

const packRefs = (pack) =>
  require('../../packages/asset-build/src/node/packCache').packInputRefs(pack);

const makeClosureRecord = (proven, files) => {
  const sorted = [...new Set(files)].sort(compareText);
  return Object.freeze({
    proven,
    files: Object.freeze(sorted),
    fileSet: new Set(sorted),
  });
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
const traceScopedEntries = ({ snapshot, metaByPath, entryPaths, workerByKind }, seeds, ownKind) => {
  const visitedFiles = [...traceEntryPaths(snapshot.config, metaByPath, seeds)];
  const kinds = new Set(ownKind ? [ownKind] : []);
  for (const file of visitedFiles) {
    if (entryPaths.has(file)) kinds.add(metaByPath.get(file)?.kind);
  }
  const workers = [...kinds].map((kind) => workerByKind.get(kind));
  return {
    proven: workers.every((worker) => worker?.proven),
    files: [
      ...visitedFiles.map(snapshotPathToRepo),
      ...workers.flatMap((worker) => worker?.files ?? []),
    ],
  };
};

const buildPackClosures = (ctx, packsEngine, entryLookup) => {
  const { snapshot, sharedFiles } = ctx;
  const exportByName = new Map(snapshot.config.exports.map((exp) => [exp.name, exp]));
  const packs = {};
  const common = [...sharedFiles, ...(packsEngine.files ?? []), 'docs/showcase/.ashfoxworkspace'];
  for (const pack of snapshot.config.packs || []) {
    const bindings = packRefs(pack).map((ref) => boundEntry(ref, exportByName, entryLookup));
    const seeds = bindings.filter(Boolean);
    const traced = traceScopedEntries(ctx, seeds);
    packs[pack.name] = makeClosureRecord(
      packsEngine.proven && seeds.length === bindings.length && traced.proven,
      [...common, ...traced.files],
    );
  }
  return {
    packs,
    domain: makeClosureRecord(
      packsEngine.proven && Object.values(packs).every((record) => record.proven),
      [...common, ...Object.values(packs).flatMap((record) => record.files)],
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

const buildPackageClosure = (ctx, domain, pkg) => {
  const seeds = (pkg?.manifest.entries ?? []).map((entry) => ({ pkg, entry }));
  const traced = traceScopedEntries(ctx, seeds, DOMAIN_NAME_TO_KIND[domain]);
  const common = [...ctx.sharedFiles, ...traced.files];
  if (!pkg) return makeClosureRecord(false, common);
  return makeClosureRecord(traced.proven, [
    ...common,
    ...(domain === 'worlds' ? ctx.worldCompilerFiles : []),
    'docs/showcase/.ashfoxworkspace',
    ...ctx.repoFiles.filter(
      (file) => file.startsWith('docs/showcase/' + pkg.root + '/') && file.endsWith('.ashfox'),
    ),
  ]);
};

const buildDomainClosures = ({
  root,
  snapshot,
  runtime,
  repoFiles = repositoryFiles(root),
  engineEntries = DOMAIN_ENGINE_ENTRIES,
}) => {
  const { elaborateModelVariants, inspectNativeSource, joinPackagePath } = nonWorldEngine();

  const sharedFiles = repoFiles.filter(isGlobalProductInput);
  const graph =
    runtime ??
    loadModuleGraph(
      MODULE_GRAPH_ROOTS.map((dir) => path.join(root, dir)),
      root,
    );
  const metaByPath = new Map(
    snapshot.files.map((file) => [file.path, inspectNativeSource(file.source, file.path)]),
  );
  const entryLookup = buildEntryLookup(snapshot.config, snapshot.files, {
    elaborateModelVariants,
    joinPackagePath,
  });
  const pkgByName = new Map(snapshot.config.packages.map((pkg) => [pkg.name, pkg]));
  const workerByKind = new Map(
    PACKAGE_DOMAINS.map((domain) => [
      DOMAIN_NAME_TO_KIND[domain],
      resolveDomainEngineResult(graph, root, engineEntries, domain),
    ]),
  );
  const entryPaths = new Set(
    allEntries(snapshot.config).map(({ pkg, entry }) => joinPackagePath(pkg.root, entry.path)),
  );
  // World compiler sources remain world-owned inputs even when reached only by types.
  const worldCompilerFiles = repoFiles.filter((file) => file.startsWith(WORLD_COMPILER_PREFIX));
  const ctx = {
    repoFiles,
    snapshot,
    metaByPath,
    sharedFiles,
    workerByKind,
    entryPaths,
    worldCompilerFiles,
  };
  const domains = Object.fromEntries(
    PACKAGE_DOMAINS.map((domain) => [
      domain,
      buildPackageClosure(ctx, domain, pkgByName.get(domain)),
    ]),
  );
  const packsEngine = resolveDomainEngineResult(graph, root, engineEntries, 'packs');
  const packResult = buildPackClosures(ctx, packsEngine, entryLookup);
  domains.packs = packResult.domain;
  const stdEngine = resolveDomainEngineResult(graph, root, engineEntries, 'std');
  const stdData = repoFiles.filter(
    (file) => file.startsWith('packages/library/std/') && file.endsWith('.ashfox'),
  );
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

const allEntries = (config) =>
  config.packages.flatMap((pkg) => pkg.manifest.entries.map((entry) => ({ pkg, entry })));

const traceEntryPaths = (config, metaByPath, seedList) => {
  const { joinPackagePath, libraryPackages } = nonWorldEngine();
  const { requireEntryClosure } = planLayout();
  const packages = libraryPackages(config, metaByPath.keys());
  const visitedFiles = new Set();
  for (const { pkg, entry } of seedList) {
    for (const file of requireEntryClosure(
      joinPackagePath(pkg.root, entry.path),
      packages,
      metaByPath,
    ).paths) {
      visitedFiles.add(file);
    }
  }
  return visitedFiles;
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
  WORLD_COMPILER_PREFIX,
  assertBundleCoverage,
  assertDomainClosures,
  buildDomainClosures,
  resolveDomainEngineEntries,
});
