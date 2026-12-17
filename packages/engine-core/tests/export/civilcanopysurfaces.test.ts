import assert from 'node:assert/strict';
import { resolveCivilProfiles } from '../../src/compiler/world/civilProfiles';
import { resolveSurfaces } from '../../src/compiler/surface/surfaces';
import { compileWorldCivilBlocks } from '../../src/compiler/world/civilBlocks';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { sourceTable } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { stampHorizonTreeSilhouettes } from '../../src/export/targets/gltf/world/worldTreeStamp';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { parseWorldSource } from '../../src/project/world';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { compileWithStdLook, STD_LOOK_LIBRARY } from '../support/look';
import { ALL_TREE_IMPORTS, compileTestWorld, worldStructures } from '../support/world';

// Build a renamed surface set containing neither `moss` nor `stone_brick` (nor `mossy_stone_bricks`,
// `alpine_cliff`, `bridge_arch`, or `beach_sand`), plus an alternate crimson canopy surface.
const renamedFiles = new Map(
  [...STD_LOOK_LIBRARY].map(([spec, body]) => {
    if (spec === 'std/world/surface/terrain') {
      body = body
        .replace('tiles = [moss];', 'tiles = [lichen_carpet];')
        .replace('tiles = [bridge_arch];', 'tiles = [harbor_arch];')
        .replace(
          'tiles = [beach_sand, sand]; strata = [beach_sand, alpine_cliff];',
          'tiles = [dune_sand, sand]; strata = [dune_sand, slate_escarpment];',
        )
        .replaceAll('strata = [alpine_cliff];', 'strata = [slate_escarpment];')
        .replaceAll('strata = [dirt, alpine_cliff];', 'strata = [dirt, slate_escarpment];')
        .replaceAll(
          'strata = [cave_stone, alpine_cliff];',
          'strata = [cave_stone, slate_escarpment];',
        )
        .replace('tiles = [alpine_cliff];', 'tiles = [slate_escarpment];');
    } else if (spec === 'std/world/surface/structure') {
      body = body
        .replace(
          'tiles = [arch_stone_brick, stone_brick, stone_bricks];',
          'tiles = [dressed_granite];',
        )
        .replace('tiles = [arch_moss_brick, mossy_stone_bricks];', 'tiles = [damp_granite];')
        .replace('tiles = [leaf_sakura];', 'tiles = [crimson_canopy];');
    }
    return [virtualLibraryLogicalPath(spec), body] as const;
  }),
);
const { records } = createRecordScope(renamedFiles.keys(), (path) => renamedFiles.get(path));
const renamedSurfaces = resolveSurfaces(records);
const renamedProfiles = resolveCivilProfiles(records);

// Verify neither `moss` nor `stone_brick` exists anywhere in the renamed surface catalog.
const allTiles = new Set(renamedSurfaces.flatMap((s) => [s.id, ...s.value.tiles]));
assert.equal(allTiles.has('moss'), false, 'renamed surface set must not contain moss');
assert.equal(
  allTiles.has('stone_brick'),
  false,
  'renamed surface set must not contain stone_brick',
);
assert.equal(
  allTiles.has('mossy_stone_bricks'),
  false,
  'renamed surface set must not contain mossy_stone_bricks',
);
assert.equal(
  allTiles.has('alpine_cliff'),
  false,
  'renamed surface set must not contain alpine_cliff',
);
assert.equal(renamedProfiles.roadBindings.masonry, 'dressed_granite');
assert.equal(renamedProfiles.roadBindings.weathered, 'damp_granite');
assert.equal(renamedProfiles.roadBindings.arch, 'harbor_arch');
assert.equal(renamedProfiles.roadBindings.embankment, 'slate_escarpment');
assert.equal(renamedProfiles.roadBindings.damp, 'lichen_carpet');

// Compile a real sloped road + retaining wall + alternate tree canopy world on the renamed surface set.
const WORLD_SRC = `ashfox 1
world renamed_surfaces_probe {
${ALL_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; seed = 19; sea_level = -20; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (-28, 0); radius = 64; elevation = 8; climate = temperate; blend = 16; }
  region ridge { landform = continent; at = (28, 0); radius = 48; elevation = 24; climate = temperate; blend = 16; }
  settlement west { at = (-28, 0); radius = 12; safe_zone = 4; }
  settlement east { at = (28, 0); radius = 12; safe_zone = 4; }
  road ridge_road { from = west; to = east; surface = cobble; width = 4; max_slope = 0.5; }
  scatter blossoms { asset = blossom_maple; biome = any; density = 0.25; min_spacing = 10; avoid = [settlements]; }
}`;

const parsedWorld = parseWorldSource(WORLD_SRC, 'renamed_surfaces_probe.ashfox');
const baseWorld = compileTestWorld(parsedWorld);
const renamedWorld = compileWithStdLook(
  parsedWorld,
  {
    file: 'renamed_surfaces_probe.ashfox',
    trees: baseWorld.trees,
    naturalProps: baseWorld.naturalProps,
    structures: worldStructures(parsedWorld),
  },
  undefined,
  renamedProfiles,
  renamedSurfaces,
);

// Verify compiled civil blocks resolve retaining walls, foundations, shoulders, and curbs from renamed data.
const civilTiles = new Set((renamedWorld.civilBlocks ?? []).map((b) => b.tile));
assert.equal(civilTiles.has('moss'), false);
assert.equal(civilTiles.has('stone_brick'), false);
assert.equal(civilTiles.has('mossy_stone_bricks'), false);
assert.equal(civilTiles.has('alpine_cliff'), false);

// Add explicit quay + masonry retaining walls and verify they resolve via roadBindings.
const extraCivil = compileWorldCivilBlocks({
  rejectFoundation: (actual, expected) => {
    throw new Error(`bad foundation ${actual} vs ${expected}`);
  },
  settlements: [
    {
      name: 'hold',
      at: [0, 0],
      radius: 8,
      safeZone: 2,
      padElevation: 12,
      placements: [],
      village: {
        plan: 'plaza_ring',
        center: 'none',
        dressing: 'low',
        plazaCenter: [0, 0],
        plazaElevation: 12,
        plazaRadius: 0,
        lanes: [],
        plinths: [],
        exclusionMasks: [],
        props: [],
        retainingWalls: [
          {
            id: 'w_quay',
            style: 'quay',
            start: [0, 0],
            end: [4, 0],
            topY: 14,
            bottomY: 10,
            thickness: 1,
          },
          {
            id: 'w_masonry',
            style: 'masonry',
            start: [0, 2],
            end: [4, 2],
            topY: 14,
            bottomY: 10,
            thickness: 1,
          },
        ],
      },
    },
  ],
  structures: {},
  bridges: [],
  roads: renamedWorld.roads,
  heights: renamedWorld.heightfield.heights,
  baseHeights: renamedWorld.heightfield.heights,
  roadMask: renamedWorld.heightfield.roadMask,
  roadSurface: renamedWorld.heightfield.roadSurface,
  roadBindings: renamedProfiles.roadBindings,
  biomes: renamedWorld.heightfield.biomes,
  biomeProfiles: renamedWorld.heightfield.biomeProfiles,
  riverMask: renamedWorld.heightfield.riverMask,
  waterLevel: renamedWorld.heightfield.waterLevel,
  seaLevel: renamedWorld.heightfield.seaLevel,
  gridSize: renamedWorld.heightfield.gridSize,
  size: renamedWorld.heightfield.size,
  chunkSize: renamedWorld.heightfield.chunkSize,
});
assert.ok(
  extraCivil.civilBlocks
    .filter((b) => b.ownerId === 'w_quay')
    .every((b) => b.tile === 'harbor_arch'),
);
assert.ok(
  extraCivil.civilBlocks
    .filter((b) => b.ownerId === 'w_masonry')
    .every((b) => b.tile === 'dressed_granite'),
);

// Build near chunks and distant horizon mesh on the renamed surface set (must not reference moss/stone_brick).
const chunk = buildWorldChunkArtifact(renamedWorld, 0, 0);
assert.ok(chunk.glbBytes.byteLength > 0);
assert.ok(!chunk.surfaceIds.includes('moss'));
assert.ok(!chunk.surfaceIds.includes('stone_brick'));

// Verify horizon tree silhouettes stamp the compiled species leaf surface (sakura / maple_autumn) rather than moss.
const blossomTree = renamedWorld.scatters.find((s) => s.asset === 'blossom_maple');
assert.ok(blossomTree, 'expected blossom_maple tree placement');
const table = sourceTable(renamedWorld);
const blossomLeafLayers = new Set([
  table.index('crimson_canopy'),
  table.index('leaf_maple_autumn'),
]);
const originX = Math.floor(blossomTree.position[0] / 64) * 64;
const originZ = Math.floor(blossomTree.position[2] / 64) * 64;
const scratch = ensureChunkColumnScratch(null, 18 * 18);
fillChunkColumnScratch(renamedWorld, originX, originZ, 4, 16, scratch);
const horizonVol = buildChunkVoxelVolume(
  renamedWorld,
  scratch,
  originX,
  originZ,
  16,
  4,
  1,
  undefined,
  4,
  true,
);
const beforeCount = horizonVol.layers.filter((v) => v > 0 && blossomLeafLayers.has(v - 1)).length;
stampHorizonTreeSilhouettes(horizonVol, renamedWorld);
const afterCount = horizonVol.layers.filter((v) => v > 0 && blossomLeafLayers.has(v - 1)).length;
assert.ok(
  afterCount > beforeCount,
  `horizon tree silhouettes must stamp species leaf surface (before=${beforeCount}, after=${afterCount})`,
);

// Distant horizon GLB builds cleanly on the renamed surface set.
const horizon = buildWorldHorizonGlb(renamedWorld);
assert.ok(horizon.byteLength > 0);

console.log('civil and canopy renamed-surface tests ok');
