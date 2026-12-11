import assert from 'node:assert/strict';
import { LEAF_SPECIES_IDS } from '../../src/textures/procedural/leafBlockAtlas';
import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlas';
import { buildTerrainPbrMaterial } from '../../src/export/targets/gltf/world/worldChunk';
import { atlasTileIndex } from '../../src/export/targets/gltf/world/worldAtlas';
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
  resolveTileTexel,
  tileSurfaceNormals,
  type TileSurface,
} from '../../src/export/targets/gltf/world/worldAtlasPbr';

const seamFixture = (size: number) => {
  const pixel = (x: number, y: number): readonly [number, number, number, number] => {
    const h = [0, 1, 3, 4][x % 4]!;
    const v = y % 2;
    return [40 + 10 * h + 3 * v, 70 + 4 * h + 8 * v, 90 + 2 * h + 6 * v, 255 * v];
  };
  const surface = (sample: (x: number, y: number) => readonly number[]): TileStyleSurface => {
    const rgba = new Uint8Array(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) rgba.set(sample(x, y), (y * size + x) * 4);
    }
    return {
      size,
      rgba,
      height: null,
      roughness: null,
      regions: Array.from({ length: size * size }, () => 'surface'),
    };
  };
  return {
    id: 'seam-probe',
    surface: surface(pixel),
    hard: false,
    left: surface((_, y) => pixel(0, y)),
    right: surface((_, y) => {
      const [r, g, b, a] = pixel(size - 1, y);
      return y % 2 ? [r + 80, g - 32, b + 16, 255 - a] : [r + 50, g - 10, b + 4, 255 - a];
    }),
    above: surface((x) => pixel(x, 0)),
    below: surface((x) => {
      const [r, g, b, a] = pixel(x, size - 1);
      return [r + 3, g - 8, b + 6, 255 - a];
    }),
  };
};

const edgeOnly = (
  surface: TileStyleSurface,
  onEdge: (x: number, y: number) => boolean,
): TileStyleSurface => ({
  ...surface,
  rgba: new Proxy(surface.rgba, {
    get(target, property) {
      assert.equal(typeof property, 'string');
      const byte = Number(property);
      assert.ok(Number.isInteger(byte) && byte >= 0 && byte < target.length && byte % 4 < 3);
      const pixel = Math.floor(byte / 4);
      assert.ok(
        onEdge(pixel % surface.size, Math.floor(pixel / surface.size)),
        'continuing tile must not read interior pixels',
      );
      return target[byte];
    },
  }),
});

const seam = (report: ReturnType<typeof evaluateTileStyle>) =>
  report.gates.find((g) => g.id === 'edge_seams');
const expectedSeam = (value: number, passed: boolean) => ({
  id: 'edge_seams',
  value,
  limit: 1.35,
  passed,
});

// Pre-change scores: uneven horizontal contrasts, distinct vertical contrasts, and alpha changes.
for (const [size, ratio, bias] of [
  [4, 6, 0.842],
  [128, 1.5, 0.446],
] as const) {
  const input = seamFixture(size);
  const ordinary = evaluateTileStyle(input);
  assert.deepEqual(seam(ordinary), expectedSeam(ratio, false));
  assert.equal(seam(evaluateTileStyle({ ...input, below: null }))?.value, ratio);
  assert.deepEqual(seam(evaluateTileStyle({ ...input, right: null })), expectedSeam(1, true));
  const disconnected = evaluateTileStyle({
    ...input,
    left: edgeOnly(input.left, () => false),
    right: null,
    above: edgeOnly(input.above, () => false),
    below: null,
  });
  assert.deepEqual(seam(disconnected), expectedSeam(0, true));
  const biasGate = ordinary.gates.find((g) => g.id === 'edge_line_bias');
  assert.deepEqual(biasGate, { id: 'edge_line_bias', value: bias, limit: 1.35, passed: true });
  assert.deepEqual(
    evaluateTileStyle({
      ...input,
      left: edgeOnly(input.left, (x) => x === size - 1),
      right: edgeOnly(input.right, (x) => x === 0),
      above: edgeOnly(input.above, (_, y) => y === size - 1),
      below: edgeOnly(input.below, (_, y) => y === 0),
    }),
    ordinary,
  );
}

// Empty/tiny and full-size baselines: flat black, flat gray, and stripes in both axes.
for (const size of [1, 2, 4, 128]) {
  for (const pattern of ['black', 'flat', 'rows', 'cols']) {
    const { surface } = seamFixture(size);
    for (let i = 0; i < size * size; i++) {
      const axis = pattern === 'rows' ? Math.floor(i / size) : pattern === 'cols' ? i % size : 0;
      const tone = pattern === 'black' ? 0 : 100 + 50 * (Math.min(axis, size - 1 - axis) % 2);
      surface.rgba.set([tone, tone, tone, 255], i * 4);
    }
    for (const delta of [0, 1, 155, 255]) {
      const rgba = surface.rgba.map((v, i) => (i % 4 === 3 ? v : (v + delta) % 256));
      const adjacent = { ...surface, rgba };
      const report = evaluateTileStyle({
        id: `${pattern}-${size}-${delta}`,
        surface,
        hard: false,
        left: surface,
        right: pattern === 'cols' ? surface : adjacent,
        above: surface,
        below: pattern === 'rows' ? surface : adjacent,
      });
      assert.ok(
        report.gates.every((g) => Number.isFinite(g.value)),
        report.id,
      );
      assert.deepEqual(seam(report), expectedSeam(delta === 0 ? 0 : 2.35, delta === 0), report.id);
      if (pattern === 'black') {
        assert.equal(report.gates.find((g) => g.id === 'edge_line_bias')?.passed, delta === 0);
      }
    }
  }
}

const surfaces = compileTerrainTileSurfaces();
const HARD_MODULES = new Set(['stone', 'gravel', 'cliff', 'basalt', 'cave', 'wood']);

const styleSurface = (s: TileSurface): TileStyleSurface => ({
  size: s.size,
  rgba: s.rgba,
  height: s.authored.height ? s.height.map((h) => h / s.reliefDepthM) : null,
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
assert.deepEqual(seam(bad), expectedSeam(0, true));
const failedIds = bad.gates.filter((g) => !g.passed).map((g) => g.id);
for (const id of ['palette_tones', 'outline_lines', 'authored_height', 'pixel_roughness']) {
  assert.ok(failedIds.includes(id as never), `outlined flat tile must fail ${id}`);
}

// 3. Normals come from the height field (OpenGL +Y, heights in metres), never from the albedo.
const n = 128;
const wave = Float32Array.from({ length: n * n }, (_, i) =>
  Math.sin((2 * Math.PI * Math.floor(i / n)) / n),
);
const probe: TileSurface = {
  size: n,
  rgba: new Uint8Array(n * n * 4),
  reliefDepthM: 0.04,
  height: wave.map((value) => value * 0.04),
  ao: new Float32Array(n * n).fill(1),
  roughness: new Float32Array(n * n),
  regions: [],
  authored: { height: true, roughness: true },
};
const normals = tileSurfaceNormals('probe', new Map([['probe', probe]]));
const slope = (Math.sin((2 * Math.PI) / n) - Math.sin((-2 * Math.PI) / n)) / 2;
assert.ok(normals[1]! > 0, 'OpenGL +Y: height increasing downward tilts the normal to +Y');
assert.ok(Math.abs(normals[0]!) < 1e-9, 'no X tilt without an X slope');
assert.ok(Math.abs(normals[1]! / normals[2]! - slope * probe.reliefDepthM * n) < 1e-6);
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

// Baseline mean Euclidean deviations on main 63e6040, at seed 1 and 128 px.
const reliefCases = [
  { id: 'stone', baseline: 0.172751719 },
  { id: 'cobblestone', baseline: 0.28334563, joint: 0x464a50 },
  { id: 'bricks', baseline: 0.275053315, joint: 0xafa392 },
  { id: 'oak_planks', joint: 0x5a3e1f },
  ...LEAF_SPECIES_IDS.map((species) => ({ id: 'leaf_' + species })),
  { id: 'leaves' },
  { id: 'spruce_log_side' },
  { id: 'timber_trim' },
  { id: 'light_gray_concrete' },
  { id: 'plaster_cream' },
] as const;

function checkRelief(
  surface: Pick<TileSurface, 'height' | 'roughness' | 'rgba' | 'reliefDepthM'>,
  id: string,
) {
  const solid = Array.from(surface.height.keys())
    .filter((i) => surface.rgba[4 * i + 3] === 255)
    .sort((a, b) => surface.height[a]! - surface.height[b]!);
  const range = surface.height[solid[solid.length - 1]!]! - surface.height[solid[0]!]!;
  assert.ok(
    range >= 0.85 * surface.reliefDepthM,
    id + ' height range ' + range / surface.reliefDepthM,
  );
  const q = Math.floor(solid.length / 4);
  const mean = (indices: number[]) => indices.reduce((s, i) => s + surface.roughness[i]!, 0) / q;
  assert.ok(mean(solid.slice(0, q)) >= mean(solid.slice(-q)) + 0.12, id + ' quartile roughness');
  assert.ok(
    solid.every(
      (i) =>
        surface.roughness[i]! >= Math.fround(0.35) && surface.roughness[i]! <= Math.fround(0.98),
    ),
    id + ' roughness bounds',
  );
}

for (const material of reliefCases) {
  const s = synthesizeProceduralStructureTile(material.id, 128, 1);
  checkRelief(s, material.id);
  if ('joint' in material) {
    let count = 0;
    for (let i = 0; i < s.height.length; i++) {
      const rgb = s.rgba[4 * i]! * 65536 + s.rgba[4 * i + 1]! * 256 + s.rgba[4 * i + 2]!;
      if (rgb !== material.joint) continue;
      count++;
      assert.ok(s.height[i]! <= s.reliefDepthM * 0.15, material.id + ' recessed joints');
    }
    assert.ok(count > 10, material.id + ' independent mortar mask');
  }
  if ('baseline' in material) {
    const deviation =
      s.height.reduce(
        (sum, _, i) =>
          sum + Math.hypot(s.normals[3 * i]!, s.normals[3 * i + 1]!, 1 - s.normals[3 * i + 2]!),
        0,
      ) / s.height.length;
    assert.ok(deviation >= 1.8 * material.baseline, material.id + ' normal deviation ' + deviation);
  }
}
for (const tile of [
  'grass_top',
  'cobble_road',
  'bridge_timber',
  'alpine_rock',
  'bridge_arch',
  'riverbed_pebble',
  'sidewalk_paver',
  'curb_stone',
  'alpine_cliff',
  'cave_stone',
  'dark_basalt',
  'concrete_slab',
  'prop_bark',
  'prop_bark_pale',
  'prop_leaf_broad',
  'prop_moss_rock',
  'prop_stone_cut',
  'prop_wood_plank',
]) {
  checkRelief(surfaces.get(tile)!, tile);
}
for (const [tile, jointLum] of [
  ['prop_stone_cut', 143],
  ['prop_wood_plank', 138],
] as const) {
  const s = surfaces.get(tile)!;
  let joints = 0;
  for (let i = 0; i < s.height.length; i++) {
    if (s.rgba[4 * i]! !== jointLum) continue;
    joints++;
    assert.ok(s.height[i]! <= s.reliefDepthM * 0.15, `${tile} recessed joints`);
  }
  assert.ok(joints > 10, `${tile} joint mask count`);
}

const terrainMeta = buildTerrainPbrMaterial(1).extras?.ashfoxTerrainArray;
assert.ok(
  terrainMeta &&
    typeof terrainMeta === 'object' &&
    'pomDepthM' in terrainMeta &&
    Array.isArray(terrainMeta.pomDepthM),
);
assert.ok('layerCount' in terrainMeta && terrainMeta.pomDepthM.length === terrainMeta.layerCount);
for (const tile of ['cobble_road', 'alpine_rock', 'bridge_timber'] as const) {
  assert.equal(terrainMeta.pomDepthM[atlasTileIndex(tile)], surfaces.get(tile)!.reliefDepthM);
}
const mixedMaterials = ['bricks', 'oak_planks'];
const packed = buildPackedStructureAtlases(
  mixedMaterials.map((tileId) => ({ tileId, layer: 'opaque' })),
  2,
  1,
);
for (const id of mixedMaterials) {
  const rect = packed.rects.get('opaque:' + id)!;
  const texture = packed.textures[rect.textureId]!;
  assert.equal(texture.pbr?.pomDepthM, 0.03);
  const ormh = texture.pbr!.metallicRoughness!;
  const surface = synthesizeProceduralStructureTile(id, 128, 1);
  for (let i = 0; i < surface.height.length; i++) {
    const x = Math.round(rect.u0 * texture.width) + (i % 128);
    const y = Math.round(rect.v0 * texture.height) + Math.floor(i / 128);
    const metres = (ormh.rgba[4 * (y * texture.width + x) + 3]! * texture.pbr!.pomDepthM!) / 255;
    assert.ok(Math.abs(metres - surface.height[i]!) <= 0.03 / 510 + 1e-7);
  }
}

// Terrain uses an adjacent family window for Sobel samples at a tile edge.
for (const [tile, baseline] of Object.entries({
  alpine_rock: 0.1973793304,
  cobble_road: 0.2489664479,
  arch_stone_brick: 0.1866088461,
  arch_chimney_brick: 0.25551499,
  arch_cobblestone: 0.2464572207,
  alpine_cliff: 0.2280219155,
  dark_basalt: 0.176926128,
  cave_stone: 0.0950422945,
})) {
  const normals = tileSurfaceNormals(tile, surfaces);
  let sum = 0;
  for (let i = 0; i < normals.length; i += 3) {
    sum += Math.hypot(normals[i]!, normals[i + 1]!, 1 - normals[i + 2]!);
  }
  assert.ok((3 * sum) / normals.length >= 1.8 * baseline, tile + ' normal deviation');
}

// Cross-material turf/soil continuation shares physical metre heights and Sobel normals.
{
  const side = surfaces.get('grass_side')!;
  const top = surfaces.get('grass_top')!;
  const dirt = surfaces.get('dirt')!;
  const n = side.size;
  const sideNorm = tileSurfaceNormals('grass_side', surfaces);
  const topNorm = tileSurfaceNormals('grass_top', surfaces);
  const dirtNorm = tileSurfaceNormals('dirt', surfaces);
  for (let x = 0; x < n; x++) {
    const topIdx = x;
    const botIdx = (n - 1) * n + x;
    assert.ok(
      Math.abs(side.height[topIdx]! - top.height[topIdx]!) < 1e-6,
      `grass_side/grass_top top-edge metre height at x=${x}`,
    );
    assert.ok(
      Math.abs(side.height[botIdx]! - dirt.height[botIdx]!) < 1e-6,
      `grass_side/dirt bottom-edge metre height at x=${x}`,
    );
    for (let c = 0; c < 3; c++) {
      assert.ok(
        Math.abs(sideNorm[topIdx * 3 + c]! - topNorm[topIdx * 3 + c]!) < 1e-5,
        `grass_side/grass_top top-edge normal[${c}] at x=${x}`,
      );
      assert.ok(
        Math.abs(sideNorm[botIdx * 3 + c]! - dirtNorm[botIdx * 3 + c]!) < 1e-5,
        `grass_side/dirt bottom-edge normal[${c}] at x=${x}`,
      );
    }
  }
}
