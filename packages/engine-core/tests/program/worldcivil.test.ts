import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { emitWorldLeafBlocks } from '../../src/export/targets/gltf/world/worldLeafBlocks';
import {
  createEmptyLeafVolume,
  leafVoxelIndex,
} from '../../src/export/targets/gltf/world/worldLeafVolume';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { assertBridgeAlignmentAndClearance } from '../support/bridgeclearance';
import { TOWN_SRC } from '../support/towns';
import { assertWindingMatchesNormals } from '../support/winding';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { compileAndAudit } from '../support/worldcivil';

const CITADEL_SRC = `ashfox 1
world stone_citadel {
${VILLAGE_TREE_IMPORTS}
  import "../structures/stone_chapel.ashfox" as stone_chapel;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 65; hydrology { rivers = 0; lakes = false; } }
  region crest { landform = continent; at = (0, 0); radius = 122; elevation = 56; climate = temperate; blend = 24; }
  region crag { landform = ridged_spire; at = (-74, 74); radius = 38; elevation = 94; climate = temperate; blend = 16; }
  settlement high_keep { at = (-28, -14); radius = 48; tier = walled_city; plan = citadel; palette = masonry_slate; fortified = true; buildings { stone_chapel as keep_chapel; thatch_cottage as bailey_house; } }
  settlement watch_gate { at = (64, 24); radius = 14; }
  road keep_causeway { from = high_keep; to = watch_gate; width = 6; max_slope = 0.25; surface = cobble; }
}`;

const FLOOD_BRIDGE_SRC = `ashfox 1
world flood_bridge_probe {
${VILLAGE_TREE_IMPORTS}
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 99; hydrology { rivers = 1; lakes = true; } }
  region ridge { landform = continent; at = (0, 0); radius = 118; elevation = 50; climate = temperate; blend = 22; }
  region spire { landform = ridged_spire; at = (0, -80); radius = 40; elevation = 86; climate = temperate; blend = 16; }
  settlement west_hamlet { at = (-64, -4); tier = hamlet; radius = 22; }
  settlement east_hamlet { at = (64, 4); tier = hamlet; radius = 22; }
  road main_way { from = west_hamlet; to = east_hamlet; width = 5; max_slope = 0.25; surface = cobble; }
  bridge off_axis_arch { on = main_way; at = (0, 16); span = 14; width = 5; style = arch; }
  poi stone_post { asset = town_signpost; at = (-23, 3.5); facing = north; }
}`;

const RIVER_RELOC_SRC = `ashfox 1
world river_civil {
${VILLAGE_TREE_IMPORTS}
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 77; hydrology { rivers = 4; lakes = false; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement west_town {
    at = (-68, 56); radius = 26; flatten { blend = 12; elevation = 7; }
    tier = village; plan = main_street; palette = timber_stone;
    buildings { use river_inn : tavern { offset = (33, 0, -16); facing = south; } }
  }
  settlement east_post { at = (-12, 34); radius = 14; flatten { blend = 10; } }
  road span_road { from = west_town; through = [(-44, 52)]; to = east_post; width = 5; max_slope = 0.28; surface = cobble; }
}`;

// 1. Town parcels, bridge alignment, and voxel region mesh winding.
const town = compileAndAudit(TOWN_SRC, 'medieval_town.ashfox');
const aldwick = town.settlements.find((it) => it.name === 'aldwick')!;
assert.equal(aldwick.theme?.tag, 'medieval_town');
assert.ok(aldwick.placements.filter((p) => p.alias.startsWith('lot_')).length >= 2);
assertBridgeAlignmentAndClearance(town);
const half = town.source.terrain.size * 0.5;
const reg = buildVoxelRegionMesh(town, -half, -half, town.source.terrain.size, 1);
assert.ok(reg.terrain.positions.length / 12 >= 24);
assertWindingMatchesNormals(reg.terrain, 'arch bridge array uvs');

// 2. Citadel fortification + elevated keep.
const citadel = compileAndAudit(CITADEL_SRC, 'stone_citadel.ashfox');
const keep = citadel.settlements.find((it) => it.name === 'high_keep')!;
assert.ok(
  keep.village?.fortification &&
    keep.village.fortification.towers.length >= 4 &&
    keep.village.fortification.wallSegments.length >= 4,
);

// 3. Bridge routing + flooded abutment hard gate.
const flood = compileAndAudit(FLOOD_BRIDGE_SRC, 'flood_bridge_probe.ashfox');
const br = flood.bridges.find((b) => b.name === 'off_axis_arch')!;
const waterLevel = new Float32Array(flood.heightfield.waterLevel);
const aIdx = worldGridIndex(
  flood.heightfield,
  br.position[0] + br.direction[0] * (br.span * 0.5 + 1.0),
  br.position[2] + br.direction[1] * (br.span * 0.5 + 1.0),
);
waterLevel[aIdx] = flood.heightfield.heights[aIdx]! + 1.5;
const floodGate = evaluateWorldAudit({
  ...flood,
  heightfield: { ...flood.heightfield, waterLevel },
}).hardGates.find((g) => g.id === 'zero_flooded_civil')!;
assert.equal(floodGate.passed, false);

// 4. River crossings bridged & detached building pad fails closed.
const reloc = compileAndAudit(RIVER_RELOC_SRC, 'river_reloc.ashfox');
assertBridgeAlignmentAndClearance(reloc);
assert.ok(reloc.crossings.every((c) => c.bridged));
assert.throws(
  () =>
    compileTestWorld(
      parseWorldSource(
        RIVER_RELOC_SRC.replace('offset = (33, 0, -16)', 'offset = (33, 2, -16)'),
        'river_reloc_lifted.ashfox',
      ),
    ),
  /cell .*detached building pad/,
);

// 5. Canopy foliage emits deterministic silhouette fringes with interior occlusion < outer tips.
{
  const scratch = ensureChunkColumnScratch(null, 18 * 18);
  fillChunkColumnScratch(town, -half, -half, 1, 16, scratch);
  const vol = buildChunkVoxelVolume(town, scratch, -half, -half, 16, 1, 1);
  vol.skyLight.fill(255);
  const lv = createEmptyLeafVolume(vol);
  for (let z = 4; z < 8; z += 1)
    for (let x = 4; x < 8; x += 1)
      for (let y = 2; y < 6; y += 1) {
        lv.cells[leafVoxelIndex(lv, x + 1, y, z + 1)] = 1;
        lv.count += 1;
      }
  const bare = emitWorldLeafBlocks(town, vol, lv, 1, undefined, false)!;
  const fringed = emitWorldLeafBlocks(town, vol, lv, 1, undefined, true)!;
  assert.deepEqual(emitWorldLeafBlocks(town, vol, lv, 1, undefined, true), fringed);
  assert.ok(fringed.indices.length > bare.indices.length, 'fringe fins expand canopy silhouette');
  let minShade = 1;
  let maxShade = 0;
  for (let i = 0; i < fringed.colors.length; i += 4) {
    minShade = Math.min(minShade, fringed.colors[i]!);
    maxShade = Math.max(maxShade, fringed.colors[i]!);
  }
  assert.ok(
    maxShade - minShade > 0.3,
    `expected canopy shade contrast > 0.3, got ${maxShade - minShade}`,
  );
}

console.log('worldcivil tests ok');
