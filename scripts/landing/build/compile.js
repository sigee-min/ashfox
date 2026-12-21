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
const { extractInteriorPropsGlb } = require('./interiorProps');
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

const collectWorldPlacedStructureIds = (ws, wsDirRel, temp) => {
  const placed = new Set();
  const worldsPkg = (ws.packages || []).find((pkg) => pkg.name === 'worlds');
  if (!worldsPkg) return placed;
  for (const entry of worldsPkg.manifest?.entries || []) {
    const worldAbs = path.join(temp, wsDirRel, worldsPkg.root, entry.path);
    const src = fs.readFileSync(worldAbs, 'utf8');
    const aliases = new Map();
    for (const match of src.matchAll(/\bimport\s+"([^"]+\.ashfox)"\s+as\s+([A-Za-z_]\w*)\s*;/gu)) {
      const target = path.posix.join(path.posix.dirname(entry.path), match[1]);
      aliases.set(match[2], path.posix.basename(target, '.ashfox'));
    }
    for (const block of src.matchAll(/\bbuildings\s*\{([\s\S]*?)\n\s*\}/gu)) {
      for (const useMatch of block[1].matchAll(/\buse\s+[A-Za-z_]\w*\s*:\s*([A-Za-z_]\w*)/gu)) {
        const id = aliases.get(useMatch[1]) ?? useMatch[1];
        placed.add(id);
      }
    }
  }
  return placed;
};

const promotePrivateStructures = (ws, rel, temp) => {
  const structPkg = (ws.packages || []).find((pkg) => pkg.name === 'structures');
  if (!structPkg?.manifest?.modules?.length) return ws;
  const needed = collectWorldPlacedStructureIds(ws, path.posix.dirname(rel), temp);
  if (needed.size === 0) return ws;
  const existing = new Set((structPkg.manifest.entries || []).map((item) => item.name));
  const promoted = structPkg.manifest.modules
    .map((mod) => ({ mod, name: path.posix.basename(mod.path, '.ashfox') }))
    .filter(({ name }) => needed.has(name) && !existing.has(name));
  if (promoted.length === 0) return ws;
  const promotedNames = new Set(promoted.map((item) => item.name));
  const entries = promoted.map(({ mod, name }) => ({ name, path: mod.path }));
  return {
    ...ws,
    packages: ws.packages.map((pkg) =>
      pkg.name !== 'structures'
        ? pkg
        : {
            ...pkg,
            manifest: {
              ...pkg.manifest,
              entries: [...(pkg.manifest.entries || []), ...entries],
              modules: (pkg.manifest.modules || []).filter(
                (mod) => !promotedNames.has(path.posix.basename(mod.path, '.ashfox')),
              ),
            },
          },
    ),
    exports: [
      ...(ws.exports || []),
      ...entries.map((entry) => ({
        name: entry.name,
        entry: { packageName: 'structures', entryName: entry.name },
        format: 'glb',
        directory: `dist/structures/${entry.name}`,
      })),
    ],
  };
};

const packageWorldPrivateStructures = (byId, stem, missingIds) => {
  const extraFiles = [];
  const privateStructures = {};
  for (const id of missingIds) {
    const built = byId.get(id);
    if (!built || built.kind !== 'structure') {
      throw new Error(`Missing private structure module(s) for ${stem}: ${id}`);
    }
    const outPath = path.posix.join(`worlds/${stem}/structures`, `${id}.glb`);
    const bytes = fs.readFileSync(path.join(built.directory, `${id}.glb`));
    extraFiles.push({ outPath, bytes });
    privateStructures[id] = { outPath, bytes };
  }
  return { extraFiles, privateStructures };
};

const packageWorldInteriorSidecars = (byId, stem, structureIds) => {
  const interiorFiles = [];
  const structureInteriors = {};
  for (const id of structureIds) {
    const built = byId.get(id);
    if (!built || built.kind !== 'structure') continue;
    const srcBytes = fs.readFileSync(path.join(built.directory, `${id}.glb`));
    const interiorBytes = extractInteriorPropsGlb(srcBytes);
    if (!interiorBytes) continue;
    const outPath = path.posix.join(`worlds/${stem}/interiors`, `${id}.glb`);
    interiorFiles.push({ outPath, bytes: interiorBytes });
    structureInteriors[id] = { outPath, bytes: interiorBytes };
  }
  return { interiorFiles, structureInteriors };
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
  const byId = await collectExportDirectories(workspaces, temp, {
    prepareWorkspace: promotePrivateStructures,
  });
  syncWorkspaceCaches(root, temp, workspaces);
  const catalogIds = new Set(ASSET_CATALOG.map((e) => e.id));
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
      const stem = catalogFileStem(entry.id);
      const missing = record.structureIds.filter(
        (id) => !catalogStructureIds.has(id) && !catalogIds.has(id),
      );
      if (missing.length > 0) {
        const extra = packageWorldPrivateStructures(byId, stem, missing);
        record.extraFiles.push(...extra.extraFiles);
        record.privateStructures = extra.privateStructures;
      }
      const interiors = packageWorldInteriorSidecars(byId, stem, record.structureIds);
      record.interiorFiles = interiors.interiorFiles;
      record.structureInteriors = interiors.structureInteriors;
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
