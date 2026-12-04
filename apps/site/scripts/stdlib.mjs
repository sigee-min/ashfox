import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CLI_CONCURRENCY = 16;

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const extractSourceImports = (source) => {
  const imports = [];
  for (const match of source.matchAll(/^\s*import\s+"([^"]+)"/gmu)) {
    imports.push(match[1]);
  }
  return imports;
};

const buildWorkspacePackageMap = async (repoRoot) => {
  const workspacePath = path.join(repoRoot, 'showcase', '.ashfoxworkspace');
  const workspace = JSON.parse(await readFile(workspacePath, 'utf8'));
  return new Map((workspace.packages || []).map((pkg) => [pkg.name, pkg]));
};

const resolveShowcaseImport = (ownerPath, specifier, pkgMap) => {
  if (specifier.startsWith('std/')) return { std: specifier };
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const resolved = path.posix.normalize(
      path.posix.join(path.posix.dirname(ownerPath), specifier),
    );
    return { file: resolved };
  }
  const [pkgName, ...rest] = specifier.split('/');
  const pkg = pkgMap.get(pkgName);
  if (!pkg) return null;
  const subpath = `./${rest.join('/')}`;
  const mod = (pkg.manifest?.modules || []).find((entry) => entry.subpath === subpath);
  if (!mod) return null;
  return { file: path.posix.join('showcase', pkg.root, mod.path) };
};

const readWorldTileSpecifiers = async (repoRoot) => {
  const file = path.join(
    repoRoot,
    'packages/engine-core/src/export/targets/gltf/world/stdTileSources.ts',
  );
  const text = existsSync(file) ? await readFile(file, 'utf8') : '';
  return [...text.matchAll(/'library\/(std\/sprite\/tile\/[^']+)\.ashfox':/gu)].map((m) => m[1]);
};

const recordWorldTileUsage = (catalog, worldTileSpecs, usedBy) => {
  for (const entry of catalog) {
    if (entry.domain !== 'world') continue;
    for (const spec of worldTileSpecs) {
      if (!usedBy.has(spec)) usedBy.set(spec, new Set());
      usedBy.get(spec).add(entry.id);
    }
  }
};

const buildUsedByMap = async (repoRoot, catalog) => {
  const pkgMap = await buildWorkspacePackageMap(repoRoot);
  const usedBy = new Map();
  const fileCache = new Map();

  const readCached = async (relPath) => {
    if (fileCache.has(relPath)) return fileCache.get(relPath);
    const full = path.join(repoRoot, relPath);
    const content = existsSync(full) ? await readFile(full, 'utf8') : '';
    fileCache.set(relPath, content);
    return content;
  };

  for (const entry of catalog) {
    if (!entry.sourcePath) continue;
    const seen = new Set([entry.sourcePath]);
    const queue = [entry.sourcePath];
    while (queue.length > 0) {
      const current = queue.pop();
      const source = await readCached(current);
      for (const spec of extractSourceImports(source)) {
        const resolved = resolveShowcaseImport(current, spec, pkgMap);
        if (!resolved) continue;
        if (resolved.std) {
          if (!usedBy.has(resolved.std)) usedBy.set(resolved.std, new Set());
          usedBy.get(resolved.std).add(entry.id);
        } else if (resolved.file && !seen.has(resolved.file)) {
          seen.add(resolved.file);
          queue.push(resolved.file);
        }
      }
    }
  }

  recordWorldTileUsage(catalog, await readWorldTileSpecifiers(repoRoot), usedBy);
  return new Map([...usedBy.entries()].map(([spec, ids]) => [spec, [...ids].sort(compareText)]));
};

const runCliJson = async (cliPath, repoRoot, args) => {
  const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout);
  if (!parsed?.ok) {
    throw new Error(`CLI command failed: ashfox ${args.join(' ')}`);
  }
  return parsed.result;
};

const toCatalogEntry = (detail, usedByMap) => {
  const segments = detail.specifier.split('/');
  const id = segments.slice(1).join('/');
  const moduleName = segments.slice(3).join('/');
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
    usedBy: usedByMap.get(detail.specifier) || [],
    source: detail.source,
  };
};

export const buildStdlibCatalog = async ({ repoRoot, catalog }) => {
  const cliPath = path.join(repoRoot, 'apps', 'cli', 'dist', 'ashfox.cjs');
  if (!existsSync(cliPath)) {
    throw new Error(`Missing CLI bundle at ${cliPath}; run npm run build:cli first.`);
  }

  const [listResult, usedByMap] = await Promise.all([
    runCliJson(cliPath, repoRoot, ['library', 'std', 'list', '--json']),
    buildUsedByMap(repoRoot, catalog),
  ]);

  const summaries = [...(listResult.modules || [])].sort((a, b) =>
    compareText(a.specifier, b.specifier),
  );
  const details = new Array(summaries.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < summaries.length) {
      const index = cursor;
      cursor += 1;
      const summary = summaries[index];
      const detail = await runCliJson(cliPath, repoRoot, [
        'library',
        'std',
        'show',
        summary.module,
        '--json',
      ]);
      details[index] = toCatalogEntry(detail, usedByMap);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CLI_CONCURRENCY, summaries.length) }, worker));
  return details;
};
