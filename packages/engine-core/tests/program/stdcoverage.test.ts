import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractSourceImports,
  isVirtualLibrarySpecifier,
  readDirectoryWorkspace,
  virtualLibrarySpecifierFromPath,
} from '../../src';
import { WORLD_STD_TILE_SOURCES } from '../../src/export/targets/gltf/world/stdTileSources';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const STD_ROOT = path.join(REPO_ROOT, 'library', 'std');
const SHOWCASE_ROOT = path.join(REPO_ROOT, 'showcase');

const collectStdModules = (dir: string, rel = '', out = new Set<string>()): Set<string> => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectStdModules(full, next, out);
    else if (entry.isFile() && entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.add(spec);
    }
  }
  return out;
};

const buildModuleAliasMap = (workspaceSource: string): Map<string, string> => {
  const config = readDirectoryWorkspace(workspaceSource);
  const aliases = new Map<string, string>();
  for (const pkg of config.packages) {
    for (const mod of pkg.manifest.modules) {
      const subpath = mod.subpath.replace(/^\.\//u, '');
      const relPath = pkg.root ? `${pkg.root}/${mod.path}` : mod.path;
      aliases.set(`${pkg.name}/${subpath}`, path.posix.normalize(relPath));
    }
  }
  return aliases;
};

// The showcase is split into the main workspace plus per-game pack workspaces under
// showcase/packs/<name>/ (each workspace has its own source-size budget).
const showcaseWorkspaceRoots = (): string[] => {
  const packsRoot = path.join(SHOWCASE_ROOT, 'packs');
  const packs = fs.existsSync(packsRoot)
    ? fs
        .readdirSync(packsRoot, { withFileTypes: true })
        .filter((dirent) => dirent.isDirectory())
        .map((dirent) => path.join(packsRoot, dirent.name))
        .filter((root) => fs.existsSync(path.join(root, '.ashfoxworkspace')))
        .sort()
    : [];
  return [SHOWCASE_ROOT, ...packs];
};

const collectWorkspaceStdImports = (root: string, coveredStd: Set<string>): void => {
  const wsSource = fs.readFileSync(path.join(root, '.ashfoxworkspace'), 'utf8');
  const config = readDirectoryWorkspace(wsSource);
  const aliases = buildModuleAliasMap(wsSource);
  const queue: string[] = [];
  for (const pkg of config.packages) {
    for (const entry of pkg.manifest.entries) {
      queue.push(path.posix.normalize(pkg.root ? `${pkg.root}/${entry.path}` : entry.path));
    }
  }
  const seenFiles = new Set<string>(queue);
  while (queue.length > 0) {
    const rel = queue.pop()!;
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
    for (const spec of extractSourceImports(source)) {
      if (isVirtualLibrarySpecifier(spec)) {
        coveredStd.add(spec);
        continue;
      }
      const next =
        spec.startsWith('./') || spec.startsWith('../')
          ? path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
          : aliases.get(spec);
      if (next && !seenFiles.has(next)) {
        seenFiles.add(next);
        queue.push(next);
      }
    }
  }
};

// Terrain tile modules feed the world atlas, which every showcase world export compiles.
const collectShowcaseStdImports = (): Set<string> => {
  const coveredStd = new Set<string>();
  for (const root of showcaseWorkspaceRoots()) collectWorkspaceStdImports(root, coveredStd);
  if (
    fs.readdirSync(path.join(SHOWCASE_ROOT, 'assets', 'worlds')).some((f) => f.endsWith('.ashfox'))
  ) {
    for (const logicalPath of Object.keys(WORLD_STD_TILE_SOURCES)) {
      coveredStd.add(logicalPath.replace(/^library\//u, '').replace(/\.ashfox$/u, ''));
    }
  }
  return coveredStd;
};

const stdModules = collectStdModules(STD_ROOT);
assert.equal(stdModules.size, 218, `Expected 218 std/ modules, got ${stdModules.size}`);

const covered = collectShowcaseStdImports();
const uncovered = [...stdModules].filter((spec) => !covered.has(spec)).sort();
assert.deepEqual(uncovered, [], `Uncovered std/ modules in showcase/: ${uncovered.join(', ')}`);

console.log(
  `stdcoverage: 100% (${covered.size}/${stdModules.size}) std/ modules covered from showcase/`,
);
