'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ASSET_CATALOG } = require('../catalog.js');
const {
  collectExportDirectories,
  ensureCliBuilt,
  listShowcaseWorkspaces,
} = require('../workspaces.js');
const { inspectGlbMeta } = require('./inspect');
const { worldChunkFile } = require('../../../packages/library/sdk/spec/worldManifest.ts');

const GLB_DOMAINS = new Set(['model', 'structure', 'vfx']);
const catalogFileStem = (id) => id.replaceAll('_', '-');

const deriveOutputFile = (domain, id) => {
  const stem = catalogFileStem(id);
  if (GLB_DOMAINS.has(domain)) return `${stem}.glb`;
  if (domain === 'world') return `worlds/${stem}/${id}.world.json`;
  if (domain === 'sound') return `${stem}.wav`;
  return `${stem}.png`;
};

const collectWorldPackage = (dir, expId, outputRelDir) => {
  const manifestRel = `${expId}.world.json`;
  const manifestBytes = fs.readFileSync(path.join(dir, manifestRel));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const extraFiles = [];
  const lodSet = new Set();
  let triangles = 0;
  let vertices = 0;
  let totalGlbBytes = 0;

  const pushAssetFile = (relPath, countGlb = false) => {
    const abs = path.join(dir, relPath);
    if (!fs.existsSync(abs)) return;
    const bytes = fs.readFileSync(abs);
    extraFiles.push({ outPath: path.posix.join(outputRelDir, relPath), bytes });
    if (countGlb) {
      totalGlbBytes += bytes.byteLength;
      const meta = inspectGlbMeta(bytes);
      triangles += meta.triangles;
      vertices += meta.vertices;
      for (const lod of meta.lods) lodSet.add(lod);
    }
  };

  if (manifest.horizonFile) pushAssetFile(manifest.horizonFile, true);
  if (manifest.canopyFile) pushAssetFile(manifest.canopyFile, true);
  // Chunk GLBs reference the shared terrain atlas by relative URI instead of embedding it.
  for (const rel of manifest.textureFiles || []) {
    pushAssetFile(rel, false);
    const abs = path.join(dir, rel);
    if (fs.existsSync(abs)) totalGlbBytes += fs.statSync(abs).size;
  }
  for (const chunk of manifest.chunks || []) {
    pushAssetFile(worldChunkFile(chunk.cx, chunk.cz, 'glb'), true);
    pushAssetFile(worldChunkFile(chunk.cx, chunk.cz, 'meta'), false);
    // Height bins feed the world loader's terrain height metadata.
    pushAssetFile(worldChunkFile(chunk.cx, chunk.cz, 'height'), false);
  }
  const lods = ['LOD0', 'LOD1', 'LOD2'].filter((tier) => lodSet.has(tier));
  const structureIds = [
    ...new Set(
      (manifest.settlements || []).flatMap((s) => (s.placements || []).map((p) => p.structure)),
    ),
  ].sort();
  return {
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
      byteLength: totalGlbBytes + manifestBytes.byteLength,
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
  const outputFile = deriveOutputFile(domain, entry.id);
  const base = { domain, sourcePath, outputFile };
  if (GLB_DOMAINS.has(domain)) {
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
  if (domain === 'world') {
    return { ...base, ...collectWorldPackage(dir, entry.id, path.posix.dirname(outputFile)) };
  }
  if (domain === 'sprite' || domain === 'tile') {
    const spriteJsonPath = path.join(dir, `${entry.id}.sprite.json`);
    const spriteJson = fs.existsSync(spriteJsonPath)
      ? JSON.parse(fs.readFileSync(spriteJsonPath, 'utf8'))
      : null;
    return {
      ...base,
      bytes: fs.readFileSync(path.join(dir, `${entry.id}.png`)),
      spriteProfile: metadata.profile,
      nineSlice: spriteJson?.nineSlice ?? null,
    };
  }
  const stem = catalogFileStem(entry.id);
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
  const compiled = new Map();
  for (const entry of ASSET_CATALOG) {
    const built = byId.get(entry.id);
    if (!built) throw new Error(`Missing showcase export ${entry.id}`);
    compiled.set(entry.id, buildCompiledRecord(entry, built));
  }
  return compiled;
};

module.exports = {
  GLB_DOMAINS,
  catalogFileStem,
  collectWorldPackage,
  compileAllAssets,
};
