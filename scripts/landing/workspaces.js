'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../..');
const cli = path.resolve(__dirname, '../../apps/cli/dist/ashfox.cjs');

/** Ensures the standalone CLI bundle exists before compiling showcase workspaces. */
const ensureCliBuilt = (root = repoRoot) => {
  const target = path.join(root, 'apps/cli/dist/ashfox.cjs');
  if (fs.existsSync(target)) return target;
  execFileSync(process.execPath, [path.join(root, 'apps/cli/build.js')], {
    cwd: root,
    stdio: 'inherit',
  });
  return target;
};

/** Single consolidated showcase workspace the landing catalog compiles. */
const listShowcaseWorkspaces = () => ['docs/showcase/.ashfoxworkspace'];

const buildWorkspace = (temp, rel) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'build', path.join(temp, rel), '--json'],
      { cwd: temp, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr || (stdout ? stdout.slice(-1000) : '') || error.message;
          reject(new Error(`ashfox build ${rel} failed: ${detail}`));
        } else resolve(JSON.parse(stdout).result);
      },
    );
  });

const resolveExportSourcePath = (wsDirRel, ws, exp, temp) => {
  const pkg = (ws.packages || []).find((item) => item.name === exp.entry.packageName);
  if (!pkg) throw new Error(`Missing package ${exp.entry.packageName} for export ${exp.name}`);
  const entries = pkg.manifest?.entries || [];
  const direct = entries.find((item) => item.name === exp.entry.entryName);
  if (direct) return path.posix.join(wsDirRel, pkg.root, direct.path);
  for (const item of entries) {
    const relPath = path.posix.join(wsDirRel, pkg.root, item.path);
    const src = fs.readFileSync(path.join(temp, relPath), 'utf8');
    for (const match of src.matchAll(/\bvariant\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gu)) {
      if (`${item.name}_${match[1]}` === exp.entry.entryName) return relPath;
    }
  }
  throw new Error(`Unable to resolve sourcePath for export ${exp.name}`);
};

const runWithConcurrency = async (items, limit, worker) => {
  const outcomes = new Array(items.length);
  let cursor = 0;
  const next = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      try {
        outcomes[idx] = { status: 'fulfilled', value: await worker(items[idx], idx) };
      } catch (reason) {
        outcomes[idx] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, next));
  return outcomes;
};

/**
 * Builds every workspace copied under `temp` and merges export id -> compiled directory,
 * bundle catalog metadata, and resolved sourcePath; ids must be unique.
 */
const collectExportDirectories = async (workspaces, temp) => {
  ensureCliBuilt();
  const settled = await runWithConcurrency(workspaces, 1, (rel) => buildWorkspace(temp, rel));
  const failure = settled.find((outcome) => outcome.status === 'rejected');
  if (failure) throw failure.reason;
  const results = settled.map((outcome) => outcome.value);
  const byId = new Map();
  const owner = new Map();
  workspaces.forEach((rel, index) => {
    const res = results[index];
    const ws = JSON.parse(fs.readFileSync(path.join(temp, rel), 'utf8'));
    const wsDirRel = path.posix.dirname(rel);
    const wsExportsById = new Map((ws.exports || []).map((item) => [item.name, item]));
    const catalog = JSON.parse(fs.readFileSync(res.catalogPath, 'utf8'));
    const catalogById = new Map((catalog.assets || []).map((item) => [item.id, item]));
    for (const exp of res.exports) {
      if (byId.has(exp.id)) {
        throw new Error(`Export ${exp.id} is declared by both ${owner.get(exp.id)} and ${rel}`);
      }
      const catalogAsset = catalogById.get(exp.id);
      if (!catalogAsset) {
        throw new Error(`Missing catalog entry for export ${exp.id}`);
      }
      if (catalogAsset.kind === 'pack') continue;
      const wsExp = wsExportsById.get(exp.id);
      if (!wsExp) {
        throw new Error(`Missing workspace declaration for export ${exp.id}`);
      }
      byId.set(exp.id, {
        directory: exp.directory,
        files: catalogAsset.files.map((file) => file.path.slice(`assets/${exp.id}/`.length)),
        kind: catalogAsset.kind,
        spriteFilter:
          ws.packs?.find(
            (pack) =>
              pack.format === 'game_assets' && pack.assets.some((asset) => asset.source === exp.id),
          )?.spriteFilter ?? 'linear',
        metadata: catalogAsset.metadata,
        sourcePath: resolveExportSourcePath(wsDirRel, ws, wsExp, temp),
      });
      owner.set(exp.id, rel);
    }
  });
  return byId;
};

module.exports = { ensureCliBuilt, listShowcaseWorkspaces, collectExportDirectories };
