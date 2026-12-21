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

const buildWorkspace = (temp, rel, configPath) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [cli, 'build', configPath || path.join(temp, rel), '--json'],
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

const collectExportDirectories = async (workspaces, temp, { prepareWorkspace } = {}) => {
  ensureCliBuilt();
  const configs = [];
  for (const rel of workspaces) {
    const abs = path.join(temp, rel);
    const originalWs = JSON.parse(fs.readFileSync(abs, 'utf8'));
    const buildWs = prepareWorkspace ? prepareWorkspace(originalWs, rel, temp) : originalWs;
    if (buildWs !== originalWs) fs.writeFileSync(abs, JSON.stringify(buildWs));
    configs.push({ rel, originalWs, buildWs });
  }
  const results = [];
  for (const cfg of configs) {
    results.push(await buildWorkspace(temp, cfg.rel, path.join(temp, cfg.rel)));
  }
  const byId = new Map();
  const owner = new Map();
  configs.forEach(({ rel, originalWs: ws, buildWs }, index) => {
    const res = results[index];
    const wsDirRel = path.posix.dirname(rel);
    const wsExportsById = new Map((buildWs.exports || []).map((item) => [item.name, item]));
    const catalog = JSON.parse(fs.readFileSync(res.catalogPath, 'utf8'));
    const catalogById = new Map((catalog.assets || []).map((item) => [item.id, item]));
    for (const exp of res.exports) {
      if (byId.has(exp.id))
        throw new Error(`Export ${exp.id} is declared by both ${owner.get(exp.id)} and ${rel}`);
      const catalogAsset = catalogById.get(exp.id);
      if (!catalogAsset) throw new Error(`Missing catalog entry for export ${exp.id}`);
      if (catalogAsset.kind === 'pack') continue;
      const wsExp = wsExportsById.get(exp.id);
      if (!wsExp) throw new Error(`Missing workspace declaration for export ${exp.id}`);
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
        sourcePath: resolveExportSourcePath(wsDirRel, buildWs, wsExp, temp),
      });
      owner.set(exp.id, rel);
    }
  });
  return byId;
};

module.exports = { ensureCliBuilt, listShowcaseWorkspaces, collectExportDirectories };
