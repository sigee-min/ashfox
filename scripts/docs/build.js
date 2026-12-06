'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { zipSync } = require('fflate');
const { compareText } = require('../shared');
const root = path.resolve(__dirname, '../..'),
  out = path.join(root, 'dist/docs-delivery');
fs.mkdirSync(out, { recursive: true });
require('../release/package').packageCli(root, out);
const sources = (directory) => {
  const result = {};
  const visit = (dir, prefix = '') => {
    for (const e of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => compareText(a.name, b.name))) {
      if (['dist', 'build', 'exports', 'node_modules', '.ashfox', '.ashfox-cache'].includes(e.name))
        continue;
      const key = prefix + e.name;
      if (e.isDirectory()) visit(path.join(dir, e.name), key + '/');
      else if (e.isFile()) result[key] = fs.readFileSync(path.join(dir, e.name));
    }
  };
  visit(path.join(root, directory));
  return result;
};
const zip = (name, files) =>
  fs.writeFileSync(path.join(out, name), zipSync(files, { level: 9, mtime: new Date(1980, 0, 1) }));
const starter = Object.fromEntries(
  Object.entries(require('../release/starter').starterFiles(root)).map(([name, text]) => [
    name,
    Buffer.from(text),
  ]),
);
starter['package.json'] = Buffer.from('{"name":"my-ashfox-assets","private":true}\n');
zip('starter.zip', starter);
const showcaseFiles = sources('showcase');
for (const name of ['showcase', 'items', 'game-assets', 'resource-pack']) {
  zip(`${name}.zip`, showcaseFiles);
}
const entryMatchesKept = (pkg, entry, keptEntries, showcaseFiles) => {
  if (keptEntries.has(`${pkg.name}:${entry.name}`)) return true;
  const src = showcaseFiles[`${pkg.root}/${entry.path}`]?.toString('utf8') ?? '';
  for (const m of src.matchAll(/\bvariant\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g)) {
    if (keptEntries.has(`${pkg.name}:${entry.name}_${m[1]}`)) return true;
  }
  return false;
};

const scanWebGameImports = (relPath, showcaseFiles, pkgByName, keptModules, queue) => {
  const src = showcaseFiles[relPath]?.toString('utf8') ?? '';
  for (const m of src.matchAll(/\bimport\s+"([^"]+)"/g)) {
    const spec = m[1];
    if (spec.startsWith('std/') || spec.startsWith('.')) continue;
    const slash = spec.indexOf('/');
    if (slash <= 0) continue;
    const pkgName = spec.slice(0, slash);
    const sub = `./${spec.slice(slash + 1)}`;
    const mod = pkgByName.get(pkgName)?.manifest?.modules?.find((item) => item.subpath === sub);
    if (!mod) continue;
    const key = `${pkgName}:${sub}`;
    if (keptModules.has(key)) continue;
    keptModules.add(key);
    queue.push(`${pkgByName.get(pkgName).root}/${mod.path}`);
  }
};

const collectKeptWebGameScope = (ws, keptExports, showcaseFiles) => {
  const keptEntries = new Set(
    keptExports.map((e) => `${e.entry.packageName}:${e.entry.entryName}`),
  );
  const pkgByName = new Map(ws.packages.map((p) => [p.name, p]));
  const keptModules = new Set();
  const queue = [];
  for (const pkg of ws.packages) {
    for (const e of pkg.manifest.entries) {
      if (entryMatchesKept(pkg, e, keptEntries, showcaseFiles)) queue.push(`${pkg.root}/${e.path}`);
    }
  }
  while (queue.length > 0) {
    scanWebGameImports(queue.pop(), showcaseFiles, pkgByName, keptModules, queue);
  }
  return { keptEntries, keptModules };
};

const filterWebGamePackage = (pkg, scope, keptFiles, showcaseFiles) => {
  const entries = pkg.manifest.entries.filter((e) =>
    entryMatchesKept(pkg, e, scope.keptEntries, showcaseFiles),
  );
  const modules = (pkg.manifest.modules ?? []).filter((m) =>
    scope.keptModules.has(`${pkg.name}:${m.subpath}`),
  );
  if (entries.length === 0 && modules.length === 0) return null;
  for (const e of entries) keptFiles.add(`${pkg.root}/${e.path}`);
  for (const m of modules) keptFiles.add(`${pkg.root}/${m.path}`);
  return { ...pkg, manifest: { ...pkg.manifest, entries, modules } };
};

const buildWebGameAssets = (showcaseFiles) => {
  const ws = JSON.parse(showcaseFiles['.ashfoxworkspace'].toString('utf8'));
  const pack = (ws.packs ?? []).find((p) => p.name === 'voxel_game');
  if (!pack) throw new Error('Missing voxel_game pack in showcase/.ashfoxworkspace');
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
zip('web-game.zip', webGame);
process.stdout.write('User downloads ready: ' + out + '\n');
