'use strict';

/**
 * Determinism subset for the product oracle: the second oracle pass rebuilds only the
 * preferred seed entries of each showcase package and everything they import.
 */
const PREFERRED_SUBSET_ENTRIES = Object.freeze({
  models: 'goblin_raider',
  sprites: 'iron_sword',
  sounds: 'storm',
  vfx: 'flame_cleave',
  structures: 'tavern',
  worlds: ['thornhold_basin', 'metro_crossing'],
});

const pickSubsetSeedEntries = (pkg) => {
  const preferred = PREFERRED_SUBSET_ENTRIES[pkg.name];
  const names = Array.isArray(preferred) ? preferred : preferred ? [preferred] : [];
  const matched = names
    .map((name) => pkg.manifest.entries.find((e) => e.name === name))
    .filter(Boolean);
  return matched.length > 0 ? matched : [pkg.manifest.entries[0]];
};

const traceSubsetReachable = (config, files) => {
  const { inspectNativeSource, joinPackagePath } = require('@ashfox/engine-core');
  const { requireEntryClosure } = require('@ashfox/asset-build');
  // Trace only sealed source bytes, including implicit and transitive std imports.
  const metaByPath = new Map(files.map((f) => [f.path, inspectNativeSource(f.source, f.path)]));
  const keptEntries = new Set();
  const keptModules = new Set();
  const visitedFiles = new Set();
  for (const pkg of config.packages) {
    if (pkg.manifest.entries.length === 0) continue;
    for (const seed of pickSubsetSeedEntries(pkg)) {
      const closure = requireEntryClosure(
        joinPackagePath(pkg.root, seed.path),
        config.packages,
        metaByPath,
      );
      for (const file of closure.paths) visitedFiles.add(file);
    }
  }
  for (const pkg of config.packages) {
    for (const entry of pkg.manifest.entries) {
      if (visitedFiles.has(joinPackagePath(pkg.root, entry.path)))
        keptEntries.add(`${pkg.name}:${entry.name}`);
    }
    for (const mod of pkg.manifest.modules) {
      if (visitedFiles.has(joinPackagePath(pkg.root, mod.path)))
        keptModules.add(`${pkg.name}:${mod.subpath}`);
    }
  }
  return { keptEntries, keptModules, visitedFiles };
};

const determinismSubsetSnapshot = (snapshot) => {
  const totalEntries = snapshot.config.packages.reduce(
    (sum, p) => sum + p.manifest.entries.length,
    0,
  );
  const { keptEntries, keptModules, visitedFiles } = traceSubsetReachable(
    snapshot.config,
    snapshot.files,
  );
  if (keptEntries.size >= totalEntries) return { snapshot, subset: false };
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
  const keptPkgNames = new Set(rawPkgs.map((p) => p.name));
  const packages = rawPkgs.map((pkg) => ({
    ...pkg,
    manifest: {
      ...pkg.manifest,
      dependencies: (pkg.manifest.dependencies || []).filter((d) => keptPkgNames.has(d.name)),
    },
  }));
  const exports = snapshot.config.exports.filter((exp) =>
    keptEntries.has(`${exp.entry.packageName}:${exp.entry.entryName}`),
  );
  const keptExportNames = new Set(exports.map((e) => e.name));
  const packs = (snapshot.config.packs || []).filter((pack) =>
    (pack.assets || []).every((asset) => keptExportNames.has(asset.source)),
  );
  const nextConfig = { ...snapshot.config, packages, exports, packs };
  return {
    subset: true,
    snapshot: {
      ...snapshot,
      config: nextConfig,
      configuration: JSON.stringify(nextConfig),
      files: snapshot.files.filter((f) => visitedFiles.has(f.path)),
    },
  };
};

module.exports = Object.freeze({ determinismSubsetSnapshot });
