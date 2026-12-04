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
// Stone and timber modules get the hard-surface luminance budget; soil, sand, snow and turf do not.
const HARD_MODULES = new Set(['stone', 'gravel', 'cliff', 'basalt', 'cave', 'wood']);

const styleSurface = (s: TileSurface): TileStyleSurface => ({
  size: s.size,
  rgba: s.rgba,
  height: s.authored.height ? s.height : null,
  roughness: s.authored.roughness ? s.roughness : null,
  regions: s.regions,
});

// The surface continuing an edge, or null when the edge clamps (a lip's cap is not continued).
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

// 1. Every terrain tile is authored at 32px block scale and passes one shared style rule set.
const failures: string[] = [];
TERRAIN_ATLAS_TILES.forEach((tile, idx) => {
  const surface = surfaces.get(tile)!;
  assert.equal(surface.size, 32, `${tile} is authored at 32px`);
  assert.ok(surface.authored.height, `${tile} authors a height channel`);
  assert.ok(surface.authored.roughness, `${tile} authors per-pixel roughness`);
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
  const failed = report.gates.filter((g) => !g.passed);
  if (failed.length > 0) {
    failures.push(`${tile}: ${failed.map((g) => `${g.id}=${g.value}>${g.limit}`).join(', ')}`);
  }
});
assert.deepEqual(failures, [], 'terrain tiles must pass the style gates');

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

// High-frequency 9-color 1px confetti fails palette cap, isolated pixels, and eye-comfort energy.
const confettiRgba = new Uint8Array(32 * 32 * 4);
const confettiPalette: readonly [number, number, number][] = [
  [30, 30, 30],
  [230, 230, 230],
  [60, 180, 75],
  [240, 200, 40],
  [70, 120, 230],
  [220, 60, 60],
  [160, 70, 210],
  [50, 190, 200],
  [140, 95, 55],
];
for (let i = 0; i < 32 * 32; i += 1) {
  const [r, g, b] = confettiPalette[(i * 7 + Math.floor(i / 32) * 3) % confettiPalette.length]!;
  confettiRgba.set([r, g, b, 255], i * 4);
}
const confettiSurface: TileStyleSurface = {
  size: 32,
  rgba: confettiRgba,
  height: null,
  roughness: null,
  regions: Array.from({ length: 32 * 32 }, () => 'surface'),
};
const noisy = evaluateTileStyle({
  id: 'confetti',
  surface: confettiSurface,
  hard: false,
  left: confettiSurface,
  right: confettiSurface,
  above: confettiSurface,
  below: confettiSurface,
  rotatable: false,
});
for (const id of ['palette_tones', 'isolated_pixels', 'adjacent_contrast', 'laplacian_energy']) {
  assert.ok(
    noisy.gates.some((g) => g.id === id && !g.passed),
    `confetti tile must fail ${id}`,
  );
}

// 3. Normals come from the height field (OpenGL +Y, 0.05 m depth), never from the albedo.
const n = 32;
const wave = Float32Array.from({ length: n * n }, (_, i) =>
  Math.sin((2 * Math.PI * Math.floor(i / n)) / n),
);
const probe: TileSurface = {
  size: n,
  rgba: new Uint8Array(n * n * 4),
  height: wave,
  roughness: new Float32Array(n * n),
  regions: [],
  authored: { height: true, roughness: true },
};
const normals = tileSurfaceNormals('probe', new Map([['probe', probe]]));
const slope = (Math.sin((2 * Math.PI) / n) - Math.sin((-2 * Math.PI) / n)) / 2;
// Height rising toward the bottom of the image faces the surface up the texture: +Y in OpenGL.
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

assert.ok(
  noisy.gates.some((g) => g.id === 'laplacian_energy' && !g.passed),
  'confetti tile must fail laplacian_energy',
);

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
  assert.ok(
    uniqueColors.size <= 6,
    `${label} procedural tile uses ${uniqueColors.size} colors (> 6 cap)`,
  );
}

console.log(`terraintiles: ${TERRAIN_ATLAS_TILES.length} tiles pass the block-scale style gates`);
