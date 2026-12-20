'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ASSET_CATALOG } = require('../catalog.js');
const {
  collectExportDirectories,
  ensureCliBuilt,
  listShowcaseWorkspaces,
} = require('../workspaces.js');
const { inspectGlbMeta } = require('./inspect');
const { galleryDomain } = require('../domains');
const catalogFileStem = (id) => id.replaceAll('_', '-');

// The CLI verifies the complete world inventory before publishing its export mirror.
const collectWorldPackage = ({ directory, files }, outputRelDir) => {
  const manifestRel = files.find((file) => file.endsWith('.world.json'));
  if (!manifestRel) throw new Error(`Missing world manifest in ${directory}`);
  const manifestBytes = fs.readFileSync(path.join(directory, manifestRel));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const extraFiles = [];
  const lodSet = new Set();
  let triangles = 0;
  let vertices = 0;
  let byteLength = manifestBytes.byteLength;
  for (const file of files) {
    if (file === manifestRel) continue;
    const bytes = fs.readFileSync(path.join(directory, file));
    extraFiles.push({ outPath: path.posix.join(outputRelDir, file), bytes });
    byteLength += bytes.byteLength;
    if (!file.endsWith('.glb')) continue;
    const meta = inspectGlbMeta(bytes);
    triangles += meta.triangles;
    vertices += meta.vertices;
    for (const lod of meta.lods) lodSet.add(lod);
  }
  const lods = ['LOD0', 'LOD1', 'LOD2'].filter((tier) => lodSet.has(tier));
  const structureIds = [
    ...new Set(
      (manifest.settlements || []).flatMap((s) => (s.placements || []).map((p) => p.structure)),
    ),
  ].sort();
  return {
    outputFile: path.posix.join(outputRelDir, manifestRel),
    bytes: manifestBytes,
    extraFiles,
    structureIds,
    worldMeta: {
      triangles,
      vertices,
      lods,
      clips: [],
      chunks: (manifest.chunks || []).length,
      worldSize: manifest.size,
      byteLength,
      ...(manifest.edge ? { edge: manifest.edge } : {}),
    },
  };
};

const syncWorkspaceCaches = (root, temp, workspaces) => {
  if (process.env.ASHFOX_NO_CACHE === '1') return;
  for (const rel of workspaces) {
    const wsDir = path.dirname(rel);
    const srcCache = path.join(temp, wsDir, '.ashfox-cache');
    if (!fs.existsSync(srcCache)) continue;
    const dstCache = path.join(root, wsDir, '.ashfox-cache');
    fs.rmSync(dstCache, { recursive: true, force: true });
    fs.cpSync(srcCache, dstCache, { recursive: true });
  }
};

const buildCompiledRecord = (entry, built) => {
  const { directory: dir, kind, metadata, sourcePath } = built;
  const domain = kind === 'sprite' && metadata?.profile === 'tile' ? 'tile' : kind;
  const { format } = galleryDomain(domain);
  const stem = catalogFileStem(entry.id);
  if (format === 'world') {
    return { domain, sourcePath, ...collectWorldPackage(built, `worlds/${stem}`) };
  }
  const outputFile = `${stem}.${format}`;
  const base = { domain, sourcePath, outputFile };
  if (format === 'glb') {
    const extraFiles = [];
    if (domain === 'structure') {
      const structJsonPath = path.join(dir, `${entry.id}.structure.json`);
      if (fs.existsSync(structJsonPath)) {
        extraFiles.push({
          outPath: outputFile.replace(/\.glb$/u, '.structure.json'),
          bytes: fs.readFileSync(structJsonPath),
        });
      }
    }
    return { ...base, bytes: fs.readFileSync(path.join(dir, `${entry.id}.glb`)), extraFiles };
  }
  if (format === 'png') {
    const spriteJsonPath = path.join(dir, `${entry.id}.sprite.json`);
    const spriteJson = fs.existsSync(spriteJsonPath)
      ? JSON.parse(fs.readFileSync(spriteJsonPath, 'utf8'))
      : null;
    return {
      ...base,
      bytes: fs.readFileSync(path.join(dir, `${entry.id}.png`)),
      spriteProfile: metadata.profile,
      spriteFilter: built.spriteFilter,
      nineSlice: spriteJson?.nineSlice ?? null,
    };
  }
  const altPath = path.join(dir, entry.id, 'alternate.wav');
  const altBytes = fs.existsSync(altPath) ? fs.readFileSync(altPath) : null;
  const loop = Boolean(metadata?.variants?.some((v) => v.playback?.kind === 'loop'));
  return {
    ...base,
    bytes: fs.readFileSync(path.join(dir, entry.id, 'base.wav')),
    altBytes,
    loop,
    waveFile: `${stem}.svg`,
    alternateFile: altBytes ? `${stem}-alternate.wav` : null,
    alternateWaveFile: altBytes ? `${stem}-alternate.svg` : null,
  };
};

const compilePrivateWorldStructures = (root, temp, stem, missingIds, wsPath) => {
  const ws = JSON.parse(fs.readFileSync(path.join(temp, wsPath), 'utf8'));
  const structPkg = ws.packages.find((pkg) => pkg.name === 'structures');
  if (!structPkg) throw new Error(`Missing structures package for ${stem}`);
  const needed = new Set(missingIds);
  const promoted = (structPkg.manifest.modules || []).filter((m) =>
    needed.has(path.posix.basename(m.path, '.ashfox')),
  );
  if (promoted.length !== needed.size) {
    const found = new Set(promoted.map((m) => path.posix.basename(m.path, '.ashfox')));
    const absent = [...needed].filter((id) => !found.has(id));
    throw new Error(`Missing private structure module(s) for ${stem}: ${absent.join(', ')}`);
  }
  const entries = promoted.map((m) => ({
    name: path.posix.basename(m.path, '.ashfox'),
    path: m.path,
  }));
  const wsCopy = {
    format: ws.format,
    version: ws.version,
    name: `${stem}_structures`,
    packages: ws.packages.map((p) =>
      p.name !== 'structures'
        ? p
        : {
            ...p,
            manifest: {
              ...p.manifest,
              entries: [...p.manifest.entries, ...entries],
              modules: (p.manifest.modules || []).filter(
                (m) => !needed.has(path.posix.basename(m.path, '.ashfox')),
              ),
            },
          },
    ),
    include: ws.include,
    ignore: ws.ignore,
    build: { directory: 'dist/build' },
    exports: entries.map((e) => ({
      name: e.name,
      entry: { packageName: 'structures', entryName: e.name },
      format: 'glb',
      directory: `dist/structures/${e.name}`,
    })),
  };
  const cfgPath = path.join(temp, wsPath);
  fs.writeFileSync(cfgPath, JSON.stringify(wsCopy));
  const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');
  const raw = execFileSync(process.execPath, [cli, 'build', cfgPath, '--json'], {
    cwd: temp,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const built = JSON.parse(raw).result;
  const extraFiles = [];
  const privateStructures = {};
  for (const exp of built.exports) {
    const outPath = path.posix.join(`worlds/${stem}/structures`, `${exp.id}.glb`);
    const bytes = fs.readFileSync(path.join(exp.directory, `${exp.id}.glb`));
    extraFiles.push({ outPath, bytes });
    privateStructures[exp.id] = { outPath, bytes };
  }
  return { extraFiles, privateStructures };
};

const compileAllAssets = async (root, temp) => {
  ensureCliBuilt(root);
  const showcaseRoot = path.join(root, 'docs/showcase');
  fs.cpSync(showcaseRoot, path.join(temp, 'docs/showcase'), {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(showcaseRoot, src).replace(/\\/g, '/');
      return rel === '' || (rel !== 'dist' && !rel.startsWith('dist/'));
    },
  });
  const workspaces = listShowcaseWorkspaces(root);
  const byId = await collectExportDirectories(workspaces, temp);
  syncWorkspaceCaches(root, temp, workspaces);
  const catalogStructureIds = new Set(
    ASSET_CATALOG.filter(
      (e) => e.category === 'structure' || byId.get(e.id)?.kind === 'structure',
    ).map((e) => e.id),
  );
  const compiled = new Map();
  for (const entry of ASSET_CATALOG) {
    const built = byId.get(entry.id);
    if (!built) throw new Error(`Missing showcase export ${entry.id}`);
    const record = buildCompiledRecord(entry, built);
    if (record.domain === 'world' && record.structureIds.length > 0) {
      const missing = record.structureIds.filter((id) => !catalogStructureIds.has(id));
      if (missing.length > 0) {
        const extra = compilePrivateWorldStructures(
          root,
          temp,
          catalogFileStem(entry.id),
          missing,
          workspaces[0],
        );
        record.extraFiles.push(...extra.extraFiles);
        record.privateStructures = extra.privateStructures;
      }
    }
    compiled.set(entry.id, record);
  }
  return compiled;
};

module.exports = {
  catalogFileStem,
  collectWorldPackage,
  compileAllAssets,
};
