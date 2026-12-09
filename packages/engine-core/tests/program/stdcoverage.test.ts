import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  extractSourceImports,
  isVirtualLibrarySpecifier,
  readDirectoryWorkspace,
  virtualLibraryLogicalPath,
  virtualLibrarySpecifierFromPath,
} from '../../src';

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

// All showcase assets are consolidated under showcase/.
const showcaseWorkspaceRoots = (): string[] => [SHOWCASE_ROOT];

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

// Every std/ module is covered by showcase/ workspace imports (including transitive std/ imports).
const collectShowcaseStdImports = (): Set<string> => {
  const coveredStd = new Set<string>();
  for (const root of showcaseWorkspaceRoots()) collectWorkspaceStdImports(root, coveredStd);
  const stdQueue = [...coveredStd];
  while (stdQueue.length > 0) {
    const spec = stdQueue.pop()!;
    const full = path.join(REPO_ROOT, virtualLibraryLogicalPath(spec));
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
    for (const nextSpec of extractSourceImports(source)) {
      if (isVirtualLibrarySpecifier(nextSpec) && !coveredStd.has(nextSpec)) {
        coveredStd.add(nextSpec);
        stdQueue.push(nextSpec);
      }
    }
  }
  return coveredStd;
};

const stdModules = collectStdModules(STD_ROOT);
const stdSourceFiles = fs
  .readdirSync(STD_ROOT, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ashfox'));
assert.ok(stdSourceFiles.length > 0, 'Expected stdlib sources under library/std');
assert.equal(
  stdModules.size,
  stdSourceFiles.length,
  `Expected ${stdSourceFiles.length} std/ modules, got ${stdModules.size}`,
);
assert.ok(
  stdModules.has('std/sprite/tile/flora'),
  'Expected std/sprite/tile/flora in std/ modules',
);

const covered = collectShowcaseStdImports();
const uncovered = [...stdModules].filter((spec) => !covered.has(spec)).sort();
assert.deepEqual(uncovered, [], `Uncovered std/ modules in showcase/: ${uncovered.join(', ')}`);

console.log(
  `stdcoverage: 100% (${covered.size}/${stdModules.size}) std/ modules covered from showcase/`,
);
