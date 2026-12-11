import assert from 'node:assert/strict';
import * as THREE from 'three';
import { injectAshfoxTerrainArrayShader } from '../../../../library/sdk/three/adapters/v185';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { gridWorldCoord } from '../../src/compiler/world/noise';
import { URBAN_ROAD_SURFACE_CODES } from '../../src/compiler/world/village/regime';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import {
  ARCH_ROLE_EMISSIVE,
  ARCH_SURFACE_ROLES,
  STRUCTURE_TO_ATLAS_TILE,
  synthesizeArchTileSurface,
} from '../../src/export/targets/gltf/world/worldArchTiles';
import {
  ATLAS_EMISSIVE_LAYERS,
  TERRAIN_ATLAS_TILES,
  WORLD_GLASS_LAYER,
  compileTerrainTileSurfaces,
  isArchitectureAtlasLayer,
  resolveAnyTileLayer,
} from '../../src/export/targets/gltf/world/worldAtlas';
import { createTerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { buildTerrainPbrMaterial } from '../../src/export/targets/gltf/world/worldChunk';
import type { ChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldChunkVolume';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import {
  TERRAIN_SURFACE_STRATA,
  resolveColumnSurface,
} from '../../src/export/targets/gltf/world/worldSurfaceTable';
import {
  emitWorldGlass,
  resolveWindowFrameLayerForRegime,
} from '../../src/export/targets/gltf/world/worldWindows';
import {
  packTerrainEmissiveUniforms,
  patchThreeTerrainArrayShaderSource,
  type AshfoxTerrainEmissiveLayer,
} from '../../src/exports/worldSdk';
import { parseWorldSource } from '../../src/project/world';
import { compileShowcaseWorld } from '../support/showworld';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';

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
${VILLAGE_TREE_IMPORTS}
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
    maxH - minH > 0.15 * a.reliefDepthM,
    `${tile} has height relief (${minH.toFixed(2)}..${maxH.toFixed(2)})`,
  );
}

// 2. All 8 modern ARCH_SURFACE_ROLES, STRUCTURE_TO_ATLAS_TILE, and neon emissive metadata.
const modernLayerIds = new Set<number>();
for (const role of MODERN_ARCH_ROLES) {
  assert.ok(ARCH_SURFACE_ROLES.includes(role), `${role} in ARCH_SURFACE_ROLES`);
  const layer = resolveAnyTileLayer(role);
  assert.ok(isArchitectureAtlasLayer(layer), `${role} resolves to arch atlas layer`);
  modernLayerIds.add(layer);
  const s1 = synthesizeArchTileSurface(role, 64);
  const s2 = synthesizeArchTileSurface(role, 64);
  assert.deepEqual(s1.rgba, s2.rgba, `${role} deterministic`);
  if (role.startsWith('arch_neon_')) {
    assert.ok(s1.emissive && s1.emissive.intensity > 0, `${role} exposes emissive metadata`);
    assert.deepEqual(s1.emissive, ARCH_ROLE_EMISSIVE[role]);
  } else {
    assert.equal(s1.emissive, undefined, `${role} is non-emissive`);
  }
}
assert.equal(
  modernLayerIds.size,
  MODERN_ARCH_ROLES.length,
  'each modern arch role has unique slot',
);

const terrainMat = buildTerrainPbrMaterial(0.8);
const exportedEmissive = (
  terrainMat.extras as {
    readonly ashfoxTerrainArray: { readonly emissiveLayers: readonly AshfoxTerrainEmissiveLayer[] };
  }
).ashfoxTerrainArray.emissiveLayers;
assert.deepEqual(
  exportedEmissive,
  ATLAS_EMISSIVE_LAYERS,
  'terrain material exports neon emissiveLayers',
);
assert.deepEqual(
  ATLAS_EMISSIVE_LAYERS.map((e) => e.role),
  ['arch_neon_cyan', 'arch_neon_magenta', 'arch_neon_amber'],
  'all 3 neon roles exported in ATLAS_EMISSIVE_LAYERS',
);

// Verify the Three.js terrain-array shader & uniform binder actually consume all 3 neon roles.
const packedEmissive = packTerrainEmissiveUniforms(exportedEmissive);
assert.equal(packedEmissive.count, 3, 'all 3 neon roles packed into shader uniforms');
for (let i = 0; i < 3; i += 1) {
  const entry = ATLAS_EMISSIVE_LAYERS[i]!;
  assert.equal(packedEmissive.layers[i], entry.layer, `${entry.role} uniform layer index`);
  assert.ok(
    Math.abs(packedEmissive.colors[i * 3]! - entry.rgb[0] * entry.intensity) < 1e-4 &&
      Math.abs(packedEmissive.colors[i * 3 + 1]! - entry.rgb[1] * entry.intensity) < 1e-4 &&
      Math.abs(packedEmissive.colors[i * 3 + 2]! - entry.rgb[2] * entry.intensity) < 1e-4,
    `${entry.role} uniform pre-multiplied emissive radiance`,
  );
}
assert.equal(packedEmissive.layers[3], -1, 'unused emissive slots stay disabled (-1)');

const dummyArr = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1);
const fakeShader = {
  uniforms: {} as Record<string, { value: unknown }>,
  vertexShader: '#include <common>\n#include <worldpos_vertex>',
  fragmentShader:
    '#include <common>\n#include <logdepthbuf_fragment>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_begin>\n#include <normal_fragment_maps>\n#include <aomap_fragment>\n#include <emissivemap_fragment>',
};
injectAshfoxTerrainArrayShader(fakeShader as never, {
  base: dummyArr,
  pomDepthM: [0.03],
  ormh: null,
  normal: null,
  uvScale: 1 / 256,
  macroScales: [24, 96],
  emissiveLayers: exportedEmissive,
});
assert.equal(fakeShader.uniforms.uAshfoxEmissiveCount!.value, 3);
assert.deepEqual(
  (fakeShader.uniforms.uAshfoxEmissiveLayers!.value as number[]).slice(0, 3),
  ATLAS_EMISSIVE_LAYERS.map((e) => e.layer),
);
const boundColors = fakeShader.uniforms.uAshfoxEmissiveColors!.value as THREE.Vector3[];
for (let i = 0; i < 3; i += 1) {
  const entry = ATLAS_EMISSIVE_LAYERS[i]!;
  assert.ok(
    Math.abs(boundColors[i]!.x - entry.rgb[0] * entry.intensity) < 1e-4 &&
      Math.abs(boundColors[i]!.y - entry.rgb[1] * entry.intensity) < 1e-4 &&
      Math.abs(boundColors[i]!.z - entry.rgb[2] * entry.intensity) < 1e-4,
    `${entry.role} injected shader Vector3 radiance`,
  );
}
assert.ok(
  fakeShader.fragmentShader.includes(
    'totalEmissiveRadiance += uAshfoxEmissiveColors[i] * diffuseColor.rgb;',
  ),
  'terrain-array fragment shader adds neon emissive radiance',
);
const patchedTerrain = patchThreeTerrainArrayShaderSource(
  '#include <common>\n#include <worldpos_vertex>',
  '#include <common>\n#include <logdepthbuf_fragment>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n#include <normal_fragment_begin>\n#include <normal_fragment_maps>\n#include <aomap_fragment>\n#include <emissivemap_fragment>',
);
assert.ok(patchedTerrain.fragmentShader.includes('uAshfoxEmissiveCount'));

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
  assert.equal(STRUCTURE_TO_ATLAS_TILE[structureTile], expectedRole);
  assert.notEqual(STRUCTURE_TO_ATLAS_TILE[structureTile], 'arch_plaster_clean');
}

// 3. modern_urban emits oriented E-W & N-S road paint, 0.18m curb profile, and recessed drains.
const urbanA = compileTestWorld(
  parseWorldSource(MODERN_CITY_SRC, 'urban_phase1_probe.ashfox'),
  {},
  { timber_house: 'row_house' },
);
const urbanB = compileTestWorld(
  parseWorldSource(MODERN_CITY_SRC, 'urban_phase1_probe.ashfox'),
  {},
  { timber_house: 'row_house' },
);
assert.deepEqual(urbanA.heightfield.roadSurface, urbanB.heightfield.roadSurface, 'deterministic');

assert.ok(urbanA.heightfield.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed));
assert.ok(urbanA.heightfield.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX));
assert.ok(urbanA.heightfield.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk));
assert.ok(urbanA.heightfield.roadSurface.includes(URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX));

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
      const cell = resolveColumnSurface(hf, idx, { wx, wz, y: Math.round(hf.heights[idx]!), seed });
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
  assert.ok((urbanTileCounts.get(tile) ?? 0) > 0, `modern_urban must emit ${tile}`);
}

// Inspect exported mesh geometry in downtown for oriented E-W/N-S UVs + 0.18m curbs + recessed drains.
const downtownMesh = buildVoxelRegionMesh(urbanA, -96, -32, 96, 1);
const { positions, normals, uvs, uv1 } = downtownMesh.terrain;
const dashedLayer = resolveAnyTileLayer('asphalt_lane_dashed');
const crosswalkLayer = resolveAnyTileLayer('asphalt_crosswalk');
const curbLayer = resolveAnyTileLayer('curb_stone');
const sidewalkLayer = resolveAnyTileLayer('sidewalk_paver');
const drainLayer = resolveAnyTileLayer('storm_drain_grate');

let [dashedNS, dashedEW, crossNS, crossEW] = [0, 0, 0, 0];
let [raisedCurbQuads, raisedSidewalkQuads, recessedDrainQuads] = [0, 0, 0];
for (let q = 0; q < positions.length / 12; q += 1) {
  const v0 = q * 4;
  if (normals[v0 * 3 + 1]! < 0.9) continue;
  const layer = Math.round(uv1![v0 * 2 + 1]! * 255);
  const du = Math.abs(uvs[(v0 + 1) * 2]! - uvs[v0 * 2]!);
  const dv = Math.abs(uvs[(v0 + 1) * 2 + 1]! - uvs[v0 * 2 + 1]!);
  if (layer === dashedLayer) {
    if (du > 0.01 && dv < 1e-6) dashedNS += 1;
    else if (dv > 0.01 && du < 1e-6) dashedEW += 1;
  } else if (layer === crosswalkLayer) {
    if (du > 0.01 && dv < 1e-6) crossNS += 1;
    else if (dv > 0.01 && du < 1e-6) crossEW += 1;
  }
  const y = positions[v0 * 3 + 1]!;
  const fracY = y - Math.floor(y);
  if (layer === curbLayer && Math.abs(fracY - 0.18) < 1e-3) raisedCurbQuads += 1;
  if (layer === sidewalkLayer && Math.abs(fracY - 0.18) < 1e-3) raisedSidewalkQuads += 1;
  if (layer === drainLayer && Math.abs(fracY - 0.94) < 1e-3) recessedDrainQuads += 1;
}
assert.ok(dashedNS > 0 && dashedEW > 0, `oriented dashed lanes (NS=${dashedNS}, EW=${dashedEW})`);
assert.ok(crossNS > 0 && crossEW > 0, `oriented crosswalks (NS=${crossNS}, EW=${crossEW})`);
assert.ok(raisedCurbQuads > 0, `0.18m raised curb quads emitted (${raisedCurbQuads})`);
assert.ok(raisedSidewalkQuads > 0, `0.18m raised sidewalk quads emitted (${raisedSidewalkQuads})`);
assert.ok(recessedDrainQuads > 0, `0.06m recessed drain quads emitted (${recessedDrainQuads})`);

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
  assert.equal(medievalTileCounts.get(tile) ?? 0, 0, `medieval_town omits ${tile}`);
}
const thornhold = compileShowcaseWorld('thornhold_basin');
assert.equal(
  evaluateWorldAudit(thornhold).hardGates.filter((g) => !g.passed).length,
  0,
  'thornhold_basin passes all hard gates',
);
const thornholdTiles = countResolvedTiles(thornhold);
for (const tile of URBAN_TERRAIN_TILES) {
  assert.equal(thornholdTiles.get(tile) ?? 0, 0, `thornhold_basin omits ${tile}`);
}

// 5. Owning-structure mullion resolution works cleanly even when medieval & modern settlements overlap.
const anodizedLayer = resolveAnyTileLayer('arch_anodized_metal');
const timberLayer = resolveAnyTileLayer('timber_trim');
assert.notEqual(anodizedLayer, timberLayer);
assert.equal(resolveWindowFrameLayerForRegime('modern_urban', 'timber_stone'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'concrete_glass'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'modular_alloy'), anodizedLayer);
assert.equal(resolveWindowFrameLayerForRegime('medieval_town', 'timber_stone'), timberLayer);

const medSettle = thornhold.settlements[0]!;
const modernSettle = urbanA.settlements.find((s) => s.regime === 'modern_urban')!;
const medBuilding = medSettle.placements.find((p) => {
  const grid = thornhold.structures?.[p.structure]?.grid;
  return grid && grid.states.some((st) => st.includes('glass'));
})!;
// Place the modern settlement center right on top of the medieval building to prove no distance guessing.
const overlapProduct = {
  ...thornhold,
  settlements: [
    { ...medSettle, placements: [medBuilding] },
    {
      ...modernSettle,
      at: [medBuilding.position[0], medBuilding.position[2]] as const,
      placements: [
        {
          ...medBuilding,
          alias: 'overlap_modern_tower',
          position: [
            medBuilding.position[0] + 18,
            medBuilding.position[1],
            medBuilding.position[2],
          ] as const,
        },
      ],
    },
  ],
};

const makeOverlapVol = (originX: number, originZ: number, minY: number): ChunkVoxelVolume => {
  const n = 36;
  const stride = n + 2;
  const height = 24;
  return {
    originX,
    originZ,
    n,
    stride,
    stepM: 1,
    stepY: 1,
    minY,
    height,
    wordsY: 1,
    layers: new Uint8Array(stride * stride * height),
    opaqueBits: new Uint32Array(stride * stride),
    skyLight: new Uint8Array(stride * stride * height).fill(255),
    wetCol: new Uint8Array(stride * stride),
    colTops: new Int32Array(stride * stride),
    subVoxels: [],
    subMap: new Map(),
    haloSubKinds: new Map(),
    overhangColliders: [],
    sharedArchitectureVoxels: null,
    lightEmitters: new Set(),
  };
};

const overlapVol = makeOverlapVol(
  Math.floor(medBuilding.position[0]) - 8,
  Math.floor(medBuilding.position[2]) - 12,
  Math.floor(medBuilding.position[1]) - 2,
);
stampWorldArchBlocks(overlapVol, overlapProduct);
const panes = overlapVol.subVoxels.filter((sv) => sv.layer === WORLD_GLASS_LAYER);
assert.ok(panes.length > 0, 'stamped overlapping buildings contain glass panes');
const splitX = medBuilding.position[0] + 9;
const medPanes = panes.filter((sv) => overlapVol.originX + sv.x < splitX);
const modPanes = panes.filter((sv) => overlapVol.originX + sv.x >= splitX);
assert.ok(medPanes.length > 0 && modPanes.length > 0, 'both overlapping buildings stamped panes');
for (const p of medPanes)
  assert.equal(p.frameLayer, timberLayer, 'medieval panes keep timber_trim');
for (const p of modPanes)
  assert.equal(p.frameLayer, anodizedLayer, 'modern panes get anodized_metal');

const ovTerrain = createTerrainMeshBuffers();
const ovWin = createTerrainMeshBuffers();
emitWorldGlass(overlapVol, ovTerrain, ovWin);
const emittedFrameLayers = new Set<number>();
for (let i = 1; i < ovTerrain.uv1!.length; i += 2) {
  emittedFrameLayers.add(Math.round(ovTerrain.uv1![i]! * 255));
}
assert.ok(emittedFrameLayers.has(timberLayer) && emittedFrameLayers.has(anodizedLayer));

console.log('worldurban tests ok');
