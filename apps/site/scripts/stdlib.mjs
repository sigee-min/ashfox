import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { compareText } from '@ashfox/internal-contracts';

const require = createRequire(import.meta.url);
const { listShowcaseWorkspaces } = require('../../../scripts/landing/workspaces.js');
const execFileAsync = promisify(execFile);

export const buildStdlibCatalog = async ({ repoRoot, catalog }) => {
  const cliPath = path.join(repoRoot, 'apps', 'cli', 'dist', 'ashfox.cjs');
  if (!existsSync(cliPath)) {
    throw new Error(`Missing CLI bundle at ${cliPath}; run npm run build:cli first.`);
  }
  const workspaceArgs = listShowcaseWorkspaces(repoRoot).flatMap((wsPath) => [
    '--workspace',
    wsPath,
  ]);
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, 'library', 'std', 'catalog', ...workspaceArgs, '--json'],
    { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout);
  if (!parsed?.ok) throw new Error('CLI command failed: ashfox library std catalog');
  const catalogIdsBySource = new Map();
  for (const entry of catalog) {
    if (!entry.sourcePath) continue;
    const ids = catalogIdsBySource.get(entry.sourcePath) ?? [];
    ids.push(entry.id);
    catalogIdsBySource.set(entry.sourcePath, ids);
  }
  return [...(parsed.result.modules || [])]
    .sort((a, b) => compareText(a.specifier, b.specifier))
    .map((detail) => {
      const segments = detail.specifier.split('/');
      const usedByIds = new Set();
      for (const ref of detail.usedBy || []) {
        for (const entryId of catalogIdsBySource.get(ref.sourcePath) || []) usedByIds.add(entryId);
      }
      return {
        specifier: detail.specifier,
        id: segments.slice(1).join('/'),
        logicalPath: detail.logicalPath,
        domain: detail.domain,
        category: detail.category,
        module: segments.length === 3 ? segments[2] : segments.slice(3).join('/'),
        unitId: detail.unitId,
        imports: detail.imports || [],
        exports: detail.detailedExports || [],
        params: detail.detailedParams || [],
        usedBy: [...usedByIds].sort(compareText),
        source: detail.source,
      };
    });
};
