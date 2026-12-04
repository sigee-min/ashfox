'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ASSET_CATALOG } = require('../catalog.js');
const { collectExportDirectories, listShowcaseWorkspaces } = require('../workspaces.js');
const { inspectGlbMeta } = require('./inspect');

const GLB_DOMAINS = new Set(['model', 'structure', 'vfx']);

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
    pushAssetFile(`chunks/c_${chunk.cx}_${chunk.cz}.glb`, true);
    pushAssetFile(`chunks/c_${chunk.cx}_${chunk.cz}.meta.json`, false);
    // Height bins feed the viewer's terrain sampler and physics heightfield colliders.
    pushAssetFile(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, false);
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
      worldSize: manifest.size || 256,
      byteLength: totalGlbBytes + manifestBytes.byteLength,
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

const compileAllAssets = async (root, temp) => {
  const showcaseRoot = path.join(root, 'showcase');
  fs.cpSync(showcaseRoot, path.join(temp, 'showcase'), {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(showcaseRoot, src).replace(/\\/g, '/');
      return (
        rel === '' ||
        (rel !== 'demo' && !rel.startsWith('demo/') && rel !== 'dist' && !rel.startsWith('dist/'))
      );
    },
  });
  // Main showcase plus every per-game pack workspace under showcase/packs/*.
  const workspaces = listShowcaseWorkspaces(root);
  const byId = await collectExportDirectories(workspaces, temp);
  syncWorkspaceCaches(root, temp, workspaces);
  const compiled = new Map();
  for (const entry of ASSET_CATALOG) {
    const expId = entry.exportId || entry.id;
    const dir = byId.get(expId);
    if (!dir) throw new Error(`Missing showcase export ${expId} for ${entry.id}`);
    if (GLB_DOMAINS.has(entry.domain)) {
      compiled.set(entry.id, { bytes: fs.readFileSync(path.join(dir, `${expId}.glb`)) });
    } else if (entry.domain === 'world') {
      compiled.set(entry.id, collectWorldPackage(dir, expId, path.posix.dirname(entry.outputFile)));
    } else if (entry.domain === 'sprite' || entry.domain === 'tile') {
      const spriteJsonPath = path.join(dir, `${expId}.sprite.json`);
      const spriteJson = fs.existsSync(spriteJsonPath)
        ? JSON.parse(fs.readFileSync(spriteJsonPath, 'utf8'))
        : null;
      compiled.set(entry.id, { bytes: fs.readFileSync(path.join(dir, `${expId}.png`)), spriteJson });
    } else if (entry.domain === 'sound') {
      const altPath = path.join(dir, expId, 'alternate.wav');
      compiled.set(entry.id, {
        bytes: fs.readFileSync(path.join(dir, expId, 'base.wav')),
        altBytes: fs.existsSync(altPath) ? fs.readFileSync(altPath) : null,
      });
    }
  }
  return compiled;
};

const copyThumbnails = (outDir, thumbsSourceDir) => {
  const thumbOut = path.join(outDir, 'thumbs');
  fs.mkdirSync(thumbOut, { recursive: true });
  for (const entry of ASSET_CATALOG) {
    if (!GLB_DOMAINS.has(entry.domain) && entry.domain !== 'world') continue;
    const filename = `${entry.slug}.png`;
    const src = path.join(thumbsSourceDir, filename);
    if (!fs.existsSync(src)) {
      throw new Error(`Missing studio thumbnail ${src} for ${entry.id}. Run thumbs.js first.`);
    }
    fs.copyFileSync(src, path.join(thumbOut, filename));
  }
};

module.exports = {
  GLB_DOMAINS,
  compileAllAssets,
  copyThumbnails,
};
