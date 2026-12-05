import assert from 'node:assert/strict';
import {
  paintArchitecturalConcrete,
  paintCobble,
  paintLogSide,
  paintMasonry,
  paintPlanks,
  paintSlate,
} from '../../src/compiler/structure/tiles/tilePalette';
import { evaluateTileStyle, type TileStyleSurface } from '../../src/audit/sprite';
import {
  ATLAS_TILE_ORIENTABLE,
  TERRAIN_ATLAS_TILES,
  compileTerrainTileSurfaces,
  terrainTileModule,
} from '../../src/export/targets/gltf/world/worldAtlas';
import {
  TERRAIN_TILE_FAMILIES,
  TILE_NORMAL_DEPTH_M,
  familyWindow,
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
TERRAIN_ATLAS_TILES.forEach((tile, idx) => {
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
    rotatable: ATLAS_TILE_ORIENTABLE[idx] === 1,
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
  rotatable: false,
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

// 4. Family windows continue one field, and the mesher's window choice matches that adjacency.
for (const members of Object.values(TERRAIN_TILE_FAMILIES)) {
  members.forEach((tile, w) => {
    assert.equal(resolveTileTexel(tile, n, 0, n)[0], members[(w + 1) % 4], `${tile} right`);
    assert.equal(resolveTileTexel(tile, 0, n, n)[0], members[(w + 2) % 4], `${tile} below`);
  });
}
for (const dir of [1, -1] as const) {
  for (let col = -5; col < 5; col += 1) {
    for (let row = -3; row < 3; row += 1) {
      const w = familyWindow(dir, col, row);
      assert.equal(familyWindow(dir, col + dir, row), (w + 1) % 4, 'next column continues');
      assert.equal(familyWindow(dir, col, row - 1), (w + 2) % 4, 'row below is v - 2');
    }
  }
}

// 5. Procedural structure tile builders adhere to <= 6 unique tones for eye comfort.
for (const [label, rects] of [
  ['planks', paintPlanks('#9c6e44', 7, 0)],
  ['masonry', paintMasonry('#7d7c78', 'stone', '#4c4b48', 4, 11, 0)],
  ['cobble', paintCobble('#77746e', 13, 0)],
  ['slate', paintSlate('#565b66', 17, 0)],
  ['concrete', paintArchitecturalConcrete('#8e9194', 19, 0)],
  ['log_side', paintLogSide('#704d30', 23, 0)],
] as const) {
  const uniqueColors = new Set(rects.filter((r) => r.alpha > 0).map((r) => r.color));
  assert.ok(uniqueColors.size <= 6, `${label} uses ${uniqueColors.size} colors`);
}

console.log(`terraintiles: ${TERRAIN_ATLAS_TILES.length} continuous 128px PBR tiles pass gates`);
