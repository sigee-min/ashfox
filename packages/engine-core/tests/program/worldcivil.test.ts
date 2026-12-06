import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { parseWorldSource } from '../../src/project/world';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { compileTestWorld } from '../support/world';

const RURAL_SRC = `ashfox 1
world rural_hamlet {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 1; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 62; elevation = 44; climate = temperate; blend = 18; }
  region north_ridge { landform = ridged_spire; at = (0, -48); radius = 28; elevation = 72; climate = temperate; blend = 14; }
  settlement oakford { at = (-24, 14); tier = hamlet; plan = main_street; palette = timber_stone; }
  settlement millside { at = (24, 18); tier = hamlet; plan = crossroads; palette = timber_stone; }
  road mill_lane { from = oakford; to = millside; width = 4; max_slope = 0.25; surface = dirt; }
}`;

const TOWN_SRC = `ashfox 1
world medieval_town {
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 43; hydrology { rivers = 1; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 116; elevation = 52; climate = temperate; blend = 24; }
  region north_spire { landform = ridged_spire; at = (0, -76); radius = 44; elevation = 92; climate = temperate; blend = 18; }
  settlement aldwick { at = (-36, 22); tier = town; plan = plaza_ring; palette = stucco_tile; buildings { tavern as market_inn; } }
  settlement south_post { at = (48, 34); radius = 14; }
  road market_road { from = aldwick; to = south_post; width = 5; max_slope = 0.25; surface = cobble; }
  bridge river_arch { on = market_road; at = (8, 28); span = 12; width = 5; style = arch; }
}`;

const CITADEL_SRC = `ashfox 1
world stone_citadel {
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 65; hydrology { rivers = 0; lakes = false; } }
  region crest { landform = continent; at = (0, 0); radius = 122; elevation = 56; climate = temperate; blend = 24; }
  region crag { landform = ridged_spire; at = (-74, 74); radius = 38; elevation = 94; climate = temperate; blend = 16; }
  settlement high_keep { at = (-28, -14); radius = 48; tier = walled_city; plan = citadel; palette = masonry_slate; fortified = true; }
  settlement watch_gate { at = (64, 24); radius = 14; }
  road keep_causeway { from = high_keep; to = watch_gate; width = 6; max_slope = 0.25; surface = cobble; }
}`;

const MODERN_SRC = `ashfox 1
world metro_grid {
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  region backdrop { landform = ridged_spire; at = (-116, -116); radius = 44; elevation = 88; climate = temperate; blend = 18; }
  settlement downtown { at = (-52, 8); radius = 64; tier = metropolis; plan = grid; palette = concrete_glass; fortified = false; }
  settlement harbor_yard { at = (72, 22); radius = 34; tier = village; plan = grid; palette = concrete_glass; }
  road central_ave { from = downtown; to = harbor_yard; width = 8; max_slope = 0.18; surface = asphalt; }
  bridge metro_viaduct { on = central_ave; at = (14, 15); span = 16; width = 8; style = girder; }
}`;

const MEDIEVAL_PROPS = new Set(['cart', 'barrel', 'well', 'hay_bale', 'torch_post']);

const compileAndAudit = (src: string, name: string) => {
  const prod = compileTestWorld(parseWorldSource(src, name));
  const audit = evaluateWorldAudit(prod);
  const failed = audit.hardGates.filter((g) => !g.passed);
  assert.equal(failed.length, 0, `${name} failed hard gates: ${JSON.stringify(failed)}`);
  return prod;
};

const testRuralHamlet = (): void => {
  const prod = compileAndAudit(RURAL_SRC, 'rural_hamlet.ashfox');
  const s = prod.settlements.find((it) => it.name === 'oakford')!;
  assert.equal(s.regime, 'rural');
  assert.ok((s.gates?.length ?? 0) >= 1, 'rural hamlet exports Gate Portals');
  assert.ok(prod.roads[0]!.surface === 'dirt');
};

const testMedievalTown = (): void => {
  const prod = compileAndAudit(TOWN_SRC, 'medieval_town.ashfox');
  const s = prod.settlements.find((it) => it.name === 'aldwick')!;
  assert.equal(s.regime, 'medieval_town');
  const parcels = s.village?.parcels ?? [];
  const occupied = parcels.filter((p) => p.occupiedBy === 'market_inn');
  assert.equal(occupied.length, 1, 'authored building preserves occupiedBy on returned parcel');
  const synth = s.village?.synthBuildings ?? [];
  assert.ok(synth.length >= 3);
  assert.equal(
    synth.some((b) =>
      occupied.some(
        (p) => Math.hypot(b.position[0] - p.center[0], b.position[2] - p.center[1]) < 1.5,
      ),
    ),
    false,
    'synth building does not build on occupied parcel',
  );
  const b = prod.bridges.find((br) => br.name === 'river_arch')!;
  assert.equal(b.style, 'arch');
};

const testCastleCitadel = (): void => {
  const prod = compileAndAudit(CITADEL_SRC, 'stone_citadel.ashfox');
  const s = prod.settlements.find((it) => it.name === 'high_keep')!;
  assert.equal(s.regime, 'castle_citadel');
  const fort = s.village?.fortification;
  assert.ok(fort && fort.towers.length >= 4 && fort.wallSegments.length >= 4);
  const synth = s.village?.synthBuildings ?? [];
  const keepMaxY = Math.max(...synth.map((b) => b.baseY));
  const wardMinY = Math.min(...synth.map((b) => b.baseY));
  assert.ok(keepMaxY >= wardMinY + 3, 'citadel keep elevates above outer bailey');
};

const testModernUrban = (): void => {
  const prod = compileAndAudit(MODERN_SRC, 'metro_grid.ashfox');
  const s = prod.settlements.find((it) => it.name === 'downtown')!;
  assert.equal(s.regime, 'modern_urban');
  const v = s.village!;
  assert.equal(v.farmPlots?.length ?? 0, 0, 'modern city has zero farmland');
  assert.equal(v.fortification, undefined, 'modern city has zero medieval walls');
  const synth = v.synthBuildings ?? [];
  assert.ok(
    synth.some((b) => b.archetype === 'modern_tower' || b.archetype === 'flat_podium'),
    'modern city synthesizes modern towers/podiums',
  );
  assert.ok(
    synth.every((b) => b.roofPitch === 0),
    'modern roofs stay flat',
  );
  assert.ok(Math.max(...synth.map((b) => b.floors)) >= 4, 'modern city builds multi-floor towers');
  assert.ok(
    v.lanes.some((l) => (l.curbHeightM ?? 0) >= 0.15),
    'modern grid lanes have curbs',
  );
  for (const prop of v.props) {
    assert.equal(MEDIEVAL_PROPS.has(prop.kind), false, `unexpected medieval prop: ${prop.kind}`);
  }
  const viaduct = prod.bridges.find((b) => b.name === 'metro_viaduct')!;
  assert.equal(viaduct.style, 'girder');
  assert.ok(
    Math.abs(viaduct.position[1] - (viaduct.deckEnds[0] + viaduct.deckEnds[1]) * 0.5) <= 0.05,
    'girder deck flat zero-hump',
  );
  const bundle = buildWorldGltfBundle(prod);
  assert.ok(bundle.chunks.length === 16, 'modern world exports chunk GLBs');
};

const testBridgeFlood = (): void => {
  const src = `ashfox 1
world flood_bridge_probe {
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 99; hydrology { rivers = 1; lakes = true; } }
  region ridge { landform = continent; at = (0, 0); radius = 118; elevation = 50; climate = temperate; blend = 22; }
  region spire { landform = ridged_spire; at = (0, -80); radius = 40; elevation = 86; climate = temperate; blend = 16; }
  settlement west_hamlet { at = (-64, -4); tier = hamlet; radius = 22; }
  settlement east_hamlet { at = (64, 4); tier = hamlet; radius = 22; }
  road main_way { from = west_hamlet; to = east_hamlet; width = 5; max_slope = 0.25; surface = cobble; }
  bridge off_axis_arch { on = main_way; at = (0, 16); span = 14; width = 5; style = arch; }
  poi stone_post { asset = rune_pillar; at = (-22, 2); facing = north; }
}`;
  const prod = compileAndAudit(src, 'flood_bridge_probe.ashfox');
  const br = prod.bridges.find((b) => b.name === 'off_axis_arch')!;
  const road = prod.roads.find((r) => r.name === 'main_way')!;
  const minRoadDist = Math.min(
    ...road.points.map((p) => Math.hypot(p[0] - br.position[0], p[2] - br.position[2])),
  );
  assert.ok(minRoadDist <= 3.0, 'authored bridge acts as mandatory routing waypoint');
  const poi = prod.pois.find((p) => p.name === 'stone_post')!;
  const minPoiDist = Math.min(
    ...road.points.map((p) => Math.hypot(p[0] - poi.position[0], p[2] - poi.position[2])),
  );
  assert.ok(
    minPoiDist >= 1.4,
    `road centerline stays >=1.4m clear of POI (got ${minPoiDist.toFixed(2)})`,
  );
  const waterLevel = new Float32Array(prod.heightfield.waterLevel);
  const ax = br.position[0] + br.direction[0] * (br.span * 0.5 + 1.0);
  const az = br.position[2] + br.direction[1] * (br.span * 0.5 + 1.0);
  const aIdx = worldGridIndex(prod.heightfield, ax, az);
  waterLevel[aIdx] = prod.heightfield.heights[aIdx]! + 1.5;
  const floodedAudit = evaluateWorldAudit({
    ...prod,
    heightfield: { ...prod.heightfield, waterLevel },
  });
  const floodGate = floodedAudit.hardGates.find((g) => g.id === 'zero_flooded_civil')!;
  assert.equal(floodGate.passed, false, 'flooded bridge abutment outside deck must fail audit');
  assert.ok(floodGate.targets.includes(`${br.name}:abutment`), 'reports flooded bridge abutment');
};

const testLodColliders = (): void => {
  const prod = compileAndAudit(MODERN_SRC, 'lod_probe.ashfox');
  const viaduct = prod.bridges[0]!;
  const half = prod.source.terrain.size * 0.5;
  const cs = prod.source.terrain.chunkSize;
  const ox = Math.floor((viaduct.position[0] + half) / cs) * cs - half;
  const oz = Math.floor((viaduct.position[2] + half) / cs) * cs - half;
  const boxes = buildChunkBoxColliders(prod, ox, oz, [], []);
  const bridgeBoxes = boxes.filter((b) => b.kind === 'bridge');
  assert.ok(bridgeBoxes.length >= 2, 'bridge collider uses multiple profile segments');
  const lod1 = buildVoxelRegionMesh(prod, ox, oz, cs, 2);
  assert.ok(
    lod1.terrain.positions.length > 0,
    'LOD1 chunk mesh builds with road-preserving downsample',
  );
};

testRuralHamlet();
testMedievalTown();
testCastleCitadel();
testModernUrban();
testBridgeFlood();
testLodColliders();
console.log('worldcivil tests ok');
