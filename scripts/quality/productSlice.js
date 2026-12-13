'use strict';
const sliceSnapshotByVisited = (snapshot, kept, selectedPackages, allowedPacks, packExports) => {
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
  // Retained dependencies still compile. Only selected packages and pack bindings need delivery.
  const exports = snapshot.config.exports.filter(
    (exp) => selectedPackages.has(exp.entry.packageName) || packExports.has(exp.name),
  );
  const packs = (snapshot.config.packs || []).filter((pack) => allowedPacks.has(pack.name));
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

module.exports = { sliceSnapshotByVisited, collectKeptFromVisited };
