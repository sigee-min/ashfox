import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mock } from 'node:test';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type { WorldCompiledSettlement } from '../../src/compiler/world/contract';
import { compileWorldZones } from '../../src/compiler/world/navGraph';
import { compileLandmarks } from '../../src/compiler/world/navGraph';
import { compileNavGraph, encodeChunkNavBin } from '../../src/compiler/world/navGraph';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/terrain';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';
import { parseWorldSource } from '../../src/project/world';
import { findWorldPath } from '../support/navpath';
import { PLAYABLE_WORLD } from '../support/sealworlds';
import { compileTestWorld } from '../support/world';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const OCCLUDED_WORLD = `ashfox 1
world ridge_block {
  import "./hut.ashfox" as hut;
  terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -16; seed = 9; erosion { hydraulic = 0.2; thermal = 0.2; } hydrology { rivers = 1; lakes = false; } }
  region wall_ridge { landform = ridged_spire; at = (0, 0); radius = 48; elevation = 96; climate = temperate; blend = 12; }
  settlement west_camp { at = (-44, 0); radius = 12; safe_zone = 16; flatten { blend = 8; } plan = main_street; center = none; dressing = low; infill = false; buildings { use west_hut : hut { offset = (0, 0, 0); facing = east; } } }
  landmark hidden_obelisk { kind = monolith; at = (44, 0); elevation = 4; visibility_from = [(-44, 0)]; }
  zone breach_zone { bounds = ((-50, -8), (-36, 8)); danger = 2; encounter { cooldown = 20; max_active = 2; entry goblin { weight = 1; count = 1; time = any; } } }
}`;

// 1. Landmark observer heights & repair delta suggestions
{
  const src = parseWorldSource(
    OCCLUDED_WORLD.replace('[(-44, 0)]', '[(-44, 0), (-44, 0, 0), (-44, -2.125, 0), (-44, 14, 0)]'),
    'observers.ashfox',
  );
  const [lm] = compileLandmarks(src, new Float32Array(33 ** 2).fill(10), 33, 128);
  assert.deepEqual(
    lm!.sightlines.map((s) => [s.from[1], s.visible]),
    [
      [11.7, true],
      [0, false],
      [-2.125, false],
      [14, true],
    ],
  );
}

// 2. Playable world determinism, navGraph, spawn/patrol grounding, audit & occluded repair
{
  const unit = parseWorldSource(PLAYABLE_WORLD, 'eldermere.ashfox');
  assert.deepEqual(
    [
      unit.landmarks.length,
      unit.landmarks[0]!.kind,
      unit.zones.length,
      unit.zones[0]!.encounter?.entries.length,
    ],
    [1, 'lighthouse', 1, 2],
  );
  const prod = compileTestWorld(unit);
  const bundleA = buildWorldGltfBundle(prod),
    bundleB = buildWorldGltfBundle(prod);
  assert.equal(bundleA.chunks.length, 16);
  for (let i = 0; i < bundleA.chunks.length; i += 1) {
    assert.ok(
      bundleA.chunks[i]!.navBinPath.endsWith('.nav.bin') &&
        bundleA.chunks[i]!.navBinBytes.byteLength > 0,
    );
    assert.equal(sha256(bundleA.chunks[i]!.navBinBytes), sha256(bundleB.chunks[i]!.navBinBytes));
  }
  assert.equal(sha256(bundleA.manifestJson), sha256(bundleB.manifestJson));
  assert.ok(
    prod.landmarks[0]!.sightlines.length === 2 &&
      prod.landmarks[0]!.sightlines.every((s) => s.visible),
  );
  assert.ok(
    prod.worldState.timeStages.length === 4 &&
      prod.worldState.weatherPresets.length === 2 &&
      prod.worldState.nightLights.length >= 4,
  );

  const pathRes = findWorldPath(prod.navGraph, [-48, 36], [46, -34]);
  assert.ok(
    pathRes.found &&
      pathRes.nodeIds.length >= 2 &&
      prod.navGraph.edges.some((e) => e.kind === 'cave'),
  );

  const zone = prod.zones[0]!,
    hf = prod.heightfield;
  assert.ok(zone.spawnPoints.length > 0);
  for (const pt of [...zone.spawnPoints, ...zone.patrolRoutes.flat()]) {
    assert.equal(
      pt[1],
      sampleVoxelColumnElevation(hf.heights, hf.gridSize, hf.size, hf.chunkSize, pt[0], pt[2]),
    );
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
  assert.equal(evaluateWorldAudit(prod, bundleA).passed, true);

  const badProd = compileTestWorld(parseWorldSource(OCCLUDED_WORLD, 'bad.ashfox'));
  assert.equal(badProd.landmarks[0]!.sightlines[0]!.visible, false);
  const badAudit = evaluateWorldAudit(badProd);
  const losGate = badAudit.hardGates.find((g) => g.id === 'landmark_sightline');
  assert.ok(
    !badAudit.passed &&
      !losGate?.passed &&
      losGate?.suggestedFix?.target === 'hidden_obelisk' &&
      losGate.suggestedFix.field === 'elevation' &&
      losGate.suggestedFix.delta > 1,
  );
  assert.equal(badAudit.hardGates.find((g) => g.id === 'zone_safety')?.passed, false);

  const heights = new Float32Array(129 ** 2),
    origLm = badProd.source.landmarks[0]!;
  const compileLm = (elev: number) =>
    compileLandmarks(
      {
        ...badProd.source,
        landmarks: [
          {
            ...origLm,
            at: [50, 0, 0],
            hasExplicitY: true,
            elevation: elev,
            visibilityFrom: [{ pos: [-50, 10, 0], hasY: true }],
          },
        ],
      },
      heights,
      129,
      128,
    );
  const gate = () =>
    evaluateWorldAudit({ ...badProd, landmarks: compileLm(10) }).hardGates.find(
      (g) => g.id === 'landmark_sightline',
    )!;
  for (const [step, h, expected] of [
    [50, 19.85, 21],
    [1, 10.85, 101],
    [2, 13.85, 201],
    [1, 14.86, 502],
  ] as const) {
    heights[64 * 129 + 14 + step] = h;
    const fix = gate().suggestedFix;
    assert.ok(
      fix && fix.delta === expected && compileLm(10 + fix.delta)[0]!.sightlines[0]!.visible,
    );
  }
  heights[64 * 129 + 15] = 16;
  const imp = gate();
  assert.ok(
    imp.suggestedFix === undefined && /512 m limit cannot clear hidden_obelisk/.test(imp.message),
  );

  const barren = compileTestWorld(
    parseWorldSource(
      'ashfox 1\nworld bare_isle { terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; } region primary { landform = island; at = (0, 0); radius = 54; elevation = 64; climate = temperate; } }',
      'bare.ashfox',
    ),
  );
  assert.deepEqual(
    [barren.worldState.nightLights.length, barren.landmarks.length, barren.zones.length],
    [0, 0, 0],
  );
}

// 3. Bridge navbin, building proximity obstacle, bent cave & bent road navGraph
{
  const bWorld = compileTestWorld(
    parseWorldSource(
      'ashfox 1\nworld bridge_nav { terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 3; hydrology { rivers = 0; lakes = false; } } region cove { landform = continent; at = (-28, 0); radius = 16; elevation = 24; climate = temperate; } road span_road { from = (-24, 0); to = (24, 0); width = 4; max_slope = 0.5; surface = stone; } bridge narrow { on = span_road; at = (0, 0); span = 20; width = 2; style = timber; } }',
      'bridge_nav.ashfox',
    ),
  );
  const bNav = encodeChunkNavBin(bWorld, -32, -32);
  const walkable = (wx: number, wz: number) => {
    const gx = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wx + 32) / 64) * bNav.navRes)));
    const gz = Math.max(0, Math.min(bNav.navRes - 1, Math.floor(((wz + 32) / 64) * bNav.navRes)));
    const bit = gz * bNav.navRes + gx;
    return ((bNav.bytes[bit >> 3]! >> (bit & 7)) & 1) === 1;
  };
  assert.deepEqual([walkable(0, 0), walkable(0, 8.5)], [true, false]);

  const blocked = compileTestWorld(
    parseWorldSource(
      'ashfox 1\nworld blocked_nav { import "./tavern.ashfox" as tavern; terrain { size = 64u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 4; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; } settlement center { at = (0, 0); radius = 12; safe_zone = 16; flatten { blend = 6; } plan = main_street; center = none; dressing = low; infill = false; buildings { use center_hall : tavern { offset = (0, 0, 0); facing = south; } } } landmark west_post { kind = monolith; at = (-10, 0); elevation = 12; } landmark east_post { kind = monolith; at = (10, 0); elevation = 12; } }',
      'blocked_nav.ashfox',
    ),
  );
  assert.equal(
    blocked.navGraph.edges.some(
      (e) =>
        (e.from === 'landmark:west_post' && e.to === 'landmark:east_post') ||
        (e.from === 'landmark:east_post' && e.to === 'landmark:west_post'),
    ),
    false,
  );

  const caveW = compileTestWorld(
    parseWorldSource(
      'ashfox 1\nworld cave_nav { terrain { size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -12; seed = 7; hydrology { rivers = 0; lakes = false; } } region plateau { landform = continent; at = (0, 0); radius = 80; elevation = 24; climate = temperate; blend = 0; } cave bent_tunnel { entrance = (0, 0); path = [(0, 40), (40, 40)]; radius = 3.5; profile = karst_cavern; } }',
      'cave_nav.ashfox',
    ),
  );
  const cavePath = findWorldPath(caveW.navGraph, [0, 0], [40, 40]);
  assert.ok(
    cavePath.found &&
      cavePath.waypoints.length >= 3 &&
      cavePath.waypoints.some((w) => Math.abs(w[0]) < 1 && Math.abs(w[2] - 40) < 1),
  );
  assert.throws(
    () =>
      parseWorldSource(
        'ashfox 1\nworld cave_far { terrain { size = 128u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } } cave clipped_far { entrance = (1000, 1000); path = [(1010, 1000)]; radius = 3; profile = timbered_mine; } }',
        'cave_far.ashfox',
      ),
    /world\.bounds|terrain square/,
  );

  const roadGraph = compileNavGraph(
    caveW.heightfield,
    [],
    [
      {
        name: 'dogleg',
        kind: 'road',
        surface: 'cobble',
        width: 4,
        actualMaxSlope: 0,
        maxSlopeLimit: 0.25,
        points: [[0, 24, 0], ...Array.from({ length: 11 }, (_, i) => [i * 10, 24, 10] as const)],
      },
    ],
    [],
    [],
    [],
    [],
  );
  assert.ok(
    roadGraph.nodes.some((n) => n.id === 'road:dogleg:1') &&
      !roadGraph.edges.some(
        (e) => e.kind === 'road' && e.from === 'road:dogleg:0' && e.to !== 'road:dogleg:1',
      ),
  );
}
console.log('world gameplay tests ok');

// 4. Encounter zone safe-zone conflict & O(n) scaling
{
  const world = parseWorldSource(
    'ashfox 1\nworld encounters { terrain {size = 128u; chunk_size = 64u;} zone camp {bounds = ((-10, -10), (10, 10)); danger = 1;} }',
    'assets/worlds/encounters.ashfox',
  );
  const n = 129;
  const sampleEnc = (
    settlements: readonly WorldCompiledSettlement[],
    danger: number,
    count: number,
  ) =>
    compileWorldZones(
      {
        ...world,
        zones: [
          {
            ...world.zones[0]!,
            danger,
            patrolRoutes: [
              [
                [0, 4.5],
                [0, 4.51],
                [4, 0],
                ...Array.from({ length: count }, () => [8, 8] as const),
              ],
            ],
          },
        ],
      },
      new Float32Array(n * n).fill(20),
      new Float32Array(n * n * 3).fill(1),
      new Float32Array(n * n).fill(-1e6),
      settlements,
      n,
    )[0]!;
  const mkS = (name: string, x: number, safeZone: number): WorldCompiledSettlement => ({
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
  const first = mkS('first', 42, 32),
    second = mkS('second', 12, 2),
    hut = mkS('village', 0, 5);
  assert.deepEqual(
    [
      sampleEnc([first, second], 1, 0).safeZoneConflict,
      sampleEnc([second, first], 1, 0).safeZoneConflict,
    ],
    ['first', 'second'],
  );
  const peaceful = sampleEnc([hut], 0, 0);
  assert.deepEqual(
    [
      peaceful.safeZoneConflict,
      peaceful.unwalkablePatrolPoints,
      peaceful.spawnPoints.length,
      sampleEnc([hut], 1, 0).unwalkablePatrolPoints,
    ],
    [undefined, 1, 22, 3],
  );
  for (const count of [64, 128]) {
    const remote = Array.from({ length: count }, (_, i) => mkS(String(i), 100 + 40 * i, 4));
    const baseline = sampleEnc([], 1, count);
    const spy = mock.method(Math, 'hypot');
    try {
      assert.deepEqual(sampleEnc(remote, 1, count), baseline);
      assert.ok(spy.mock.callCount() <= count);
    } finally {
      spy.mock.restore();
    }
  }
}
