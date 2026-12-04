import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { WORLD_STD_TILE_SOURCES } from '../../src/export/targets/gltf/world/stdTileSources';
import {
  ATLAS_TILE_ROTATABLE,
  TERRAIN_ATLAS_TILES,
  atlasTileUvRect,
  buildTerrainPbrAtlas,
  sampleAtlasTexel,
  writeTileNormalTexel,
} from '../../src/export/targets/gltf/world/worldAtlas';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const TILE_MODULES = ['earth', 'stone', 'foliage', 'wood', 'platform', 'urban'] as const;

const files = new Map<string, DirectoryFile>();
for (const mod of TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const logicalPath = virtualLibraryLogicalPath(spec);
  const source = fs.readFileSync(path.join(REPO_ROOT, logicalPath), 'utf8');
  files.set(logicalPath, { path: logicalPath, source });
}

for (const [logicalPath, embedded] of Object.entries(WORLD_STD_TILE_SOURCES)) {
  assert.equal(
    embedded,
    files.get(logicalPath)?.source,
    `Run node scripts/build/syncWorldTiles.js to sync ${logicalPath}`,
  );
}

for (const mod of TILE_MODULES) {
  const spec = `std/sprite/tile/${mod}`;
  const file = files.get(virtualLibraryLogicalPath(spec))!;
  const desc = describeVirtualModule(spec, file.source);
  const tiles = desc.exports.filter((e) => e.kind === 'tile');
  assert.ok(tiles.length >= 1, `Expected 64x64 exported tiles in ${spec}`);
  for (const exp of tiles) {
    const compiled = compileExportedModuleTile(files, desc.logicalPath, exp.name);
    assert.equal(compiled.product.raster.width, 64, `${spec}#${exp.name} width`);
    assert.equal(compiled.product.raster.height, 64, `${spec}#${exp.name} height`);
  }
}

const atlas = buildTerrainPbrAtlas();
assert.ok(atlas.baseColorPng.byteLength > 2048);
assert.ok(atlas.normalPng.byteLength > 2048);
assert.ok(atlas.metallicRoughnessPng.byteLength > 1024);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt'), true);
assert.equal(TERRAIN_ATLAS_TILES.includes('dirt_path'), true);

const topGrass = sampleAtlasTexel('grass_lip', 0.5, 0.05).rgb;
const botSoil = sampleAtlasTexel('grass_lip', 0.5, 0.72).rgb;
assert.ok(topGrass[1] > topGrass[0], 'grass_lip top should be lush green');
assert.ok(botSoil[0] > botSoil[2], 'grass_lip bottom should be warm textured earth');

// Tiles are periodic: each UV rect must cover all 64 texels (an inset crops the wrap and draws a
// seam at every tile boundary); the atlas keeps a wrapped gutter around each tile instead.
for (const tile of TERRAIN_ATLAS_TILES) {
  const [u0, v0, u1, v1] = atlasTileUvRect(tile);
  assert.ok(Math.abs((u1 - u0) / (v1 - v0) - 0.5) < 1e-9, `${tile} rect aspect (8x4 slots)`);
  assert.ok(Math.abs((u1 - u0) * 544 - 64) < 1e-9, `${tile} rect must span 64 texels`);
}
assert.equal(ATLAS_TILE_ROTATABLE[TERRAIN_ATLAS_TILES.indexOf('grass_top')], 1);

// glTF/OpenGL Y-up: tile height rising toward image-up (lower rows) tilts the normal toward
// image-down, so the terrain atlas green must drop below 128 like the chart normal path.
const rampUp = new Float32Array(64 * 64);
for (let y = 0; y < 64; y += 1) rampUp.fill(1 - y / 63, y * 64, y * 64 + 64);
const rampTexel = new Uint8Array(4);
writeTileNormalTexel(rampTexel, 0, rampUp, 32, 32, 4);
assert.ok(rampTexel[1]! < 120, `terrain ramp toward image-up gives G < 128, got ${rampTexel[1]}`);
assert.equal(rampTexel[0], 128, 'pure vertical terrain ramp has neutral R=128');
assert.equal(ATLAS_TILE_ROTATABLE[TERRAIN_ATLAS_TILES.indexOf('bridge_timber')], 0);

// Walkable ground tiles stay low-contrast (luma CV) and crack-free so fields read as turf and soil.
const earthPath = virtualLibraryLogicalPath('std/sprite/tile/earth');
for (const tile of ['grass_top', 'dirt', 'dirt_path']) {
  const px = compileExportedModuleTile(files, earthPath, tile).product.raster.rgba.copy();
  const luma: number[] = [];
  for (let i = 0; i < px.length; i += 4) {
    luma.push(0.2126 * px[i]! + 0.7152 * px[i + 1]! + 0.0722 * px[i + 2]!);
  }
  const mean = luma.reduce((a, b) => a + b, 0) / luma.length;
  const sd = Math.sqrt(luma.reduce((a, b) => a + (b - mean) ** 2, 0) / luma.length);
  assert.ok(sd / mean < 0.16, `${tile} luma CV ${(sd / mean).toFixed(3)} must stay < 0.16`);
}
const earthSource = files.get(earthPath)!.source;
for (const tile of ['dirt', 'dirt_path']) {
  const body = earthSource
    .slice(earthSource.indexOf(`export tile ${tile} {`))
    .split('export tile')[1]!;
  assert.ok(!/pattern crack/u.test(body), `${tile} must not draw crack lines`);
}

console.log(
  `worldatlas64: ${TERRAIN_ATLAS_TILES.length} tiles + 6 std/sprite/tile/*.ashfox 64x64 verified`,
);
