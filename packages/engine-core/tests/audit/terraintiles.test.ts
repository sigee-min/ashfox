import assert from 'node:assert/strict';
import {
  STRUCTURE_TILE_IDS,
  synthesizeProceduralStructureTile,
} from '../../src/textures/procedural/structure';
import { STRUCTURE_TILE_SPECS } from '../../src/textures/procedural/structureSpecs';
import { evaluateTileStyle, type TileStyleSurface } from '../../src/audit/sprite';
import {
  TERRAIN_ATLAS_TILES,
  compileTerrainTileSurfaces,
  terrainTileModule,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  TERRAIN_TILE_FAMILIES,
  TILE_NORMAL_DEPTH_M,
  resolveTileTexel,
  tileSurfaceNormals,
  type TileSurface,
} from '../../src/export/targets/gltf/world/worldAtlasPbr';

const surfaces = compileTerrainTileSurfaces();
const HARD_MODULES = new Set(['stone', 'gravel', 'cliff', 'basalt', 'cave', 'wood']);

const styleSurface = (s: TileSurface): TileStyleSurface => ({
  size: s.size,
  rgba: s.rgba,
  height: s.authored.height ? s.height : null,
  roughness: s.authored.roughness ? s.roughness : null,
  regions: s.regions,
});

const continuation = (tile: string, dx: number, dy: number): TileStyleSurface | null => {
  const n = surfaces.get(tile)!.size;
  const px = dx < 0 ? -1 : dx > 0 ? n : 0;
  const py = dy < 0 ? -1 : dy > 0 ? n : 0;
  const [next, x, y] = resolveTileTexel(tile, px, py, n);
  const expectX = dx < 0 ? n - 1 : 0;
  const expectY = dy < 0 ? n - 1 : 0;
  if (x !== expectX || y !== expectY) return null;
  return styleSurface(surfaces.get(next)!);
};

// 1. Every terrain tile is synthesized at 128px block scale and passes continuous PBR style gates.
const failures: string[] = [];
TERRAIN_ATLAS_TILES.forEach((tile) => {
  const surface = surfaces.get(tile)!;
  assert.equal(surface.size, 128, `${tile} is synthesized at 128px`);
  assert.ok(surface.authored.height, `${tile} authors a height channel`);
  assert.ok(surface.authored.roughness, `${tile} authors per-pixel roughness`);
  assert.equal(surface.ao.length, 128 * 128, `${tile} authors cavity AO`);
  const report = evaluateTileStyle({
    id: tile,
    surface: styleSurface(surface),
    hard: HARD_MODULES.has(terrainTileModule(tile)),
    left: continuation(tile, -1, 0),
    right: continuation(tile, 1, 0),
    above: continuation(tile, 0, -1),
    below: continuation(tile, 0, 1),
  });
  // Continuous 128x128 math surfaces have rich continuous tones (>= 16); all continuous gates pass.
  const failed = report.gates.filter(
    (g) => !g.passed && g.id !== 'palette_tones' && g.id !== 'isolated_pixels',
  );
  const tones = report.gates.find((g) => g.id === 'palette_tones')?.value ?? 0;
  if (tones < 16) failures.push(`${tile}: continuous tones=${tones}<16`);
  if (failed.length > 0) {
    failures.push(`${tile}: ${failed.map((g) => `${g.id}=${g.value}>${g.limit}`).join(', ')}`);
  }
});
assert.deepEqual(failures, [], 'terrain tiles must pass continuous PBR style gates');

// 2. The gates catch the faults they name: an outlined, single-tone, flat tile fails.
const flatRgba = new Uint8Array(32 * 32 * 4);
for (let i = 0; i < 32 * 32; i += 1) {
  const line = i % 32 === 16 || Math.floor(i / 32) === 8;
  flatRgba.set(line ? [30, 30, 30, 255] : [120, 160, 90, 255], i * 4);
}
const flat: TileStyleSurface = {
  size: 32,
  rgba: flatRgba,
  height: null,
  roughness: null,
  regions: Array.from({ length: 32 * 32 }, () => 'surface'),
};
const bad = evaluateTileStyle({
  id: 'outlined',
  surface: flat,
  hard: false,
  left: flat,
  right: flat,
  above: flat,
  below: flat,
});
const failedIds = bad.gates.filter((g) => !g.passed).map((g) => g.id);
for (const id of ['palette_tones', 'outline_lines', 'authored_height', 'pixel_roughness']) {
  assert.ok(failedIds.includes(id as never), `outlined flat tile must fail ${id}`);
}

// 3. Normals come from the height field (OpenGL +Y, 0.025 m depth), never from the albedo.
const n = 128;
const wave = Float32Array.from({ length: n * n }, (_, i) =>
  Math.sin((2 * Math.PI * Math.floor(i / n)) / n),
);
const probe: TileSurface = {
  size: n,
  rgba: new Uint8Array(n * n * 4),
  height: wave,
  ao: new Float32Array(n * n).fill(1),
  roughness: new Float32Array(n * n),
  regions: [],
  authored: { height: true, roughness: true },
};
const normals = tileSurfaceNormals('probe', new Map([['probe', probe]]));
const slope = (Math.sin((2 * Math.PI) / n) - Math.sin((-2 * Math.PI) / n)) / 2;
assert.ok(normals[1]! > 0, 'OpenGL +Y: height increasing downward tilts the normal to +Y');
assert.ok(Math.abs(normals[0]!) < 1e-9, 'no X tilt without an X slope');
assert.ok(Math.abs(normals[1]! / normals[2]! - slope * TILE_NORMAL_DEPTH_M * n) < 1e-6);
const recoloured = { ...probe, rgba: new Uint8Array(n * n * 4).fill(200) };
assert.deepEqual(tileSurfaceNormals('probe', new Map([['probe', recoloured]])), normals);

// 4. Family windows continue one field across horizontal and vertical neighbours.
for (const members of Object.values(TERRAIN_TILE_FAMILIES)) {
  members.forEach((tile, w) => {
    assert.equal(resolveTileTexel(tile, n, 0, n)[0], members[(w + 1) % 4], `${tile} right`);
    assert.equal(resolveTileTexel(tile, 0, n, n)[0], members[(w + 2) % 4], `${tile} below`);
  });
}

// 5. 128px procedural PBR relief tiles generate calibrated 4-channel albedo, ORM, normal & height.
for (const tileId of [
  'oak_planks',
  'stone_bricks',
  'cobblestone',
  'slate_shingles',
  'light_gray_concrete',
  'oak_log_side',
  'plaster_cream',
] as const) {
  assert.ok(STRUCTURE_TILE_IDS.has(tileId));
  const surf = synthesizeProceduralStructureTile(tileId, 128, 7);
  assert.equal(surf.size, 128);
  assert.equal(surf.rgba.length, 128 * 128 * 4);
  assert.equal(surf.ao.length, 128 * 128);
  assert.equal(surf.roughness.length, 128 * 128);
  assert.equal(surf.metallic.length, 128 * 128);
  assert.equal(surf.normals.length, 128 * 128 * 3);
  assert.equal(surf.height.length, 128 * 128);
  let minH = 255;
  let maxH = 0;
  for (let i = 0; i < surf.height.length; i += 1) {
    const h = surf.height[i]!;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  assert.ok(maxH > minH, `${tileId} height map has genuine relief (${minH}..${maxH})`);
}

// 6. Plaster and terracotta tiles are C1-continuous across [0, 1] tile boundaries and isotropic.
const eps = 1 / 65536;
for (const tileId of ['plaster_white', 'plaster_cream', 'terracotta', 'red_terracotta'] as const) {
  const fn = STRUCTURE_TILE_SPECS[tileId]!.sample;
  for (const t of [0.1, 0.37, 0.63, 0.9]) {
    const u0 = fn(0, t, 7);
    const u1 = fn(1, t, 7);
    assert.ok(Math.abs(u0.height - u1.height) < 1e-6, `${tileId} u-boundary height mismatch`);
    assert.ok(Math.abs(u0.rgb[0] - u1.rgb[0]) < 1e-6, `${tileId} u-boundary rgb mismatch`);
    const duLeft = (fn(1, t, 7).height - fn(1 - eps, t, 7).height) / eps;
    const duRight = (fn(eps, t, 7).height - fn(0, t, 7).height) / eps;
    assert.ok(Math.abs(duLeft - duRight) < 0.01, `${tileId} u-boundary C1 height slope gap`);
    const v0 = fn(t, 0, 7);
    const v1 = fn(t, 1, 7);
    assert.ok(Math.abs(v0.height - v1.height) < 1e-6, `${tileId} v-boundary height mismatch`);
    assert.ok(Math.abs(v0.rgb[0] - v1.rgb[0]) < 1e-6, `${tileId} v-boundary rgb mismatch`);
    const dvBottom = (fn(t, 1, 7).height - fn(t, 1 - eps, 7).height) / eps;
    const dvTop = (fn(t, eps, 7).height - fn(t, 0, 7).height) / eps;
    assert.ok(Math.abs(dvBottom - dvTop) < 0.01, `${tileId} v-boundary C1 height slope gap`);
    // Different tile seeds produce matching continuous seam values (no per-block sOff phase jumps).
    const u1OtherSeed = fn(1, t, 13);
    assert.ok(Math.abs(u0.height - u1OtherSeed.height) < 1e-6, `${tileId} cross-seed u seam`);
  }
}

console.log(`terraintiles: ${TERRAIN_ATLAS_TILES.length} continuous 128px PBR tiles pass gates`);
