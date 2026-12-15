import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { compileLandmarks } from '../../src/compiler/world/landmark';
import { compileWorldZones } from '../../src/compiler/world/encounters';
import type { WorldCompiledSettlement } from '../../src/compiler/world/contract';
import crypto from 'node:crypto';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { findWorldPath } from '../support/navpath';
import { compileNavGraph, encodeChunkNavBin } from '../../src/compiler/world/navGraph';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { PLAYABLE_WORLD } from '../support/sealworlds';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const OCCLUDED_WORLD = `ashfox 1
world ridge_block {
  import "./hut.ashfox" as hut;
  terrain {
    size = 128u;
    chunk_size = 64u;
    sea_level = 0;
    ocean_floor = -16;
    seed = 9;
    erosion { hydraulic = 0.2; thermal = 0.2; }
    hydrology { rivers = 1; lakes = false; }
  }
  region wall_ridge {
    landform = ridged_spire;
    at = (0, 0);
    radius = 48;
    elevation = 96;
    climate = temperate;
    blend = 12;
  }
  settlement west_camp {
    at = (-44, 0);
    radius = 12;
    safe_zone = 16;
    flatten { blend = 8; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      use west_hut : hut { offset = (0, 0, 0); facing = east; }
    }
  }
  landmark hidden_obelisk {
    kind = monolith;
    at = (44, 0);
    elevation = 4;
    visibility_from = [(-44, 0)];
  }
  zone breach_zone {
    bounds = ((-50, -8), (-36, 8));
    danger = 2;
    encounter {
      cooldown = 20;
      max_active = 2;
      entry goblin { weight = 1; count = 1; time = any; }
    }
  }
}`;

{
  const source = parseWorldSource(
    OCCLUDED_WORLD.replace('[(-44, 0)]', '[(-44, 0), (-44, 0, 0), (-44, -2.125, 0), (-44, 14, 0)]'),
    'observers.ashfox',
  );
  const [landmark] = compileLandmarks(source, new Float32Array(33 ** 2).fill(10), 33, 128);
  assert.deepEqual(
    landmark!.sightlines.map((s) => [s.from[1], s.visible]),
    [
      [11.7, true],
      [0, false],
      [-2.125, false],
      [14, true],
    ],
  );
}

function checkLandmarkRepair(product: ReturnType<typeof compileTestWorld>) {
  const original = product.source.landmarks[0]!;
  const heights = new Float32Array(129 ** 2);
  const at = (step: number) => 64 * 129 + 14 + step;
  const compile = (elevation: number) =>
    compileLandmarks(
      {
        ...product.source,
        landmarks: [
          {
            ...original,
            at: [50, 0, 0],
            hasExplicitY: true,
            elevation,
            visibilityFrom: [{ pos: [-50, 10, 0], hasY: true }],
          },
        ],
      },
      heights,
      129,
      128,
    );
  const gate = () =>
    evaluateWorldAudit({ ...product, landmarks: compile(10) }).hardGates.find(
      (g) => g.id === 'landmark_sightline',
    )!;
  // A later, taller ridge can require a smaller peak change than a nearby rise.
  heights[at(50)] = 19.85;
  for (const [step, height, expected] of [
    [50, 19.85, 21],
    [1, 10.85, 101],
    [2, 13.85, 201],
    [1, 14.86, 502],
  ] as const) {
    heights[at(step)] = height;
    const fix = gate().suggestedFix;
    assert.ok(fix);
    assert.equal(fix.delta, expected);
    assert.equal(compile(10 + fix.delta)[0]!.sightlines[0]!.visible, true);
  }
  heights[at(1)] = 16;
  const impossible = gate();
  assert.equal(impossible.suggestedFix, undefined);
  assert.match(impossible.message, /512 m limit cannot clear hidden_obelisk/);
}

const BARREN_WORLD = `ashfox 1
world bare_isle {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; }
  region primary { landform = island; at = (0, 0); radius = 54; elevation = 64; climate = temperate; }
}`;

const runTests = (): void => {
  const unit = parseWorldSource(PLAYABLE_WORLD, 'eldermere.ashfox');
  assert.equal(unit.landmarks.length, 1);
  assert.equal(unit.landmarks[0]!.kind, 'lighthouse');
  assert.equal(unit.zones.length, 1);
  assert.equal(unit.zones[0]!.encounter?.entries.length, 2);

  const prod = compileTestWorld(unit);
  const bundleA = buildWorldGltfBundle(prod);
  const bundleB = buildWorldGltfBundle(prod);
  assert.equal(bundleA.chunks.length, 16);
  for (let i = 0; i < bundleA.chunks.length; i += 1) {
    assert.ok(bundleA.chunks[i]!.navBinPath.endsWith('.nav.bin'));
    assert.ok(bundleA.chunks[i]!.navBinBytes.byteLength > 0);
    assert.equal(sha256(bundleA.chunks[i]!.navBinBytes), sha256(bundleB.chunks[i]!.navBinBytes));
  }
  assert.equal(sha256(bundleA.manifestJson), sha256(bundleB.manifestJson));

  assert.equal(prod.landmarks[0]!.sightlines.length, 2);
  assert.ok(prod.landmarks[0]!.sightlines.every((s) => s.visible));
  assert.equal(prod.worldState.timeStages.length, 4);
  assert.equal(prod.worldState.weatherPresets.length, 2);
  assert.ok(prod.worldState.nightLights.length >= 4);

  const pathRes = findWorldPath(prod.navGraph, [-48, 36], [46, -34]);
  assert.equal(pathRes.found, true);
  assert.ok(pathRes.nodeIds.length >= 2);
  assert.ok(prod.navGraph.edges.some((e) => e.kind === 'cave'));

  const zone = prod.zones[0]!;
  assert.ok(zone.spawnPoints.length > 0);
  for (const sp of zone.spawnPoints) {
    const colY = sampleVoxelColumnElevation(
      prod.heightfield.heights,
      prod.heightfield.gridSize,
      prod.heightfield.size,
      prod.heightfield.chunkSize,
      sp[0],
      sp[2],
    );
    assert.equal(sp[1], colY, 'zone spawnPoint Y must match exported voxel column elevation');
  }
  for (const route of zone.patrolRoutes) {
    for (const wp of route) {
      const colY = sampleVoxelColumnElevation(
        prod.heightfield.heights,
        prod.heightfield.gridSize,
        prod.heightfield.size,
        prod.heightfield.chunkSize,
        wp[0],
        wp[2],
      );
      assert.equal(wp[1], colY, 'patrol waypoint Y must match exported voxel column elevation');
    }
  }
  assert.deepEqual(
    zone.encounter?.entries.map((e) => [
      e.model,
      e.time,
      e.weight,
      e.countMin,
      e.countMax,
      e.crowd,
    ]),
    [
      ['timber_wolf', 'night', 3, 2, 4, 3],
      ['stone_boar', 'day', 2, 2, 2, undefined],
    ],
  );
  assert.equal(zone.encounter?.maxActive, 4);

  const audit = evaluateWorldAudit(prod, bundleA);
  assert.equal(audit.passed, true, JSON.stringify(audit.hardGates));

  const badProd = compileTestWorld(parseWorldSource(OCCLUDED_WORLD, 'bad.ashfox'));
  assert.equal(badProd.landmarks[0]!.sightlines[0]!.visible, false);
  const badAudit = evaluateWorldAudit(badProd);
  assert.equal(badAudit.passed, false);
  const losGate = badAudit.hardGates.find((g) => g.id === 'landmark_sightline');
  assert.equal(losGate?.passed, false);
  assert.equal(losGate?.suggestedFix?.target, 'hidden_obelisk');
  assert.equal(losGate?.suggestedFix?.field, 'elevation');
  assert.ok((losGate?.suggestedFix?.delta ?? 0) > 1);
  checkLandmarkRepair(badProd);
  const zoneGate = badAudit.hardGates.find((g) => g.id === 'zone_safety');
  assert.equal(zoneGate?.passed, false);

  const barren = compileTestWorld(parseWorldSource(BARREN_WORLD, 'bare.ashfox'));
  assert.equal(barren.worldState.nightLights.length, 0);
  assert.equal(barren.landmarks.length, 0);
  assert.equal(barren.zones.length, 0);

  // Narrow bridge deck over water must not mark flanking open-water cells walkable
  const bridgeWaterWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world bridge_nav {
  terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region cove { landform = continent; at = (-28, 0); radius = 16; elevation = 24; climate = temperate; }
  road span_road { from = (-24, 0); to = (24, 0); width = 4; max_slope = 0.5; surface = stone; }
  bridge narrow { on = span_road; at = (0, 0); span = 20; width = 2; style = timber; }
}`,
      'bridge_nav.ashfox',
    ),
  );
  const bNav = encodeChunkNavBin(bridgeWaterWorld, -32, -32);
  const sampleWalkable = (wx: number, wz: number): boolean => {
    const gx = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wx + 32) / 64) * bNav.navRes)));
    const gz = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wz + 32) / 64) * bNav.navRes)));
    const bit = gz * bNav.navRes + gx;
    return ((bNav.bytes[bit >> 3]! >> (bit & 7)) & 1) === 1;
  };
  assert.equal(sampleWalkable(0, 0), true, 'center of narrow bridge deck must be walkable');
  assert.equal(sampleWalkable(0, 8.5), false, 'open water beside bridge must not be walkable');

  // Proximity edges must not pass directly through building footprints
  const blockedLinkWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world blocked_nav {
  import "./tavern.ashfox" as tavern;
  terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; }
  settlement center {
    at = (0, 0); radius = 12; safe_zone = 16; flatten { blend = 6; }
    plan = main_street; center = none; dressing = low; infill = false;
    buildings {
      use center_hall : tavern { offset = (0, 0, 0); facing = south; }
    }
  }
  landmark west_post { kind = monolith; at = (-10, 0); elevation = 12; }
  landmark east_post { kind = monolith; at = (10, 0); elevation = 12; }
}`,
      'blocked_nav.ashfox',
    ),
  );
  const hasDirectEdge = blockedLinkWorld.navGraph.edges.some(
    (e) =>
      (e.from === 'landmark:west_post' && e.to === 'landmark:east_post') ||
      (e.from === 'landmark:east_post' && e.to === 'landmark:west_post'),
  );
  assert.equal(hasDirectEdge, false, 'proximity link must not cross through center_hall footprint');

  // Bent cave must preserve intermediate corner waypoint and clipped caves must not crash
  const bentCaveWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world cave_nav {
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; }
  cave bent_tunnel {
    entrance = (0, 0);
    path = [(0, 40), (40, 40)];
    radius = 3.5;
    profile = karst_cavern;
  }
}`,
      'cave_nav.ashfox',
    ),
  );
  const cavePath = findWorldPath(bentCaveWorld.navGraph, [0, 0], [40, 40]);
  assert.equal(cavePath.found, true);
  assert.ok(cavePath.waypoints.length >= 3, 'bent cave path must route through bend corner');
  assert.ok(
    cavePath.waypoints.some((w) => Math.abs(w[0]) < 1 && Math.abs(w[2] - 40) < 1),
    'bent cave waypoints must include corner near (0, 40)',
  );
  // An off-map cave is a bounds diagnostic, not a cave silently clipped from the graph.
  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1
world cave_far {
  terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  cave clipped_far { entrance = (1000, 1000); path = [(1010, 1000)]; radius = 3; profile = timbered_mine; }
}`,
        'cave_far.ashfox',
      ),
    /world\.bounds|terrain square/,
  );

  // Bent road must preserve intermediate bend waypoints instead of cutting diagonally
  const bentRoadGraph = compileNavGraph(
    bentCaveWorld.heightfield,
    [],
    [
      {
        name: 'dogleg',
        kind: 'road',
        surface: 'cobble',
        width: 4,
        actualMaxSlope: 0,
        maxSlopeLimit: 0.25,
        points: [
          [0, 24, 0],
          [0, 24, 10],
          [10, 24, 10],
          [20, 24, 10],
          [30, 24, 10],
          [40, 24, 10],
          [50, 24, 10],
          [60, 24, 10],
          [70, 24, 10],
          [80, 24, 10],
          [90, 24, 10],
          [100, 24, 10],
        ],
      },
    ],
    [],
    [],
    [],
    [],
  );
  const bendNode = bentRoadGraph.nodes.find((n) => n.id === 'road:dogleg:1');
  assert.ok(bendNode, 'bent road corner (0, 10) must be retained in navGraph');
  assert.equal(
    bentRoadGraph.edges.some(
      (e) => e.kind === 'road' && e.from === 'road:dogleg:0' && e.to !== 'road:dogleg:1',
    ),
    false,
    'road nav edge must not bypass sharp bend at index 1',
  );
};

runTests();
console.log('world gameplay tests ok');

const world = parseWorldSource(
  `ashfox 1
world encounters {
 terrain {size = 128u; chunk_size = 64u;}
 zone camp {bounds = ((-10, -10), (10, 10)); danger = 1;}
}`,
  'assets/worlds/encounters.ashfox',
);
const n = 129;
const sampleEncounter = (
  settlements: readonly WorldCompiledSettlement[],
  danger: number,
  count: number,
) => {
  const zone = {
    ...world.zones[0]!,
    danger,
    patrolRoutes: [
      [
        [0, 4.5],
        [0, 4.51],
        [4, 0],
        ...Array.from({ length: count }, () => [8, 8] as const),
      ] as const,
    ],
  };
  return compileWorldZones(
    { ...world, zones: [zone] },
    new Float32Array(n * n).fill(20),
    new Float32Array(n * n * 3).fill(1),
    new Float32Array(n * n).fill(-1e6),
    settlements,
    n,
  )[0]!;
};
const settlement = (name: string, x: number, safeZone: number): WorldCompiledSettlement => ({
  name,
  at: [x, 0],
  radius: 2,
  padElevation: 20,
  safeZone,
  placements: [
    {
      settlement: name,
      structure: 'hut',
      alias: 'hut',
      position: [x, 20, 0],
      facingDeg: 90,
      footprint: [8, 2],
      padElevation: 20,
      maxClearanceDelta: 0,
    },
  ],
});
const testEncounterBounds = (): void => {
  const first = settlement('first', 42, 32);
  const second = settlement('second', 12, 2);
  assert.equal(sampleEncounter([first, second], 1, 0).safeZoneConflict, 'first');
  assert.equal(sampleEncounter([second, first], 1, 0).safeZoneConflict, 'second');
  const hut = settlement('village', 0, 5);
  const peaceful = sampleEncounter([hut], 0, 0);
  assert.equal(peaceful.safeZoneConflict, undefined);
  assert.equal(peaceful.unwalkablePatrolPoints, 1);
  assert.equal(peaceful.spawnPoints.length, 22);
  assert.equal(sampleEncounter([hut], 1, 0).unwalkablePatrolPoints, 3);
  for (const count of [64, 128]) {
    const remote = Array.from({ length: count }, (_, i) => settlement(String(i), 100 + 40 * i, 4));
    const baseline = sampleEncounter([], 1, count);
    const spy = mock.method(Math, 'hypot');
    try {
      assert.deepEqual(sampleEncounter(remote, 1, count), baseline);
      assert.ok(spy.mock.callCount() <= count);
    } finally {
      spy.mock.restore();
    }
  }
};
testEncounterBounds();
