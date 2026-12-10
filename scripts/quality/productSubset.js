'use strict';

/**
 * Determinism subset for the product oracle: the second oracle pass rebuilds only the
 * preferred seed entries of each showcase package and everything they import.
 */
const path = require('node:path');

const PREFERRED_SUBSET_ENTRIES = Object.freeze({
  models: 'goblin_raider',
  sprites: 'iron_sword',
  sounds: 'storm',
  vfx: 'flame_cleave',
  structures: 'tavern',
  worlds: ['thornhold_basin', 'metro_crossing'],
});

const joinPkgPath = (root, rel) => {
  const clean = rel.replace(/^\.\//, '');
  return root ? `${root}/${clean}` : clean;
};

const pickSubsetSeedEntries = (pkg) => {
  const preferred = PREFERRED_SUBSET_ENTRIES[pkg.name];
  const names = Array.isArray(preferred) ? preferred : preferred ? [preferred] : [];
  const matched = names
    .map((name) => pkg.manifest.entries.find((e) => e.name === name))
    .filter(Boolean);
  return matched.length > 0 ? matched : [pkg.manifest.entries[0]];
};

const traceSubsetReachable = (config, fileByPath) => {
  const pkgByName = new Map(config.packages.map((p) => [p.name, p]));
  const keptEntries = new Set();
  const keptModules = new Set();
  const visitedFiles = new Set();
  const queue = [];
  const enqueue = (filePath) => {
    if (!visitedFiles.has(filePath) && fileByPath.has(filePath)) {
      visitedFiles.add(filePath);
      queue.push(filePath);
    }
  };
  for (const pkg of config.packages) {
    if (pkg.manifest.entries.length === 0) continue;
    for (const seed of pickSubsetSeedEntries(pkg)) {
      keptEntries.add(`${pkg.name}:${seed.name}`);
      enqueue(joinPkgPath(pkg.root, seed.path));
    }
  }
  while (queue.length > 0) {
    const current = queue.pop();
    const source = fileByPath.get(current)?.source ?? '';
    for (const match of source.matchAll(/\bimport\s+"([^"]+)"/g)) {
      const spec = match[1];
      if (spec.startsWith('std/')) continue;
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const targetPath = path.posix.normalize(path.posix.join(path.posix.dirname(current), spec));
        const owner = config.packages.find((p) => targetPath.startsWith(`${p.root}/`));
        if (!owner) continue;
        const mod = (owner.manifest.modules || []).find(
          (m) => joinPkgPath(owner.root, m.path) === targetPath,
        );
        if (mod) keptModules.add(`${owner.name}:${mod.subpath}`);
        const ent = owner.manifest.entries.find(
          (e) => joinPkgPath(owner.root, e.path) === targetPath,
        );
        if (ent) keptEntries.add(`${owner.name}:${ent.name}`);
        enqueue(targetPath);
        continue;
      }
      const slash = spec.indexOf('/');
      if (slash <= 0) continue;
      const targetPkg = pkgByName.get(spec.slice(0, slash));
      const sub = `./${spec.slice(slash + 1)}`;
      const mod = (targetPkg?.manifest.modules || []).find((m) => m.subpath === sub);
      if (targetPkg && mod) {
        keptModules.add(`${targetPkg.name}:${sub}`);
        enqueue(joinPkgPath(targetPkg.root, mod.path));
      }
    }
  }
  return { keptEntries, keptModules, visitedFiles };
};

const determinismSubsetSnapshot = (snapshot) => {
  const totalEntries = snapshot.config.packages.reduce(
    (sum, p) => sum + p.manifest.entries.length,
    0,
  );
  const fileByPath = new Map(snapshot.files.map((f) => [f.path, f]));
  const { keptEntries, keptModules, visitedFiles } = traceSubsetReachable(
    snapshot.config,
    fileByPath,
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
