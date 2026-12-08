import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import {
  ARCH_SURFACE_ROLES,
  STRUCTURE_TO_ATLAS_TILE,
  synthesizeArchTileSurface,
} from '../../src/export/targets/gltf/world/worldArchTiles';
import {
  TERRAIN_ATLAS_TILES,
  WORLD_GLASS_LAYER,
  compileTerrainTileSurfaces,
  isArchitectureAtlasLayer,
  resolveAnyTileLayer,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import type { ChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  TERRAIN_SURFACE_STRATA,
  resolveColumnSurface,
} from '../../src/export/targets/gltf/world/worldSurfaceTable';
import {
  emitWorldGlass,
  resolveWindowFrameLayerForRegime,
} from '../../src/export/targets/gltf/world/worldWindows';
import { parseWorldSource } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld } from '../support/world';

const URBAN_TERRAIN_TILES = [
  'asphalt_lane_dashed',
  'asphalt_crosswalk',
  'sidewalk_paver',
  'curb_stone',
  'storm_drain_grate',
  'manhole_cover',
  'tree_grate',
] as const;

const MODERN_ARCH_ROLES = [
  'arch_concrete_raw',
  'arch_concrete_panel',
  'arch_anodized_metal',
  'arch_corrugated_steel',
  'arch_brick_urban',
  'arch_neon_cyan',
  'arch_neon_magenta',
  'arch_neon_amber',
] as const;

const MODERN_CITY_SRC = `ashfox 1
world urban_phase1_probe {
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  region backdrop { landform = ridged_spire; at = (-116, -116); radius = 44; elevation = 88; climate = temperate; blend = 18; }
  settlement downtown { at = (-52, 8); radius = 64; tier = metropolis; plan = grid; palette = concrete_glass; fortified = false; buildings { timber_house as metro_hall; } }
  settlement harbor_yard { at = (72, 22); radius = 34; tier = village; plan = grid; palette = concrete_glass; }
  road central_ave { from = downtown; to = harbor_yard; width = 8; max_slope = 0.18; surface = asphalt; }
}`;

const lumaVariance = (rgba: Uint8Array): number => {
  const n = rgba.length / 4;
  let sum = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    sum += 0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!;
  }
  const mean = sum / n;
  let acc = 0;
  for (let i = 0; i < rgba.length; i += 4) {
    const l = 0.2126 * rgba[i]! + 0.7152 * rgba[i + 1]! + 0.0722 * rgba[i + 2]!;
    acc += (l - mean) * (l - mean);
  }
  return acc / n;
};

// 1. All 7 new urban terrain tiles + enriched asphalt_road / concrete_slab synthesize deterministically.
const surfacesA = compileTerrainTileSurfaces(128);
const surfacesB = compileTerrainTileSurfaces(128);
for (const tile of [...URBAN_TERRAIN_TILES, 'asphalt_road', 'concrete_slab'] as const) {
  assert.ok(TERRAIN_ATLAS_TILES.includes(tile), `${tile} registered in TERRAIN_ATLAS_TILES`);
  assert.ok(TERRAIN_SURFACE_STRATA[tile], `${tile} registered in TERRAIN_SURFACE_STRATA`);
  const a = surfacesA.get(tile)!;
  const b = surfacesB.get(tile)!;
  assert.equal(a.size, 128, `${tile} size`);
  assert.deepEqual(a.rgba, b.rgba, `${tile} deterministic rgba`);
  assert.deepEqual(a.height, b.height, `${tile} deterministic height`);
  assert.ok(lumaVariance(a.rgba) > 12, `${tile} has non-flat albedo variation`);
  let minH = 1;
  let maxH = 0;
  for (let i = 0; i < a.height.length; i += 1) {
    minH = Math.min(minH, a.height[i]!);
    maxH = Math.max(maxH, a.height[i]!);
  }
  assert.ok(
    maxH - minH > 0.15,
    `${tile} has height relief (${minH.toFixed(2)}..${maxH.toFixed(2)})`,
  );
}

// 2. All 8 modern ARCH_SURFACE_ROLES and STRUCTURE_TO_ATLAS_TILE mappings resolve cleanly.
const modernLayerIds = new Set<number>();
for (const role of MODERN_ARCH_ROLES) {
  assert.ok(ARCH_SURFACE_ROLES.includes(role), `${role} in ARCH_SURFACE_ROLES`);
  const layer = resolveAnyTileLayer(role);
  assert.ok(isArchitectureAtlasLayer(layer), `${role} resolves to arch atlas layer`);
  modernLayerIds.add(layer);
  const s1 = synthesizeArchTileSurface(role, 64);
  const s2 = synthesizeArchTileSurface(role, 64);
  assert.deepEqual(s1.rgba, s2.rgba, `${role} deterministic`);
}
assert.equal(
  modernLayerIds.size,
  MODERN_ARCH_ROLES.length,
  'each modern arch role has unique slot',
);

const EXPECTED_MAPPINGS: Readonly<Record<string, string>> = {
  light_gray_concrete: 'arch_concrete_panel',
  gray_concrete: 'arch_concrete_raw',
  black_concrete: 'arch_concrete_raw',
  white_concrete: 'arch_concrete_panel',
  anodized_mullion: 'arch_anodized_metal',
  anodized_metal: 'arch_anodized_metal',
  brushed_metal: 'arch_anodized_metal',
  corrugated_steel: 'arch_corrugated_steel',
  scifi_led_cyan: 'arch_neon_cyan',
  scifi_led_amber: 'arch_neon_amber',
};
for (const [structureTile, expectedRole] of Object.entries(EXPECTED_MAPPINGS)) {
  assert.equal(
    STRUCTURE_TO_ATLAS_TILE[structureTile],
    expectedRole,
    `${structureTile} maps to ${expectedRole}`,
  );
  assert.notEqual(
    STRUCTURE_TO_ATLAS_TILE[structureTile],
    'arch_plaster_clean',
    `${structureTile} does not fall back to arch_plaster_clean`,
  );
}

// 3. modern_urban emits crosswalks, dashed lanes, manholes, curbs, storm drains, and sidewalk pavers.
const urbanA = compileTestWorld(
  parseWorldSource(MODERN_CITY_SRC, 'urban_phase1_probe.ashfox'),
  {},
  {
    timber_house: 'row_house',
  },
);
const urbanB = compileTestWorld(
  parseWorldSource(MODERN_CITY_SRC, 'urban_phase1_probe.ashfox'),
  {},
  {
    timber_house: 'row_house',
  },
);
assert.deepEqual(
  urbanA.heightfield.roadSurface,
  urbanB.heightfield.roadSurface,
  'deterministic roadSurface',
);

const countResolvedTiles = (prod: typeof urbanA): Map<string, number> => {
  const counts = new Map<string, number>();
  const hf = prod.heightfield;
  const seed = prod.source.terrain.seed;
  for (let gz = 0; gz < hf.gridSize; gz += 1) {
    const wz = gridWorldCoord(gz, hf.gridSize, hf.size);
    for (let gx = 0; gx < hf.gridSize; gx += 1) {
      const idx = gz * hf.gridSize + gx;
      if (hf.roadMask[idx]! < 0.36) continue;
      const wx = gridWorldCoord(gx, hf.gridSize, hf.size);
      const cell = resolveColumnSurface(hf, idx, {
        wx,
        wz,
        y: Math.round(hf.heights[idx]!),
        seed,
      });
      counts.set(cell.tile, (counts.get(cell.tile) ?? 0) + 1);
    }
  }
  return counts;
};

const urbanTileCounts = countResolvedTiles(urbanA);
for (const tile of [
  'asphalt_crosswalk',
  'asphalt_lane_dashed',
  'manhole_cover',
  'curb_stone',
  'storm_drain_grate',
  'sidewalk_paver',
] as const) {
  assert.ok(
    (urbanTileCounts.get(tile) ?? 0) > 0,
    `modern_urban must emit ${tile} (got ${urbanTileCounts.get(tile) ?? 0})`,
  );
}
assert.ok(
  urbanA.heightfield.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk),
  'roadSurface buffer encodes crosswalk code',
);

// 4. Non-modern regimes emit ZERO modern urban road tiles (zero regression on medieval & thornhold_basin).
const medieval = compileTestWorld(
  parseWorldSource(TOWN_SRC, 'medieval_town.ashfox'),
  {},
  {
    timber_house: 'row_house',
  },
);
const medievalTileCounts = countResolvedTiles(medieval);
for (const tile of URBAN_TERRAIN_TILES) {
  assert.equal(
    medievalTileCounts.get(tile) ?? 0,
    0,
    `medieval_town must not emit urban tile ${tile}`,
  );
}

const thornhold = compileShowcaseWorld('thornhold_basin');
const thornholdAudit = evaluateWorldAudit(thornhold);
assert.equal(
  thornholdAudit.hardGates.filter((g) => !g.passed).length,
  0,
  'thornhold_basin passes all hard gates with zero regression',
);
const thornholdTiles = countResolvedTiles(thornhold);
for (const tile of URBAN_TERRAIN_TILES) {
  assert.equal(
    thornholdTiles.get(tile) ?? 0,
    0,
    `thornhold_basin must not emit urban tile ${tile}`,
  );
}

// 5. emitWorldGlass resolves arch_anodized_metal for modern_urban/concrete_glass and timber_trim for medieval.
const anodizedLayer = resolveAnyTileLayer('arch_anodized_metal');
const timberLayer = resolveAnyTileLayer('timber_trim');
assert.notEqual(anodizedLayer, timberLayer, 'anodized and timber mullion layers are distinct');
assert.equal(resolveWindowFrameLayerForRegime('modern_urban', 'timber_stone'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'concrete_glass'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'modular_alloy'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'timber_stone'), timberLayer);
assert.equal(resolveWindowFrameLayerForRegime('rural', 'timber_stone'), timberLayer);
assert.equal(resolveWindowFrameLayerForRegime('castle_citadel', 'masonry_slate'), timberLayer);

const makeGlassTestVol = (originX: number, originZ: number): ChunkVoxelVolume => {
  const n = 4;
  const stride = n + 2;
  const height = 4;
  const wordsY = 1;
  return {
    originX,
    originZ,
    n,
    stride,
    stepM: 1,
    stepY: 1,
    minY: 48,
    height,
    wordsY,
    layers: new Uint8Array(stride * stride * height),
    opaqueBits: new Uint32Array(stride * stride * wordsY),
    skyLight: new Uint8Array(stride * stride * height).fill(255),
    wetCol: new Uint8Array(stride * stride),
    colTops: new Int32Array(stride * stride),
    subVoxels: [
      {
        x: 1,
        y: 1,
        z: 1,
        kind: 'pane',
        layer: WORLD_GLASS_LAYER,
        facing: 0,
        half: 'bottom',
        connMask: 0,
      },
    ],
    subMap: new Map([[(1 * n + 1) * height + 1, 0]]),
    overhangColliders: [],
  };
};

const extractedLayers = (uv1: readonly number[]): Set<number> => {
  const out = new Set<number>();
  for (let i = 1; i < uv1.length; i += 2) out.add(Math.round(uv1[i]! * 255));
  return out;
};

const urbanSettlement = urbanA.settlements.find((s) => s.regime === 'modern_urban')!;
const urbanTerrainBuf = createTerrainMeshBuffers();
const urbanWinBuf = createTerrainMeshBuffers();
emitWorldGlass(
  makeGlassTestVol(urbanSettlement.at[0], urbanSettlement.at[1]),
  urbanTerrainBuf,
  urbanWinBuf,
  urbanA,
);
assert.deepEqual(
  [...extractedLayers(urbanTerrainBuf.uv1!)],
  [anodizedLayer],
  'modern_urban emitWorldGlass emits arch_anodized_metal mullions',
);

const medSettlement = medieval.settlements[0]!;
const medTerrainBuf = createTerrainMeshBuffers();
const medWinBuf = createTerrainMeshBuffers();
emitWorldGlass(
  makeGlassTestVol(medSettlement.at[0], medSettlement.at[1]),
  medTerrainBuf,
  medWinBuf,
  medieval,
);
assert.deepEqual(
  [...extractedLayers(medTerrainBuf.uv1!)],
  [timberLayer],
  'medieval_town emitWorldGlass preserves timber_trim mullions',
);

console.log('worldurban tests ok');
