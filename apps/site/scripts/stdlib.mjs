import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareText } from '@ashfox/internal-contracts';

const execFileAsync = promisify(execFile);

const listShowcaseWorkspaces = async (repoRoot) => {
  const workspaces = ['docs/showcase/.ashfoxworkspace'];
  const packsDir = path.join(repoRoot, 'docs/showcase', 'packs');
  if (!existsSync(packsDir)) return workspaces;
  const dirents = await readdir(packsDir, { withFileTypes: true });
  const packPaths = dirents
    .filter(
      (dirent) =>
        dirent.isDirectory() && existsSync(path.join(packsDir, dirent.name, '.ashfoxworkspace')),
    )
    .map((dirent) => path.posix.join('docs/showcase/packs', dirent.name, '.ashfoxworkspace'))
    .sort(compareText);
  return [...workspaces, ...packPaths];
};

const buildCatalogIdsBySource = (catalog) => {
  const map = new Map();
  for (const entry of catalog) {
    if (!entry.sourcePath) continue;
    const ids = map.get(entry.sourcePath) ?? [];
    ids.push(entry.id);
    map.set(entry.sourcePath, ids);
  }
  return map;
};

const runCliJson = async (cliPath, repoRoot, args) => {
  const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);
  if (!parsed?.ok) {
    throw new Error(`CLI command failed: ashfox ${args.join(' ')}`);
  }
  return parsed.result;
};

const toCatalogEntry = (detail, catalogIdsBySource) => {
  const segments = detail.specifier.split('/');
  const id = segments.slice(1).join('/');
  const moduleName = segments.length === 3 ? segments[2] : segments.slice(3).join('/');
  const usedByIds = new Set();
  for (const ref of detail.usedBy || []) {
    for (const entryId of catalogIdsBySource.get(ref.sourcePath) || []) {
      usedByIds.add(entryId);
    }
  }
  return {
    specifier: detail.specifier,
    id,
    logicalPath: detail.logicalPath,
    domain: detail.domain,
    category: detail.category,
    module: moduleName,
    unitId: detail.unitId,
    imports: detail.imports || [],
    exports: detail.detailedExports || [],
    params: detail.detailedParams || [],
    usedBy: [...usedByIds].sort(compareText),
    source: detail.source,
  };
};

export const buildStdlibCatalog = async ({ repoRoot, catalog }) => {
  const cliPath = path.join(repoRoot, 'apps', 'cli', 'dist', 'ashfox.cjs');
  if (!existsSync(cliPath)) {
    throw new Error(`Missing CLI bundle at ${cliPath}; run npm run build:cli first.`);
  }
  const workspaces = await listShowcaseWorkspaces(repoRoot);
  const workspaceArgs = workspaces.flatMap((wsPath) => ['--workspace', wsPath]);
  const result = await runCliJson(cliPath, repoRoot, [
    'library',
    'std',
    'catalog',
    ...workspaceArgs,
    '--json',
  ]);
  const catalogIdsBySource = buildCatalogIdsBySource(catalog);
  return [...(result.modules || [])]
    .sort((a, b) => compareText(a.specifier, b.specifier))
    .map((detail) => toCatalogEntry(detail, catalogIdsBySource));
};
