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

const GLB_DOMAINS = new Set(['model', 'structure', 'vfx']);

const readWorldVistaConfig = (sourceFilePath) => {
  if (!sourceFilePath || !fs.existsSync(sourceFilePath)) return null;
  const source = fs.readFileSync(sourceFilePath, 'utf8');
  const edgeMatch = /\bedge\s*=\s*(ocean|landlocked)\b/u.exec(source);
  const vistaMatch = /\bpreview\s+vista\s*\{([^}]*)\}/u.exec(source);
  const vistaBody = vistaMatch ? vistaMatch[1] : '';
  const readNum = (key) => {
    const m = new RegExp(`\\b${key}\\s*=\\s*(-?\\d+(?:\\.\\d+)?)`, 'u').exec(vistaBody);
    return m ? Number(m[1]) : undefined;
  };
  return {
    edge: edgeMatch ? edgeMatch[1] : 'ocean',
    ...(readNum('azimuth') !== undefined ? { azimuth: readNum('azimuth') } : {}),
    ...(readNum('elevation') !== undefined ? { elevation: readNum('elevation') } : {}),
    ...(readNum('zoom') !== undefined ? { zoom: readNum('zoom') } : {}),
  };
};

const collectWorldPackage = (dir, expId, outputRelDir, sourceFilePath) => {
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
    // Height bins feed the world loader's terrain height metadata.
    pushAssetFile(`chunks/c_${chunk.cx}_${chunk.cz}.height.bin`, false);
  }
  const lods = ['LOD0', 'LOD1', 'LOD2'].filter((tier) => lodSet.has(tier));
  const structureIds = [
    ...new Set(
      (manifest.settlements || []).flatMap((s) => (s.placements || []).map((p) => p.structure)),
    ),
  ].sort();
  const vista = readWorldVistaConfig(sourceFilePath);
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
      ...(vista ? { vista } : {}),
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
  ensureCliBuilt(root);
  const showcaseRoot = path.join(root, 'showcase');
  fs.cpSync(showcaseRoot, path.join(temp, 'showcase'), {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(showcaseRoot, src).replace(/\\/g, '/');
      return rel === '' || (rel !== 'dist' && !rel.startsWith('dist/'));
    },
  });
  // Main showcase plus every pack workspace under showcase/packs/*.
  const workspaces = listShowcaseWorkspaces(root);
  const byId = await collectExportDirectories(workspaces, temp);
  syncWorkspaceCaches(root, temp, workspaces);
  const compiled = new Map();
  for (const entry of ASSET_CATALOG) {
    const expId = entry.exportId || entry.id;
    const dir = byId.get(expId);
    if (!dir) throw new Error(`Missing showcase export ${expId} for ${entry.id}`);
    if (GLB_DOMAINS.has(entry.domain)) {
      const extraFiles = [];
      if (entry.domain === 'structure') {
        const structJsonPath = path.join(dir, `${expId}.structure.json`);
        if (fs.existsSync(structJsonPath)) {
          const outRel = entry.outputFile.replace(/\.glb$/u, '.structure.json');
          extraFiles.push({ outPath: outRel, bytes: fs.readFileSync(structJsonPath) });
        }
      }
      compiled.set(entry.id, {
        bytes: fs.readFileSync(path.join(dir, `${expId}.glb`)),
        extraFiles,
      });
    } else if (entry.domain === 'world') {
      compiled.set(
        entry.id,
        collectWorldPackage(
          dir,
          expId,
          path.posix.dirname(entry.outputFile),
          entry.sourcePath ? path.join(root, entry.sourcePath) : null,
        ),
      );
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

const SPECIMEN_PALETTES = Object.freeze({
  model: { accent: '#e69a43', badge: 'MODEL' },
  structure: { accent: '#62b6cb', badge: 'STRUCTURE' },
  vfx: { accent: '#d96b98', badge: 'VFX' },
  world: { accent: '#7bc47f', badge: 'WORLD' },
});

const escapeSvg = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const specimenShape = (domain, accent) => {
  if (domain === 'structure') {
    return (
      `<polygon points="240,78 330,126 240,174 150,126" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="2.5"/>` +
      `<polygon points="150,126 240,174 240,262 150,214" fill="#18222e" stroke="${accent}" stroke-width="2"/>` +
      `<polygon points="330,126 240,174 240,262 330,214" fill="#121a24" stroke="${accent}" stroke-width="2"/>`
    );
  }
  if (domain === 'vfx') {
    return (
      `<circle cx="240" cy="170" r="68" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-width="2"/>` +
      `<polygon points="240,86 266,144 328,170 266,196 240,254 214,196 152,170 214,144" fill="${accent}" fill-opacity="0.28" stroke="${accent}" stroke-width="2.2"/>`
    );
  }
  if (domain === 'world') {
    return (
      `<polygon points="240,86 346,162 240,238 134,162" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-width="2.5"/>` +
      `<polyline points="170,180 214,132 252,164 282,124 316,180" fill="none" stroke="${accent}" stroke-width="3" stroke-linejoin="round"/>`
    );
  }
  return (
    `<polygon points="240,82 316,126 240,170 164,126" fill="${accent}" fill-opacity="0.24" stroke="${accent}" stroke-width="2.5"/>` +
    `<polygon points="164,126 240,170 240,258 164,214" fill="${accent}" fill-opacity="0.1" stroke="${accent}" stroke-width="2"/>` +
    `<polygon points="316,126 240,170 240,258 316,214" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="2"/>`
  );
};

const writeSpecimenCardSvg = (outDir, entry, meta) => {
  const palette = SPECIMEN_PALETTES[entry.domain] || SPECIMEN_PALETTES.model;
  const title = escapeSvg(entry.name?.en || entry.id);
  const tris = Number(meta?.triangles || 0).toLocaleString('en-US');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 360" width="480" height="360">` +
    `<rect width="480" height="360" fill="#10161e"/>` +
    `<rect x="16" y="16" width="448" height="328" rx="14" fill="#151d28" stroke="#263445" stroke-width="1.5"/>` +
    `<g opacity="0.22" stroke="#304256" stroke-width="1">` +
    `<line x1="40" y1="274" x2="440" y2="274"/><line x1="90" y1="64" x2="90" y2="290"/><line x1="390" y1="64" x2="390" y2="290"/>` +
    `</g>` +
    specimenShape(entry.domain, palette.accent) +
    `<text x="36" y="50" fill="${palette.accent}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="700" letter-spacing="1.4">${palette.badge}</text>` +
    `<text x="240" y="302" text-anchor="middle" fill="#eef3f8" font-family="system-ui, -apple-system, sans-serif" font-size="18" font-weight="600">${title}</text>` +
    `<text x="240" y="324" text-anchor="middle" fill="#8ea1b5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12">${tris} tris</text>` +
    `</svg>\n`;
  const thumbOut = path.join(outDir, 'thumbs');
  fs.mkdirSync(thumbOut, { recursive: true });
  const bytes = Buffer.from(svg, 'utf8');
  fs.writeFileSync(path.join(thumbOut, `${entry.slug}.svg`), bytes);
  return bytes;
};

module.exports = {
  GLB_DOMAINS,
  compileAllAssets,
  writeSpecimenCardSvg,
};
