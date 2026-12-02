import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describeVirtualModule, virtualLibraryLogicalPath, type DirectoryFile } from '../../src';
import { compileExportedModuleTile } from '../../src/compiler/directory/sprite';
import { WORLD_STD_TILE_SOURCES } from '../../src/export/targets/gltf/world/stdTileSources';
import {
  TERRAIN_ATLAS_TILES,
  buildTerrainPbrAtlas,
  sampleAtlasTexel,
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

console.log(
  `worldatlas64: ${TERRAIN_ATLAS_TILES.length} tiles + 6 std/sprite/tile/*.ashfox 64x64 verified`,
);
