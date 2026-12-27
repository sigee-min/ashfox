'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { zipSync } = require('fflate');
const { deterministicZipEntries } = require('../../packages/internal-contracts');
const { collectDirectoryFiles } = require('../shared');
const root = path.resolve(__dirname, '../..'),
  out = path.join(root, 'dist/docs-delivery');
fs.mkdirSync(out, { recursive: true });
require('../release/package').packageCli(root, out);
const sources = (directory) =>
  Object.fromEntries(
    collectDirectoryFiles(path.join(root, directory)).map(({ relative, fullPath }) => [
      relative,
      fs.readFileSync(fullPath),
    ]),
  );
const encodeZip = (files) => zipSync(deterministicZipEntries(Object.entries(files), { level: 6 }));
const writeZip = (name, bytes) => fs.writeFileSync(path.join(out, name), bytes);
const starter = Object.fromEntries(
  Object.entries(require('../release/starter').starterFiles(root)).map(([name, text]) => [
    name,
    Buffer.from(text),
  ]),
);
const template = require('../release/project/.ashfoxworkspace.mjs').default;
starter['.ashfoxworkspace'] = Buffer.from(
  JSON.stringify({ ...template, exports: [] }, null, 2) + '\n',
);
starter['package.json'] = Buffer.from('{"name":"my-ashfox-assets","private":true}\n');
writeZip('starter.zip', encodeZip(starter));
const showcaseFiles = sources('docs/showcase');
const showcaseBytes = encodeZip(showcaseFiles);
for (const name of ['showcase', 'items', 'game-assets', 'resource-pack']) {
  writeZip(`${name}.zip`, showcaseBytes);
}
const entryMatchesKept = (pkg, entry, keptEntries, showcaseFiles) => {
  if (keptEntries.has(`${pkg.name}:${entry.name}`)) return true;
  const src = showcaseFiles[`${pkg.root}/${entry.path}`]?.toString('utf8') ?? '';
  for (const m of src.matchAll(/\bvariant\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    if (keptEntries.has(`${pkg.name}:${entry.name}_${m[1]}`)) return true;
  }
  return false;
};

require('../tests/tsRegister').register();
const {
  libraryPackages,
  defaultPaths,
  inspectNativeSource,
  resolveWorkspaceImport,
  joinPackagePath,
} = require('@ashfox/engine-core/exports/nonWorld');
const collectKeptWebGameScope = (ws, keptExports, showcaseFiles) => {
  const keptEntries = new Set(
    keptExports.map((e) => e.entry.packageName + ':' + e.entry.entryName),
  );
  const packages = libraryPackages(ws, Object.keys(showcaseFiles));
  const keptModules = new Set();
  const queue = new Set();
  for (const pkg of packages) {
    for (const e of pkg.manifest.entries)
      if (entryMatchesKept(pkg, e, keptEntries, showcaseFiles))
        queue.add(joinPackagePath(pkg.root, e.path));
  }
  for (const file of queue) {
    const source = showcaseFiles[file].toString('utf8');
    const meta = inspectNativeSource(source, file);
    const imports = meta.imports.map((spec) => resolveWorkspaceImport(packages, file, spec));
    for (const target of [...imports, ...defaultPaths(packages, meta.kind, file)]) {
      if (target && showcaseFiles[target]) {
        queue.add(target);
        keptModules.add(target);
      }
    }
  }
  return { keptEntries, keptModules };
};

const filterWebGamePackage = (pkg, scope, keptFiles, showcaseFiles) => {
  const entries = pkg.manifest.entries.filter((e) =>
    entryMatchesKept(pkg, e, scope.keptEntries, showcaseFiles),
  );
  const modules = (pkg.manifest.modules ?? []).filter((m) =>
    scope.keptModules.has(joinPackagePath(pkg.root, m.path)),
  );
  if (entries.length === 0 && modules.length === 0) return null;
  for (const e of entries) keptFiles.add(`${pkg.root}/${e.path}`);
  for (const m of modules) keptFiles.add(`${pkg.root}/${m.path}`);
  return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
};

const buildWebGameAssets = (showcaseFiles) => {
  const ws = JSON.parse(showcaseFiles['.ashfoxworkspace'].toString('utf8'));
  const pack = (ws.packs ?? []).find((p) => p.name === 'voxel_game');
  if (!pack) throw new Error('Missing voxel_game pack in docs/showcase/.ashfoxworkspace');
  const exportNames = new Set(pack.assets.map((a) => a.source));
  const keptExports = ws.exports.filter((e) => exportNames.has(e.name));
  const scope = collectKeptWebGameScope(ws, keptExports, showcaseFiles);
  const keptFiles = new Set();
  const rawPkgs = ws.packages
    .map((pkg) => filterWebGamePackage(pkg, scope, keptFiles, showcaseFiles))
    .filter(Boolean);
  const keptNames = new Set(rawPkgs.map((p) => p.name));
  const keptPackages = rawPkgs.map((p) => ({
    ...p,
    manifest: {
      ...p.manifest,
      dependencies: (p.manifest.dependencies ?? []).filter((d) => keptNames.has(d.name)),
    },
  }));
  const filtered = { ...ws, packages: keptPackages, exports: keptExports, packs: [pack] };
  const out = { 'assets/.ashfoxworkspace': Buffer.from(JSON.stringify(filtered, null, 2) + '\n') };
  for (const rel of keptFiles) {
    if (showcaseFiles[rel]) out[`assets/${rel}`] = showcaseFiles[rel];
  }
  return out;
};
const webGame = {
  ...sources('scripts/docs/web-game'),
  ...buildWebGameAssets(showcaseFiles),
};
writeZip('web-game.zip', encodeZip(webGame));
process.stdout.write('User downloads ready: ' + out + '\n');
