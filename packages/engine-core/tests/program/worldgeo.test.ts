import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/terrain';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_LANDFORMS } from '../../src/project/world/contract';
import { testClimates } from '../support/look';
import { compileTestWorld } from '../support/world';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');
const compileW = (id: string, body: string, file = `${id}.ashfox`) =>
  compileTestWorld(parseWorldSource(`ashfox 1\nworld ${id} { ${body} }`, file));

const TERRAIN_CONTRACT_SOURCE = `ashfox 1
world terrain_contract {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;
  import "./keep.ashfox" as keep; import "./smithy.ashfox" as smithy; import "./tower.ashfox" as tower;
  terrain { size = 256u; chunk_size = 64u; streaming = true; sea_level = 0; ocean_floor = -20; seed = 42; erosion { hydraulic = 0.65; thermal = 0.4; } hydrology { rivers = 4; lakes = true; } }
  look { preset = golden_hour; sun_elevation = 14deg; sun_azimuth = 230deg; }
  region basin_floor { landform = basin; at = (0, 0); radius = 122; elevation = 68; climate = temperate; blend = 24; }
  region central_spire { landform = ridged_spire; at = (12, -16); radius = 62; elevation = 112; climate = tundra; blend = 18; }
  settlement frosthold { at = (-54, 48); radius = 22; safe_zone = 28; flatten { blend = 14; } plan = main_street; center = none; dressing = low; infill = false; buildings { use frost_keep : keep { offset = (0, 0, 0); facing = south; } use east_smithy : smithy { offset = (9, 0, 4); facing = west; } } }
  settlement watchpost { at = (66, -42); radius = 16; safe_zone = 22; flatten { blend = 10; } plan = main_street; center = none; dressing = low; infill = false; buildings { use north_tower : tower { offset = (0, 0, 0); facing = north; } } }
  road king_road { from = frosthold; through = [(-12, 34), (28, 12)]; to = watchpost; width = 5; max_slope = 0.24; surface = cobble; }
  bridge river_arch { on = king_road; at = (-20.7, 35.4); span = 14; style = arch; }
  cave spire_grotto { entrance = (-18, 22); path = [(-6, 12), (4, 6)]; radius = 4; profile = karst_cavern; }
  poi gate_lantern { asset = village_lantern; at = (-42, 42.5); facing = east; scale = 1.1; }
  scatter pine_woods { asset = scots_pine; biome = [temperate_forest, temperate_grass, tundra]; density = 0.14; min_spacing = 7; avoid = [settlements, roads, water, cliffs]; cluster { radius = 14; count = 4; spacing = 5; } }
  scatter ridge_boulders { asset = granite_boulder; biome = any; density = 0.05; min_spacing = 11; avoid = [settlements, roads, water]; }
  zone frost_sanctum { kind = safe_haven; bounds = ((-28, -28), (28, 28)); }
}`;

// 1. Parser, closed contracts & scatter biome exact matching
const unit = parseWorldSource(TERRAIN_CONTRACT_SOURCE, 'terrain_contract.ashfox');
assert.deepEqual(
  [
    unit.kind,
    unit.id,
    unit.caves.length,
    unit.caves[0]!.profile,
    unit.bridges.length,
    unit.bridges[0]!.style,
    unit.pois.length,
    unit.scatters[0]!.cluster?.count,
    unit.zones.length,
  ],
  ['world', 'terrain_contract', 1, 'karst_cavern', 1, 'arch', 1, 4, 1],
);
assert.throws(
  () =>
    parseWorldSource(
      'ashfox 1\nworld bad_key { region r1 { landform = basin; unknown_prop = 10; } }',
      'bad.ashfox',
    ),
  (e: unknown) => e instanceof WorldInputError,
);
assert.throws(
  () =>
    parseWorldSource(
      'ashfox 1\nworld bad_bridge { bridge b1 { on = ghost_road; at = (0, 0); } }',
      'bad_bridge.ashfox',
    ),
  (e: unknown) => e instanceof WorldInputError && e.message.includes('ghost_road'),
);
for (const guess of ['forest', 'grassland', 'forest_temperate']) {
  assert.throws(
    () =>
      compileW(
        'bad_biome',
        `import "../structures/trees/scots_pine.ashfox" as scots_pine; terrain { size = 128u; chunk_size = 64u; seed = 9; } scatter pines { asset = scots_pine; biome = [${guess}]; density = 0.1; }`,
      ),
    (e: unknown) =>
      e instanceof WorldInputError &&
      e.message.includes(guess) &&
      e.message.includes('temperate_forest'),
    guess,
  );
}

// 2. Zero unsolicited auto-placement
const clean = compileW(
  'clean_slate',
  'terrain { size = 128; chunk_size = 64; seed = 9; } region valley { landform = basin; at = (0, 0); radius = 56; elevation = 64; climate = temperate; } settlement alpha { at = (-18, 12); radius = 12; } settlement beta { at = (20, -14); radius = 12; } road main_way { from = alpha; to = beta; width = 4; max_slope = 0.25; }',
);
assert.deepEqual(
  [
    clean.bridges.filter((b) => !b.auto).length,
    clean.pois.length,
    clean.scatters.length,
    clean.caves.length,
  ],
  [0, 0, 0, 0],
);

// 3. All landforms & climates pass audit
for (let i = 0; i < WORLD_LANDFORMS.length; i += 1) {
  const lf = WORLD_LANDFORMS[i]!,
    cl = testClimates[i % testClimates.length]!;
  const prod = compileW(
    `lf_${lf}`,
    `terrain { size = 128; chunk_size = 64; seed = ${i + 1}; } region primary { landform = ${lf}; at = (0, 0); radius = 54; elevation = 64; climate = ${cl}; blend = 12; }`,
    `${lf}.ashfox`,
  );
  assert.equal(prod.heightfield.gridSize, 129);
  const report = evaluateWorldAudit(prod);
  assert.equal(report.passed, true, `${lf}: ${JSON.stringify(report.hardGates)}`);
}

// 4. Determinism, quantized heights, splatmap sum=255, audit invariants, roads, scatter density & bounds
const a = compileTestWorld(unit),
  b = compileTestWorld(unit);
assert.equal(
  sha256(new Uint8Array(a.heightfield.heights.buffer)),
  sha256(new Uint8Array(b.heightfield.heights.buffer)),
);
assert.equal(sha256(a.heightfield.splatmap), sha256(b.heightfield.splatmap));
for (const k of ['caves', 'bridges', 'scatters'] as const)
  assert.equal(sha256(JSON.stringify(a[k])), sha256(JSON.stringify(b[k])));
for (let i = 0; i < a.heightfield.heights.length; i += 1) {
  assert.ok(Number.isInteger(a.heightfield.heights[i]!));
  const s = i * 4;
  assert.equal(
    a.heightfield.splatmap[s]! +
      a.heightfield.splatmap[s + 1]! +
      a.heightfield.splatmap[s + 2]! +
      a.heightfield.splatmap[s + 3]!,
    255,
  );
}
assert.ok(
  a.caves.length === 1 &&
    a.caves[0]!.walkableCells >= 6 &&
    a.bridges.length === 1 &&
    a.bridges[0]!.name === 'river_arch' &&
    a.pois.length === 1,
);
assert.ok(a.scatters.every((s) => s.asset === 'scots_pine' || s.asset === 'granite_boulder'));
const audit = evaluateWorldAudit(a);
assert.ok(
  audit.passed &&
    audit.score === 100 &&
    audit.metrics.maxPadClearanceDelta <= 0.05 &&
    audit.metrics.maxRoadSlopeRatio <= 0.24 + 1e-4 &&
    audit.metrics.scatterViolations === 0 &&
    audit.metrics.nonFiniteHeights === 0,
);

assert.equal(
  parseWorldSource(
    'ashfox 1\nworld single_chunk { terrain { size = 256u; chunk_size = 256u; seed = 3; } region core { landform = continent; at = (0, 0); radius = 90; elevation = 48; climate = temperate; } }',
    'single.ashfox',
  ).terrain.chunkQuads,
  128,
);
assert.equal(
  evaluateWorldAudit(
    compileW(
      'dome_road',
      'terrain { size = 128u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } } region core { landform = continent; at = (0, 0); radius = 70; elevation = 40; climate = temperate; } road cross { from = (-30, 0); to = (30, 0); width = 4; max_slope = 0.28; surface = cobble; }',
    ),
  ).passed,
  true,
);
assert.equal(
  evaluateWorldAudit(
    compileW(
      'steep_route',
      'terrain { size = 128u; chunk_size = 64u; seed = 5; } region spire { landform = caldera; at = (0, 0); radius = 40; elevation = 80; climate = volcanic; } route climb { kind = trail; from = (-22, 0); to = (0, 0); width = 3; max_slope = 0.08; surface = dirt; }',
    ),
  ).hardGates.find((g) => g.id === 'road_slope')?.passed,
  false,
);

const treeBody = (density: number) =>
  `import "../structures/trees/scots_pine.ashfox" as scots_pine; terrain { size = 128u; chunk_size = 64u; seed = 9; } region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; } scatter pines { asset = scots_pine; biome = any; density = ${density}; min_spacing = 6; avoid = [settlements, water]; }`;
assert.ok(
  compileW('dense_128', treeBody(1)).scatters.length >
    compileW('sparse_128', treeBody(0.001)).scatters.length * 10,
);
assert.ok(
  compileW(
    'micro_spacing',
    'import "../structures/nature/natural_boulder.ashfox" as natural_boulder; terrain { size = 64u; chunk_size = 64u; seed = 3; } region core { landform = continent; at = (0, 0); radius = 40; elevation = 16; climate = temperate; } scatter pebbles { asset = granite_boulder; biome = any; density = 0.2; min_spacing = 0.000001; avoid = [water]; }',
  ).scatters.length >= 1,
);
assert.ok(
  compileW(
    'bounded_canyon',
    'terrain { size = 512u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; edge = ocean; seed = 5; } region gorge { landform = canyon; at = (0, 0); radius = 20; elevation = 100; climate = arid; blend = 0; }',
  ).heightfield.heights[0]! < -10,
);

const shortRoad = compileW(
  'short_road_world',
  'terrain { size = 2048u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; seed = 9; } region plateau { landform = continent; at = (0, 0); radius = 800; elevation = 24; climate = temperate; } road lane { from = (0, 0); to = (6, 0); width = 4; max_slope = 0.35; surface = cobble; } road bend { from = (-320, 0); through = [(0, 320)]; to = (320, 0); width = 1; max_slope = 0.35; surface = cobble; }',
);
assert.ok(
  shortRoad.roads.length === 2 &&
    shortRoad.roads[0]!.points.length >= 2 &&
    shortRoad.roads[0]!.points[0]![0] === 0 &&
    shortRoad.roads[0]!.points.at(-1)![0] === 6 &&
    shortRoad.heightfield.roadMask.some((m) => m > 0.5),
);
assert.ok(shortRoad.roads[1]!.points.some((p) => Math.hypot(p[0], p[2] - 320) < 1e-4));

// 5. POI voxel grounding & cluster spacing / budget
const slopeWorld = compileW(
  'poi_slope',
  'terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } } region ridge { landform = continent; at = (14, 0); radius = 30; elevation = 48; climate = temperate; } poi auto_y { asset = modern_bollard; at = (0.5, 0.5); }',
);
const autoPoi = slopeWorld.pois.find((p) => p.name === 'auto_y')!;
assert.equal(
  autoPoi.position[1],
  sampleVoxelColumnElevation(
    slopeWorld.heightfield.heights,
    slopeWorld.heightfield.gridSize,
    slopeWorld.heightfield.size,
    slopeWorld.heightfield.chunkSize,
    autoPoi.position[0],
    autoPoi.position[2],
  ),
);

const oakCluster = (id: string, size: number, seed: number, scatter: string) =>
  compileW(
    id,
    `import "../structures/trees/english_oak.ashfox" as english_oak; terrain { size = ${size}u; chunk_size = 64u; seed = ${seed}; hydrology { rivers = 0; lakes = false; } } region flat { landform = continent; at = (0, 0); radius = ${size === 128 ? 120 : 64}; elevation = 12; climate = temperate; blend = 0; } scatter g { asset = english_oak; biome = any; avoid = [settlements]; ${scatter} }`,
  );

const clusterSeed = oakCluster(
  'cluster_seed_spacing',
  128,
  9,
  'density = 0.5; min_spacing = 20; cluster { radius = 5; count = 1; spacing = 2; }',
);
assert.ok(clusterSeed.scatters.length >= 6);
for (let i = 0; i < clusterSeed.scatters.length; i += 1) {
  for (let j = i + 1; j < clusterSeed.scatters.length; j += 1) {
    const pA = clusterSeed.scatters[i]!.position,
      pB = clusterSeed.scatters[j]!.position;
    assert.ok(Math.hypot(pA[0] - pB[0], pA[2] - pB[2]) >= 20 - 1e-6);
  }
}
const t0 = Date.now();
const tinyCluster = oakCluster(
  'tiny_cluster_spacing',
  128,
  11,
  'density = 0.25; min_spacing = 20; cluster { radius = 5; count = 1; spacing = 0.000001; }',
);
assert.ok(Date.now() - t0 < 1500 && tinyCluster.scatters.length >= 4);
assert.equal(
  oakCluster(
    'cluster_budget',
    64,
    3,
    'density = 0.001; min_spacing = 8; cluster { radius = 20; count = 1000000; spacing = 0.01; }',
  ).scatters.length,
  1,
);
