import { testBridgeProfiles } from '../support/look';
import { PlacementResolver } from '../../src/compiler/world/placement';
import { stampGeometry } from '../../src/compiler/world/stampShape';
import { resolveTreeStamp, type TreeStampPlan } from '../../src/compiler/world/treeStamp';
import type { WorldTreeVariant } from '../../src/compiler/world/treeVariant';
import { contactBox } from '../../src/compiler/world/footprint';
import { scaleGeometry } from '../../src/compiler/world/placementShape';
import { testGrowth } from '../support/fixtures';
import { compileExplicitBridges } from '../../src/compiler/world/poi';
import type { WorldCompiledRoad } from '../../src/compiler/world/contract';

import assert from 'node:assert/strict';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';

import { resolveColumnSurface } from '../../src/export/targets/gltf/world/columnSurface';
import { parseWorldSource } from '../../src/project/world';
import { assertBridgeAlignmentAndClearance } from '../support/bridgeclearance';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { assertWindingMatchesNormals } from '../support/winding';
import { TOWN_SRC } from '../support/towns';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { compileAndAudit } from '../support/worldcivil';

const RURAL_SRC = `ashfox 1
world rural_hamlet {
${VILLAGE_TREE_IMPORTS}
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; seed = 21; hydrology { rivers = 1; lakes = false; } }
  region valley { landform = continent; at = (0, 0); radius = 62; elevation = 44; climate = temperate; blend = 18; }
  region north_ridge { landform = ridged_spire; at = (0, -48); radius = 28; elevation = 72; climate = temperate; blend = 14; }
  settlement oakford { at = (-24, 14); tier = hamlet; plan = main_street; palette = timber_stone; }
  settlement millside { at = (24, 18); tier = hamlet; plan = crossroads; palette = timber_stone; }
  road mill_lane { from = oakford; to = millside; width = 4; max_slope = 0.25; surface = dirt; }
}`;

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

const testRuralHamlet = (): void => {
  const prod = compileAndAudit(RURAL_SRC, 'rural_hamlet.ashfox');
  const s = prod.settlements.find((it) => it.name === 'oakford')!;
  assert.equal(s.theme?.tag, 'rural');
  assert.ok((s.gates?.length ?? 0) >= 1, 'rural hamlet exports Gate Portals');
  assert.ok(prod.roads[0]!.surface === 'dirt');
};

const testMedievalTown = (): void => {
  const prod = compileAndAudit(TOWN_SRC, 'medieval_town.ashfox');
  const s = prod.settlements.find((it) => it.name === 'aldwick')!;
  assert.equal(s.theme?.tag, 'medieval_town');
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
  assert.equal(b.profile.kit, 'arch');
};

const testCastleCitadel = (): void => {
  const prod = compileAndAudit(CITADEL_SRC, 'stone_citadel.ashfox');
  const s = prod.settlements.find((it) => it.name === 'high_keep')!;
  assert.equal(s.theme?.tag, 'castle_citadel');
  const fort = s.village?.fortification;
  assert.ok(fort && fort.towers.length >= 4 && fort.wallSegments.length >= 4);
  assert.ok(s.placements.length >= 2, 'citadel populates parcels with real Structure placements');
  const parcelElevs = (s.village?.parcels ?? []).map((p) => p.elevation);
  assert.ok(
    Math.max(...parcelElevs) >= Math.min(...parcelElevs) + 3,
    'citadel keep elevates above outer bailey',
  );
};

const testBridgeFlood = (): void => {
  const src = `ashfox 1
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

const RIVER_RELOC_SRC = `ashfox 1
world river_civil {
${VILLAGE_TREE_IMPORTS}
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
    buildings { use river_inn : tavern { offset = (33, 0, -16); facing = south; } }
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
  assert.throws(
    () => compileTestWorld(parseWorldSource(liftedSrc, 'river_reloc_lifted.ashfox')),
    /cell .*detached building pad/,
  );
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
${VILLAGE_TREE_IMPORTS}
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
  const curbs = blocks.filter(
    (b) => b.kind === 'retaining_wall' && b.tile === prod.heightfield.roadBindings.masonry,
  );
  assert.ok(slabs.length > 0, 'gentle road slopes emit 0.5m bottom road-material slabs');
  assert.ok(
    slabs.every((b) => b.half === 'bottom'),
    'road slope slabs use bottom half',
  );
  assert.ok(stairs.length > 0, 'steep road grades emit uphill-oriented stair blocks');
  assert.ok(curbs.length > 0, 'steep road stairs are flanked by stone_brick retaining curbs');
};

const deckFixture = () => {
  const source = parseWorldSource(RURAL_SRC);
  const road = (name: string, z: number): WorldCompiledRoad => ({
    name,
    kind: 'road',
    surface: 'stone',
    width: 4,
    maxSlopeLimit: 0.35,
    actualMaxSlope: 0,
    points: [
      [56, 0, z],
      [-56, 0, z],
    ],
  });
  const roads = [road('main', 0), road('side', 8)];
  const plan = (name: string, x: number, z = 0) =>
    ({
      name,
      onRoad: z ? 'side' : 'main',
      at: [x, z],
      direction: [-1, 0],
      span: 8,
      width: 4,
      profile: testBridgeProfiles.authored('test.ashfox', 'timber'),
      auto: false,
    }) as const;
  const a = plan('east', 32);
  const b = plan('middle', 12);
  const c = plan('west', -8);
  const side = plan('nearby', 12, 8);
  const isolated = plan('isolated', -32); // Exactly 16 units between endpoints.
  return { source, roads, a, b, c, side, isolated };
};

const testDeckChains = (): void => {
  const { source, roads, a, b, c, side, isolated } = deckFixture();
  const compile = (plans: readonly (typeof a)[]) => {
    const terrain = new Float32Array(129 * 129).fill(2);
    terrain[64 * 129 + 56] = 8;
    const writes: [number, number][] = [];
    const tracked = new Proxy(terrain, {
      set(target, key, value) {
        writes.push([Number(key), value]);
        return Reflect.set(target, key, value);
      },
    });
    const bridges = compileExplicitBridges(source, tracked, roads, 129, plans);
    for (const bridge of bridges) {
      const y = bridge.name === isolated.name || bridge.name === side.name ? 2 : 8;
      assert.equal(bridge.deckY, y);
      assert.equal(bridge.position[1], y);
      assert.deepEqual(bridge.deckEnds, [y, y]);
      for (const [x, z] of bridge.spanEndpoints!) {
        const index = (z + 64) * 129 + x + 64;
        assert.deepEqual(
          writes.filter(([cell]) => cell === index),
          [[index, y]],
        );
      }
    }
    return { bridges, writes };
  };
  const expected = compile([a, b, c, side, isolated]);
  assert.equal(expected.bridges.length, 5);
  for (const [first, second, third] of [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ] as const) {
    assert.deepEqual(compile([first, side, second, isolated, third]), expected);
  }
};

testDeckChains();
testRuralHamlet();
testMedievalTown();
testCastleCitadel();
testBridgeFlood();
testRiverPreservationAndRelocation();
testBridgeArrayUvsAndGeometry();
testDiagonalCrossSectionAndSlopeStepping();
console.log('worldcivil tests ok');

{
  const terrain = {
    size: 16,
    chunkSize: 8,
    gridSize: 17,
    cellSize: 1,
    seaLevel: 0,
    heights: new Float32Array(17 ** 2).fill(5),
    waterLevel: new Float32Array(17 ** 2).fill(-10),
  };

  {
    const resolver = new PlacementResolver(terrain);
    resolver.addCivil([
      {
        x: 1,
        y: 5,
        z: 0,
        shape: 'full',
        tile: 'stone_brick',
        facing: 0,
        kind: 'retaining_wall',
        ownerId: 'quay',
      },
    ]);
    const wide = { footprint: [2, 1], pivot: [0, 0, 0], height: 1 } as const;
    const pose = resolver.ground([1, 0], 0, wide);
    assert.match(
      resolver.reserveGround('crossing', pose, wide)!,
      /occupied by retaining_wall\/quay/,
    );
    const narrow = { ...wide, footprint: [1, 1] } as const;
    assert.equal(resolver.reserveGround('free', resolver.ground([0, 0], 0, narrow), narrow), null);
  }

  {
    const geometry = scaleGeometry({ footprint: [1, 2], pivot: [1, 0.25, -0.5], height: 1 }, 2);
    const pose = new PlacementResolver(terrain).ground([-2, 0], 90, geometry);
    assert.deepEqual(pose.position, [-1, 4.5, 2]);
    assert.deepEqual(contactBox(pose, geometry), {
      position: [-2, 5, 0],
      footprint: [2, 4],
      facingDeg: 90,
    });
  }

  {
    const makeVariant = (design: string): WorldTreeVariant => ({
      design,
      palette: ['oak_leaves'],
      grain: [-1],
      cells: [],
      bounds: [0, 4, -1, 2, 6, 1],
      heightM: 7,
      maxRadius: 2,
      canopyClearanceM: 4,
      rootFootprint: [0, 0],
      trunk: [],
      hierarchy: {
        seed: 21,
        limbs: [],
        lobes: [
          {
            center: [1, 5, 0],
            extent: [1, 1, 1],
            orientation: [0, 0, 0, 1],
            species: 'oak_leaves',
            treeId: 1,
            lobeIndex: 0,
            baseY: 0,
            density: 1,
            droopM: 0,
          },
        ],
        bounds: [0, 4, -1, 2, 6, 1],
        heightM: 7,
        maxRadius: 2,
        crownSpreadM: 2,
        canopyClearanceM: 4,
        breastRadiusM: 0.2,
        groundSpreadRadiusM: 0.3,
        rootAnchors: [[0, 0]],
      },
    });
    const designs = ['plane_boulevard', 'linden_plaza', 'ginkgo_gold', 'urban_oak_pruned'];
    const makeCatalog = () => ({
      growth: testGrowth,
      source: { terrain: { seed: 21 } } as Parameters<typeof resolveTreeStamp>[0]['source'],
      trees: { urban_street_tree: designs.map(makeVariant) },
    });
    const resolvePlan = (
      catalog: ReturnType<typeof makeCatalog>,
      bx: number,
      bz: number,
    ): TreeStampPlan => {
      const resolved = resolveTreeStamp(catalog, 'urban_street_tree', bx, bz);
      assert.equal(resolved.kind, 'ok');
      return resolved.plan;
    };
    const expectedFrom = (plan: TreeStampPlan) => {
      const mx = plan.mirrorX ? -1 : 1;
      const sx = mx * plan.scale;
      const expectedHeight = 7 * plan.scale + plan.yEmbed;
      const expectedY0 = Math.max(0, 5 * plan.scale + plan.yEmbed - 0.65 * plan.scale);
      return {
        height: expectedHeight,
        center: [sx * Math.cos(plan.yawRad), expectedY0, -sx * Math.sin(plan.yawRad)] as const,
      };
    };

    const soloCatalog = makeCatalog();
    const soloBPlan = resolvePlan(soloCatalog, -115, 8);
    const soloB = stampGeometry(soloBPlan);

    const abCatalog = makeCatalog();
    const planA = resolvePlan(abCatalog, -119, 51);
    const planB = resolvePlan(abCatalog, -115, 8);
    assert.equal(planA.variant.design, 'plane_boulevard');
    assert.equal(planB.variant.design, 'plane_boulevard');
    assert.equal(Math.round(planA.yawRad * 1000), Math.round(planB.yawRad * 1000));
    assert.equal(Math.round(planA.scale * 1000), Math.round(planB.scale * 1000));

    stampGeometry(planA);
    const bAfterA = stampGeometry(planB);
    const expectedB = expectedFrom(planB);
    assert.equal(bAfterA.height, soloB.height);
    assert.equal(bAfterA.height, expectedB.height);
    assert.deepEqual(bAfterA.parts?.[0]?.center, soloB.parts?.[0]?.center);
    assert.deepEqual(bAfterA.parts?.[0]?.center, expectedB.center);

    const baCatalog = makeCatalog();
    const revB = resolvePlan(baCatalog, -115, 8);
    const revA = resolvePlan(baCatalog, -119, 51);
    stampGeometry(revB);
    const aAfterB = stampGeometry(revA);
    const expectedA = expectedFrom(revA);
    assert.equal(aAfterB.height, expectedA.height);
    assert.deepEqual(aAfterB.parts?.[0]?.center, expectedA.center);
    assert.notEqual(aAfterB.height, bAfterA.height);

    const discreteVariant: WorldTreeVariant = {
      ...makeVariant('boulder'),
      cells: [0, 0, 0, 0],
      hierarchy: undefined,
    };
    const discretePlan = {
      variant: discreteVariant,
      rotSteps: 1 as const,
      mirrorX: false,
      yEmbed: 0 as const,
    };
    assert.equal(stampGeometry(discretePlan), stampGeometry({ ...discretePlan }));
  }
}
