import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { buildChunkBoxColliders } from '../../src/export/targets/gltf/world/worldColliders';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import { resolveColumnSurface } from '../../src/export/targets/gltf/world/worldSurfaceTable';
import { parseWorldSource } from '../../src/project/world';
import { bridgeDeckHeightAt } from '../../src/compiler/world/bridgeDeck';
import { navSurfaceY, worldGridIndex } from '../../src/compiler/world/walkability';
import { assertWindingMatchesNormals } from '../support/winding';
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
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 43; hydrology { rivers = 1; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 116; elevation = 52; climate = temperate; blend = 24; }
  region north_spire { landform = ridged_spire; at = (0, -76); radius = 44; elevation = 92; climate = temperate; blend = 18; }
  settlement aldwick { at = (-36, 22); tier = town; plan = plaza_ring; palette = stucco_tile; buildings { tavern as market_inn; thatch_cottage as first_house; } }
  settlement south_post { at = (48, 34); radius = 14; }
  road market_road { from = aldwick; to = south_post; width = 5; max_slope = 0.25; surface = cobble; }
  bridge river_arch { on = market_road; at = (8, 28); span = 12; width = 5; style = arch; }
}`;

const CITADEL_SRC = `ashfox 1
world stone_citadel {
  import "../structures/stone_chapel.ashfox" as stone_chapel;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 65; hydrology { rivers = 0; lakes = false; } }
  region crest { landform = continent; at = (0, 0); radius = 122; elevation = 56; climate = temperate; blend = 24; }
  region crag { landform = ridged_spire; at = (-74, 74); radius = 38; elevation = 94; climate = temperate; blend = 16; }
  settlement high_keep { at = (-28, -14); radius = 48; tier = walled_city; plan = citadel; palette = masonry_slate; fortified = true; buildings { stone_chapel as keep_chapel; thatch_cottage as bailey_house; } }
  settlement watch_gate { at = (64, 24); radius = 14; }
  road keep_causeway { from = high_keep; to = watch_gate; width = 6; max_slope = 0.25; surface = cobble; }
}`;

const MODERN_SRC = `ashfox 1
world metro_grid {
  import "../structures/timber_house.ashfox" as timber_house;
  terrain { size = 384u; chunk_size = 96u; sea_level = 0; seed = 88; hydrology { rivers = 1; lakes = false; } }
  region plain { landform = continent; at = (0, 0); radius = 180; elevation = 48; climate = temperate; blend = 28; }
  region backdrop { landform = ridged_spire; at = (-116, -116); radius = 44; elevation = 88; climate = temperate; blend = 18; }
  settlement downtown { at = (-52, 8); radius = 64; tier = metropolis; plan = grid; palette = concrete_glass; fortified = false; buildings { timber_house as metro_hall; } }
  settlement harbor_yard { at = (72, 22); radius = 34; tier = village; plan = grid; palette = concrete_glass; }
  road central_ave { from = downtown; to = harbor_yard; width = 8; max_slope = 0.18; surface = asphalt; }
  bridge metro_viaduct { on = central_ave; at = (14, 15); span = 16; width = 8; style = girder; }
}`;

const HOUSE_ROLES = { thatch_cottage: 'dwelling', timber_house: 'row_house' } as const;

const compileAndAudit = (src: string, name: string) => {
  const prod = compileTestWorld(parseWorldSource(src, name), {}, HOUSE_ROLES);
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
  const infill = s.placements.filter((p) => p.alias.startsWith('lot_'));
  assert.ok(infill.length >= 2, `expected real Structure infill placements, got ${infill.length}`);
  assert.equal(
    infill.some((b) =>
      occupied.some(
        (p) => Math.hypot(b.position[0] - p.center[0], b.position[2] - p.center[1]) < 1.5,
      ),
    ),
    false,
    'infill structure does not build on occupied parcel',
  );
  const laneIds = (s.village?.lanes ?? []).map((l) => l.id);
  assert.equal(new Set(laneIds).size, laneIds.length, 'lanes off one junction keep their own ids');
  const b = prod.bridges.find((br) => br.name === 'river_arch')!;
  assert.equal(b.style, 'arch');
};

const testCastleCitadel = (): void => {
  const prod = compileAndAudit(CITADEL_SRC, 'stone_citadel.ashfox');
  const s = prod.settlements.find((it) => it.name === 'high_keep')!;
  assert.equal(s.regime, 'castle_citadel');
  const fort = s.village?.fortification;
  assert.ok(fort && fort.towers.length >= 4 && fort.wallSegments.length >= 4);
  assert.ok(s.placements.length >= 2, 'citadel populates parcels with real Structure placements');
  const parcelElevs = (s.village?.parcels ?? []).map((p) => p.elevation);
  assert.ok(
    Math.max(...parcelElevs) >= Math.min(...parcelElevs) + 3,
    'citadel keep elevates above outer bailey',
  );
};

const testModernUrban = (): void => {
  const prod = compileAndAudit(MODERN_SRC, 'metro_grid.ashfox');
  const s = prod.settlements.find((it) => it.name === 'downtown')!;
  assert.equal(s.regime, 'modern_urban');
  const v = s.village!;
  assert.equal(v.farmPlots?.length ?? 0, 0, 'modern city has zero farmland');
  assert.equal(v.fortification, undefined, 'modern city has zero medieval walls');
  assert.ok(s.placements.length >= 4, 'modern city fills parcels with real Structure placements');
  assert.ok(
    v.lanes.some((l) => (l.curbHeightM ?? 0) >= 0.15),
    'modern grid lanes have curbs',
  );
  for (const prop of v.props) {
    const modern = prop.asset.startsWith('modern_') || /^(fountain|tree)$/.test(prop.kind);
    assert.ok(modern, `unexpected medieval prop: ${prop.asset}`);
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
  poi stone_post { asset = town_signpost; at = (-22, 2); facing = north; }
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
  assert.ok(bridgeBoxes.length >= 1, 'cardinal flat bridge collider emits merged deck box(es)');
  const spanCovered = bridgeBoxes.reduce(
    (sum, b) => sum + Math.max(b.max[0] - b.min[0], b.max[2] - b.min[2]),
    0,
  );
  assert.ok(spanCovered >= viaduct.span * 0.4, 'bridge collider spans deck within chunk');
  const lod1 = buildVoxelRegionMesh(prod, ox, oz, cs, 2);
  assert.ok(
    lod1.terrain.positions.length > 0,
    'LOD1 chunk mesh builds with road-preserving downsample',
  );
};

const RIVER_RELOC_SRC = `ashfox 1
world river_civil {
  import "../structures/tavern.ashfox" as tavern;
  terrain { size = 256u; chunk_size = 64u; sea_level = 0; seed = 77; hydrology { rivers = 4; lakes = false; } }
  region valley_basin { landform = basin; at = (0, 0); radius = 124; elevation = 64; climate = temperate; blend = 24; }
  region frost_spire { landform = ridged_spire; at = (8, -14); radius = 60; elevation = 116; climate = tundra; blend = 18; }
  settlement west_town {
    at = (-68, 56);
    radius = 26;
    flatten { blend = 12; elevation = 7; }
    tier = village;
    plan = main_street;
    palette = timber_stone;
    buildings { tavern as river_inn { offset = (33, 0, -16); facing = south; } }
  }
  settlement east_post { at = (-12, 34); radius = 14; flatten { blend = 10; } }
  road span_road { from = west_town; through = [(-44, 52)]; to = east_post; width = 5; max_slope = 0.28; surface = cobble; }
}`;

const assertBuildingClearOfRivers = (
  prod: ReturnType<typeof compileTestWorld>,
  label: string,
  bx: number,
  bz: number,
  footprint: readonly [number, number],
): void => {
  const hf = prod.heightfield;
  const [hw, hd] = [footprint[0] * 0.5, footprint[1] * 0.5];
  const rad = Math.ceil(Math.hypot(hw, hd) + 5);
  for (let dz = -rad; dz <= rad; dz += 1) {
    for (let dx = -rad; dx <= rad; dx += 1) {
      const [wx, wz] = [Math.round(bx) + dx, Math.round(bz) + dz];
      const idx = worldGridIndex(hf, wx, wz);
      if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
      const d = Math.max(0, Math.abs(wx - bx) - hw, Math.abs(wz - bz) - hd);
      assert.ok(d >= 4.0, `${label} within ${d}m < 4m of river`);
    }
  }
};

const assertNoDammedRiversAndBankClearance = (prod: ReturnType<typeof compileTestWorld>): void => {
  const hf = prod.heightfield;
  for (let i = 0; i < hf.heights.length; i += 1) {
    if (hf.riverMask[i]! <= 0.25) continue;
    assert.ok(
      hf.waterLevel[i]! > hf.heights[i]! + 0.05,
      `river cell ${i} dammed (h=${hf.heights[i]} wl=${hf.waterLevel[i]})`,
    );
  }
  for (const s of prod.settlements) {
    for (const p of s.placements) {
      assertBuildingClearOfRivers(
        prod,
        `${s.name}.${p.alias}`,
        p.position[0],
        p.position[2],
        p.footprint,
      );
    }
  }
};

const assertSingleBridgeValid = (
  prod: ReturnType<typeof compileTestWorld>,
  b: ReturnType<typeof compileTestWorld>['bridges'][number],
): void => {
  const hf = prod.heightfield;
  const road = prod.roads.find((r) => r.name === b.roadName);
  assert.ok(road, `bridge ${b.name} road ${b.roadName} missing`);
  let [nearestIdx, bestD] = [0, Infinity];
  for (let i = 0; i < road.points.length; i += 1) {
    const d = Math.hypot(road.points[i]![0] - b.position[0], road.points[i]![2] - b.position[2]);
    if (d < bestD) [bestD, nearestIdx] = [d, i];
  }
  const prev = road.points[Math.max(0, nearestIdx - 1)]!;
  const next = road.points[Math.min(road.points.length - 1, nearestIdx + 1)]!;
  const rLen = Math.max(1e-4, Math.hypot(next[0] - prev[0], next[2] - prev[2]));
  const cross = Math.abs(
    (b.direction[0] * (next[2] - prev[2]) - b.direction[1] * (next[0] - prev[0])) / rLen,
  );
  assert.ok(cross <= 0.28, `bridge ${b.name} tangent cross ${cross} > 0.28`);
  for (const sign of [-1, 1] as const) {
    const ex = b.position[0] + sign * b.direction[0] * (b.span * 0.5);
    const ez = b.position[2] + sign * b.direction[1] * (b.span * 0.5);
    const ox = b.position[0] + sign * b.direction[0] * (b.span * 0.5 + 1.0);
    const oz = b.position[2] + sign * b.direction[1] * (b.span * 0.5 + 1.0);
    const step = Math.abs(bridgeDeckHeightAt(b, ex, ez) - navSurfaceY(prod, ox, oz));
    assert.ok(step <= 1.05, `bridge ${b.name} end step ${step}m > 1.05m`);
  }
  if (b.style === 'ford') return;
  for (let t = 0; t <= 1; t += 0.05) {
    const along = (t - 0.5) * b.span;
    const [wx, wz] = [
      b.position[0] + b.direction[0] * along,
      b.position[2] + b.direction[1] * along,
    ];
    const idx = worldGridIndex(hf, wx, wz);
    if (hf.riverMask[idx]! <= 0.25 || hf.waterLevel[idx]! <= hf.heights[idx]! + 0.05) continue;
    assert.ok(
      bridgeDeckHeightAt(b, wx, wz) >= hf.waterLevel[idx]! + 1.5 - 0.05,
      `bridge ${b.name} below waterLevel + 1.5m`,
    );
  }
};

const assertBridgeAlignmentAndClearance = (prod: ReturnType<typeof compileTestWorld>): void => {
  for (const b of prod.bridges) assertSingleBridgeValid(prod, b);
};

const testRiverPreservationAndRelocation = (): void => {
  const town = compileAndAudit(TOWN_SRC, 'town_river.ashfox');
  assertNoDammedRiversAndBankClearance(town);
  assertBridgeAlignmentAndClearance(town);
  const reloc = compileAndAudit(RIVER_RELOC_SRC, 'river_reloc.ashfox');
  assertNoDammedRiversAndBankClearance(reloc);
  assertBridgeAlignmentAndClearance(reloc);
  assert.ok(
    reloc.crossings.every((c) => c.bridged),
    'auto-synthesized bridge covers crossing',
  );
  const liftedSrc = RIVER_RELOC_SRC.replace('offset = (33, 0, -16)', 'offset = (33, 2, -16)');
  const lifted = compileTestWorld(parseWorldSource(liftedSrc, 'river_reloc_lifted.ashfox'));
  const baseInn = reloc.settlements[0]!.placements[0]!;
  const liftedInn = lifted.settlements[0]!.placements[0]!;
  assert.equal(liftedInn.position[1], baseInn.position[1] + 2, 'preserves vertical offset[1]');
};

const testBridgeArrayUvsAndGeometry = (): void => {
  const town = compileAndAudit(TOWN_SRC, 'bridge_uv.ashfox');
  const half = town.source.terrain.size * 0.5;
  const reg = buildVoxelRegionMesh(town, -half, -half, town.source.terrain.size, 1);
  assert.ok(reg.terrain.positions.length / 12 >= 24, 'emits unified voxel terrain + bridge quads');
  assert.equal(reg.terrain.uv1!.length, (reg.terrain.positions.length / 3) * 2);
  const layers = new Set<number>();
  for (let i = 1; i < reg.terrain.uv1!.length; i += 2) {
    layers.add(Math.round(reg.terrain.uv1![i]! * 255));
  }
  assert.ok(layers.size >= 2, 'uses distinct cobble/masonry/terrain Texture2DArray layers');
  assert.ok(
    reg.terrain.uvs.some((u) => u > 1.05),
    'uses 1m-metric UVs rather than clamped 0..1 sheet',
  );
  assertWindingMatchesNormals(reg.terrain, 'arch bridge array uvs');
};

const DIAG_SLOPE_SRC = `ashfox 1
world diag_slab_probe {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 31; hydrology { rivers = 0; lakes = false; } }
  region valley { landform = continent; at = (-32, -32); radius = 78; elevation = 12; climate = temperate; blend = 16; }
  region hill { landform = ridged_spire; at = (36, 36); radius = 44; elevation = 42; climate = temperate; blend = 18; }
  settlement low_town { at = (-36, -36); radius = 16; flatten { blend = 8; elevation = 12; } tier = village; plan = main_street; palette = timber_stone; }
  settlement high_outpost { at = (30, 30); radius = 14; flatten { blend = 8; elevation = 32; } }
  road diag_way { from = low_town; to = high_outpost; width = 5; max_slope = 0.5; surface = cobble; }
}`;

const testDiagonalCrossSectionAndSlopeStepping = (): void => {
  const prod = compileAndAudit(DIAG_SLOPE_SRC, 'diag_slab_probe.ashfox');
  const hf = prod.heightfield;
  const seed = prod.source.terrain.seed;
  const road = prod.roads.find((r) => r.name === 'diag_way')!;
  const forbidden = new Set(['alpine_rock', 'riverbed_pebble', 'dirt', 'dirt_path']);
  let [diagSamples, fullWidthCount, dualCurbCount] = [0, 0, 0];
  for (let i = 4; i < road.points.length - 4; i += 2) {
    const a = road.points[i - 1]!;
    const b = road.points[i + 1]!;
    const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
    const len = Math.hypot(dx, dz);
    if (len < 0.5 || Math.abs(dx) / len < 0.35 || Math.abs(dz) / len < 0.35) continue;
    diagSamples += 1;
    const [nx, nz] = [-dz / len, dx / len];
    const [cx, cz] = [road.points[i]![0], road.points[i]![2]];
    let coreCells = 0;
    let [leftCurb, rightCurb] = [false, false];
    for (let off = -4.2; off <= 4.2; off += 0.5) {
      const [wx, wz] = [cx + nx * off, cz + nz * off];
      const idx = worldGridIndex(hf, wx, wz);
      const surf = resolveColumnSurface(hf, idx, {
        wx,
        wz,
        y: Math.round(hf.heights[idx]!) - 1,
        seed,
      });
      if (Math.abs(off) <= 2.0 && hf.roadMask[idx]! >= 0.85) {
        assert.equal(
          forbidden.has(surf.tile),
          false,
          `diagonal carriageway speckled with ${surf.tile}`,
        );
        if (surf.tile === 'cobble_road') coreCells += 1;
      }
      if (off < -1.8 && surf.tile === 'bridge_arch') leftCurb = true;
      if (off > 1.8 && surf.tile === 'bridge_arch') rightCurb = true;
    }
    if (coreCells >= 5) fullWidthCount += 1;
    if (leftCurb && rightCurb) dualCurbCount += 1;
  }
  assert.ok(diagSamples >= 4, `expected diagonal road samples, got ${diagSamples}`);
  assert.equal(
    fullWidthCount,
    diagSamples,
    'diagonal carriageway must preserve full walkable width',
  );
  assert.ok(
    dualCurbCount >= Math.floor(diagSamples * 0.8),
    `diagonal road must exhibit continuous stone curbing on both edges (${dualCurbCount}/${diagSamples})`,
  );
  const blocks = prod.civilBlocks ?? [];
  const slabs = blocks.filter((b) => b.kind === 'road_slope' && b.shape === 'slab');
  const stairs = blocks.filter((b) => b.kind === 'staircase' && b.shape === 'stair');
  const curbs = blocks.filter((b) => b.kind === 'retaining_wall' && b.tile === 'stone_brick');
  assert.ok(slabs.length > 0, 'gentle road slopes emit 0.5m bottom road-material slabs');
  assert.ok(
    slabs.every((b) => b.half === 'bottom'),
    'road slope slabs use bottom half',
  );
  assert.ok(stairs.length > 0, 'steep road grades emit uphill-oriented stair blocks');
  assert.ok(curbs.length > 0, 'steep road stairs are flanked by stone_brick retaining curbs');
};

testRuralHamlet();
testMedievalTown();
testCastleCitadel();
testModernUrban();
testBridgeFlood();
testLodColliders();
testRiverPreservationAndRelocation();
testBridgeArrayUvsAndGeometry();
testDiagonalCrossSectionAndSlopeStepping();
console.log('worldcivil tests ok');
