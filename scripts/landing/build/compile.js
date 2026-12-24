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
const { galleryDomain } = require('../domains');
const {
  joinRegionalFile,
  readRegionalIndex,
  REGIONAL_INDEX_FILE,
  regionalHeaderFiles,
} = require('../../../packages/library/sdk/spec/regionalIndex.ts');
const POINTER = 'current.json';
const catalogFileStem = (id) => id.replaceAll('_', '-');

/**
 * The files of a published world as they stand: `current.json` and the generation it names, which
 * the build verified before it named it.
 */
const collectWorldPackage = ({ directory, files }, outputRelDir) => {
  const read = (file) => fs.readFileSync(path.join(directory, file));
  const pointer = read(POINTER);
  const { generation, indexParts } = JSON.parse(pointer.toString('utf8'));
  const under = `generations/${generation}/`;
  const joined = (ref) => Buffer.from(joinRegionalFile(ref, (name) => read(under + name)));
  const listed = joined({ path: REGIONAL_INDEX_FILE, parts: indexParts });
  const index = readRegionalIndex(listed.toString('utf8'));
  const { bounds, tileBlocks, blockMeters } = index.header;
  let byteLength = pointer.byteLength;
  let triangles = 0;
  let vertices = 0;
  const count = (glb) => {
    const meta = inspectGlbMeta(glb);
    triangles += meta.triangles;
    vertices += meta.vertices;
  };
  const extraFiles = files
    .filter((file) => file !== POINTER)
    .map((file) => {
      const bytes = read(file);
      byteLength += bytes.byteLength;
      return { outPath: path.posix.join(outputRelDir, file), bytes };
    });
  // A model may lie in parts, so it is counted from the whole the header names.
  for (const ref of regionalHeaderFiles(index.header)) {
    if (ref.path.endsWith('.glb')) count(joined(ref));
  }
  // The ground of the finest tiles is drawn from sections of their packs.
  for (const { level, pack, sections } of index.tiles.values()) {
    if (level !== 0) continue;
    const { offset, length } = sections.mesh;
    count(read(under + pack.path).subarray(offset, offset + length));
  }
  const across = Math.max(bounds.maxTx - bounds.minTx, bounds.maxTz - bounds.minTz);
  return {
    outputFile: path.posix.join(outputRelDir, POINTER),
    bytes: pointer,
    extraFiles,
    worldMeta: {
      triangles,
      vertices,
      lods: [],
      clips: [],
      worldSize: across * tileBlocks * blockMeters,
      byteLength,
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
  catalogFileStem,
  collectWorldPackage,
  compileAllAssets,
};
