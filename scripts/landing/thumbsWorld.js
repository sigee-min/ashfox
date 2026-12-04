'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');

const resolveWorldCameras = (root, temp, worldTargets) => {
  if (worldTargets.length === 0) return new Map();
  const bundlePath = path.join(temp, 'world-camera.cjs');
  buildSync({
    stdin: {
      contents: `export { parseWorldSource, compileWorld, resolveWorldStructures, resolveWorldCameraFraming } from './packages/engine-core/src/index';`,
      resolveDir: root,
      loader: 'js',
    },
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
  });
  const engine = require(bundlePath);
  const cameras = new Map();
  for (const entry of worldTargets) {
    const src = fs.readFileSync(path.join(root, entry.sourcePath), 'utf8');
    const sourcePath = entry.sourcePath.split(path.sep).join('/');
    const unit = engine.parseWorldSource(src, sourcePath);
    const { structures } = engine.resolveWorldStructures(unit, sourcePath, (p) => {
      const abs = path.join(root, p);
      return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : undefined;
    });
    const compiled = engine.compileWorld(unit, { structures, file: sourcePath });
    const vista = unit.previews?.find((p) => p.camera === 'perspective');
    cameras.set(
      entry.slug,
      engine.resolveWorldCameraFraming(compiled, {
        ...(vista?.azimuth !== undefined ? { azimuth: vista.azimuth } : {}),
        ...(vista?.elevation !== undefined ? { elevation: vista.elevation } : {}),
        ...(vista?.zoom !== undefined ? { zoom: vista.zoom } : {}),
      }),
    );
  }
  return cameras;
};

const prepareWorldThumbAssets = (root, temp, worldTargets, byId) => {
  const worldDirs = new Map();
  const structureGlbs = new Map();
  const worldItems = [];
  const cameras = resolveWorldCameras(root, temp, worldTargets);
  for (const entry of worldTargets) {
    const expId = entry.exportId || entry.id;
    const dir = byId.get(expId);
    if (!dir) throw new Error(`Missing world export ${expId} for ${entry.id}`);
    const manifestFile = `${expId}.world.json`;
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, manifestFile), 'utf8'));
    const structures = {};
    for (const s of manifest.settlements || []) {
      for (const p of s.placements || []) {
        if (structures[p.structure]) continue;
        const sDir = byId.get(p.structure);
        if (!sDir) continue;
        const glbPath = path.join(sDir, `${p.structure}.glb`);
        if (!fs.existsSync(glbPath)) continue;
        structureGlbs.set(p.structure, fs.readFileSync(glbPath));
        structures[p.structure] = `/structure/${p.structure}.glb`;
      }
    }
    worldDirs.set(entry.slug, dir);
    const cam = cameras.get(entry.slug);
    worldItems.push({
      slug: entry.slug,
      manifestFile,
      structures,
      camPos: cam.camPos,
      lookAt: cam.lookAt,
    });
  }
  return { worldDirs, structureGlbs, worldItems };
};

module.exports = { prepareWorldThumbAssets };
