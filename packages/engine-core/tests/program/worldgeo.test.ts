import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_CLIMATES, WORLD_LANDFORMS } from '../../src/project/world/contract';
import { compileTestWorld } from '../support/world';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const TERRAIN_CONTRACT_SOURCE = `ashfox 1
world terrain_contract {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;
  import "./keep.ashfox" as keep;
  import "./smithy.ashfox" as smithy;
  import "./tower.ashfox" as tower;
  terrain {
    size = 256u;
    chunk_size = 64u;
    streaming = true;
    sea_level = 0;
    ocean_floor = -20;
    seed = 42;
    erosion { hydraulic = 0.65; thermal = 0.4; }
    hydrology { rivers = 4; lakes = true; }
  }
  look {
    preset = golden_hour;
    sun_elevation = 14deg;
    sun_azimuth = 230deg;
  }
  region basin_floor {
    landform = basin;
    at = (0, 0);
    radius = 122;
    elevation = 68;
    climate = temperate;
    blend = 24;
  }
  region central_spire {
    landform = ridged_spire;
    at = (12, -16);
    radius = 62;
    elevation = 112;
    climate = tundra;
    blend = 18;
  }
  settlement frosthold {
    at = (-54, 48);
    radius = 22;
    safe_zone = 28;
    flatten { blend = 14; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      keep as frost_keep { offset = (0, 0, 0); facing = south; }
      smithy as east_smithy { offset = (9, 0, 4); facing = west; }
    }
  }
  settlement watchpost {
    at = (66, -42);
    radius = 16;
    safe_zone = 22;
    flatten { blend = 10; }
    plan = main_street;
    center = none;
    dressing = low;
    infill = false;
    buildings {
      tower as north_tower { offset = (0, 0, 0); facing = north; }
    }
  }
  road king_road {
    from = frosthold;
    through = [(-12, 34), (28, 12)];
    to = watchpost;
    width = 5;
    max_slope = 0.24;
    surface = cobble;
  }
  bridge river_arch {
    on = king_road;
    at = (-20.7, 35.4);
    span = 14;
    style = arch;
  }
  cave spire_grotto {
    entrance = (-18, 22);
    path = [(-6, 12), (4, 6)];
    radius = 4;
    profile = karst_cavern;
  }
  poi gate_lantern {
    asset = village_lantern;
    at = (-42, 42);
    facing = east;
    scale = 1.1;
  }
  scatter pine_woods {
    asset = scots_pine;
    biome = [temperate_forest, temperate_grass, tundra];
    density = 0.14;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
    cluster { radius = 14; count = 4; spacing = 5; }
  }
  scatter ridge_boulders {
    asset = granite_boulder;
    biome = any;
    density = 0.05;
    min_spacing = 11;
    avoid = [settlements, roads, water];
  }
  zone frost_sanctum {
    kind = safe_haven;
    bounds = ((-28, -28), (28, 28));
  }
}`;

const testParserAndClosedContracts = (): void => {
  const unit = parseWorldSource(TERRAIN_CONTRACT_SOURCE, 'terrain_contract.ashfox');
  assert.equal(unit.kind, 'world');
  assert.equal(unit.id, 'terrain_contract');
  assert.equal(unit.caves.length, 1);
  assert.equal(unit.caves[0]!.profile, 'karst_cavern');
  assert.equal(unit.bridges.length, 1);
  assert.equal(unit.bridges[0]!.style, 'arch');
  assert.equal(unit.pois.length, 1);
  assert.equal(unit.scatters[0]!.cluster?.count, 4);
  assert.equal(unit.zones.length, 1);

  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1
world bad_key {
  region r1 { landform = basin; unknown_prop = 10; }
}`,
        'bad.ashfox',
      ),
    (err: unknown) => err instanceof WorldInputError,
  );
  assert.throws(
    () =>
      parseWorldSource(
        `ashfox 1
world bad_bridge {
  bridge b1 { on = ghost_road; at = (0, 0); }
}`,
        'bad_bridge.ashfox',
      ),
    (err: unknown) => err instanceof WorldInputError && err.message.includes('ghost_road'),
  );
  // Scatter biomes are closed ids matched exactly: a guessed or partial name is a diagnostic,
  // never a silent zero-instance rule or a substring match into other climates.
  for (const guess of ['forest', 'grassland', 'forest_temperate']) {
    assert.throws(
      () =>
        parseWorldSource(
          `ashfox 1
world bad_biome {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  scatter pines { asset = scots_pine; biome = [${guess}]; density = 0.1; }
}`,
          'bad_biome.ashfox',
        ),
      (err: unknown) =>
        err instanceof WorldInputError &&
        err.message.includes(guess) &&
        err.message.includes('temperate_forest'),
      guess,
    );
  }
};

const testNoUnsolicitedAutoPlacement = (): void => {
  const minimal = parseWorldSource(
    `ashfox 1
world clean_slate {
  terrain { size = 128; chunk_size = 64; seed = 9; }
  region valley { landform = basin; at = (0, 0); radius = 56; elevation = 64; climate = temperate; }
  settlement alpha { at = (-18, 12); radius = 12; }
  settlement beta { at = (20, -14); radius = 12; }
  road main_way { from = alpha; to = beta; width = 4; max_slope = 0.25; }
}`,
    'clean.ashfox',
  );
  const prod = compileTestWorld(minimal);
  assert.equal(
    prod.bridges.filter((b) => !b.auto).length,
    0,
    'zero unsolicited bridges when bridge {} is omitted',
  );
  assert.equal(prod.pois.length, 0, 'zero unsolicited POIs when place/poi is omitted');
  assert.equal(prod.scatters.length, 0, 'zero unsolicited undergrowth when scatter {} is omitted');
  assert.equal(prod.caves.length, 0, 'zero unsolicited caves when cave {} is omitted');
};

const testAllLandformsAndClimates = (): void => {
  for (let i = 0; i < WORLD_LANDFORMS.length; i += 1) {
    const lf = WORLD_LANDFORMS[i]!;
    const cl = WORLD_CLIMATES[i % WORLD_CLIMATES.length]!;
    const unit = parseWorldSource(
      `ashfox 1
world lf_${lf} {
  terrain { size = 128; chunk_size = 64; seed = ${i + 1}; }
  region primary {
    landform = ${lf};
    at = (0, 0);
    radius = 54;
    elevation = 64;
    climate = ${cl};
    blend = 12;
  }
}`,
      `${lf}.ashfox`,
    );
    const product = compileTestWorld(unit);
    assert.equal(product.heightfield.gridSize, 129);
    const report = evaluateWorldAudit(product);
    assert.equal(report.passed, true, `${lf} failed audit: ${JSON.stringify(report.hardGates)}`);
  }
};

const testDeterminismAndInvariants = (): void => {
  const unit = parseWorldSource(TERRAIN_CONTRACT_SOURCE, 'terrain_contract.ashfox');
  const a = compileTestWorld(unit);
  const b = compileTestWorld(unit);

  assert.equal(
    sha256(new Uint8Array(a.heightfield.heights.buffer)),
    sha256(new Uint8Array(b.heightfield.heights.buffer)),
  );
  assert.equal(sha256(a.heightfield.splatmap), sha256(b.heightfield.splatmap));
  assert.equal(sha256(JSON.stringify(a.caves)), sha256(JSON.stringify(b.caves)));
  assert.equal(sha256(JSON.stringify(a.bridges)), sha256(JSON.stringify(b.bridges)));
  assert.equal(sha256(JSON.stringify(a.scatters)), sha256(JSON.stringify(b.scatters)));

  for (let i = 0; i < a.heightfield.heights.length; i += 1) {
    assert.ok(Number.isInteger(a.heightfield.heights[i]!), 'heights must be 1m quantized integers');
    const sBase = i * 4;
    const sum =
      a.heightfield.splatmap[sBase]! +
      a.heightfield.splatmap[sBase + 1]! +
      a.heightfield.splatmap[sBase + 2]! +
      a.heightfield.splatmap[sBase + 3]!;
    assert.equal(sum, 255);
  }

  assert.equal(a.caves.length, 1);
  assert.ok(a.caves[0]!.walkableCells >= 6);
  assert.equal(a.bridges.length, 1);
  assert.equal(a.pois.length, 1);
  assert.ok(a.scatters.every((s) => s.asset === 'scots_pine' || s.asset === 'granite_boulder'));

  const audit = evaluateWorldAudit(a);
  assert.equal(audit.passed, true, JSON.stringify(audit.hardGates));
  assert.equal(audit.score, 100);
  assert.ok(audit.metrics.maxPadClearanceDelta <= 0.05);
  assert.ok(audit.metrics.maxRoadSlopeRatio <= 0.24 + 1e-4);
  assert.equal(audit.metrics.scatterViolations, 0);
  assert.equal(audit.metrics.nonFiniteHeights, 0);
  const singleChunkUnit = parseWorldSource(
    `ashfox 1
world single_chunk {
  terrain { size = 256u; chunk_size = 256u; seed = 3; }
  region core { landform = continent; at = (0, 0); radius = 90; elevation = 48; climate = temperate; }
}`,
    'single.ashfox',
  );
  assert.equal(singleChunkUnit.terrain.chunkQuads, 128);

  const domeWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world dome_road {
  terrain { size = 128u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 70; elevation = 40; climate = temperate; }
  road cross { from = (-30, 0); to = (30, 0); width = 4; max_slope = 0.28; surface = cobble; }
}`,
      'dome.ashfox',
    ),
  );
  const domeAudit = evaluateWorldAudit(domeWorld);
  assert.equal(domeAudit.passed, true, JSON.stringify(domeAudit.hardGates));

  const cliffRoute = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world steep_route {
  terrain { size = 128u; chunk_size = 64u; seed = 5; }
  region spire { landform = caldera; at = (0, 0); radius = 40; elevation = 80; climate = volcanic; }
  route climb { kind = trail; from = (-22, 0); to = (0, 0); width = 3; max_slope = 0.08; surface = dirt; }
}`,
      'steep.ashfox',
    ),
  );
  const cliffAudit = evaluateWorldAudit(cliffRoute);
  assert.equal(cliffAudit.hardGates.find((g) => g.id === 'road_slope')?.passed, false);

  const sparseTrees = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world sparse_128 {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }
  scatter pines { asset = scots_pine; biome = any; density = 0.001; min_spacing = 6; avoid = [settlements, water]; }
}`,
      'sparse.ashfox',
    ),
  );
  const denseTrees = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world dense_128 {
  import "../structures/trees/scots_pine.ashfox" as scots_pine;
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }
  scatter pines { asset = scots_pine; biome = any; density = 1; min_spacing = 6; avoid = [settlements, water]; }
}`,
      'dense.ashfox',
    ),
  );
  assert.ok(
    denseTrees.scatters.length > sparseTrees.scatters.length * 10,
    `dense (${denseTrees.scatters.length}) must far exceed sparse (${sparseTrees.scatters.length})`,
  );

  // Verify sparse spatial index handles tiny min_spacing without quadratic typed-array RangeError
  const microSpacing = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world micro_spacing {
  import "../structures/nature/natural_boulder.ashfox" as natural_boulder;
  terrain { size = 64u; chunk_size = 64u; seed = 3; }
  region core { landform = continent; at = (0, 0); radius = 40; elevation = 16; climate = temperate; }
  scatter pebbles { asset = granite_boulder; biome = any; density = 0.2; min_spacing = 0.000001; avoid = [water]; }
}`,
      'micro.ashfox',
    ),
  );
  assert.ok(microSpacing.scatters.length >= 1);

  // Verify canyon relief does not leak outside its declared footprint across distant oceans
  const tinyCanyon = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world bounded_canyon {
  terrain { size = 512u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; edge = ocean; seed = 5; }
  region gorge { landform = canyon; at = (0, 0); radius = 20; elevation = 100; climate = arid; blend = 0; }
}`,
      'canyon.ashfox',
    ),
  );
  assert.ok(
    tinyCanyon.heightfield.heights[0]! < -10,
    `world corner (${tinyCanyon.heightfield.heights[0]}) must stay near ocean_floor`,
  );

  // Verify sub-cell roads and explicit through-waypoints are both preserved exactly
  const shortRoadWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world short_road_world {
  terrain { size = 2048u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; seed = 9; }
  region plateau { landform = continent; at = (0, 0); radius = 800; elevation = 24; climate = temperate; }
  road lane { from = (0, 0); to = (6, 0); width = 4; max_slope = 0.35; surface = cobble; }
  road bend { from = (-320, 0); through = [(0, 320)]; to = (320, 0); width = 1; max_slope = 0.35; surface = cobble; }
}`,
      'short_road.ashfox',
    ),
  );
  assert.equal(shortRoadWorld.roads.length, 2);
  assert.ok(shortRoadWorld.roads[0]!.points.length >= 2);
  assert.equal(shortRoadWorld.roads[0]!.points[0]![0], 0);
  assert.equal(shortRoadWorld.roads[0]!.points[shortRoadWorld.roads[0]!.points.length - 1]![0], 6);
  assert.ok(shortRoadWorld.heightfield.roadMask.some((m) => m > 0.5));
  assert.ok(
    shortRoadWorld.roads[1]!.points.some((p) => Math.hypot(p[0] - 0, p[2] - 320) < 1e-4),
    'through-waypoint (0, 320) must be preserved during road smoothing',
  );
};

const testPoiVoxelGroundingAndClusterSpacing = (): void => {
  const slopeWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world poi_slope {
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region ridge { landform = continent; at = (14, 0); radius = 30; elevation = 48; climate = temperate; }
  poi auto_y { asset = village_lantern; at = (0, 0); }
  poi pinned_y { asset = town_signpost; at = (2, 42, 2); }
}`,
      'poi_slope.ashfox',
    ),
  );
  const autoPoi = slopeWorld.pois.find((p) => p.name === 'auto_y')!;
  const pinnedPoi = slopeWorld.pois.find((p) => p.name === 'pinned_y')!;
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
  assert.equal(pinnedPoi.position[1], 42);

  const clusterSeedWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world cluster_seed_spacing {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  scatter sparse_grove {
    asset = english_oak;
    biome = any;
    density = 0.5;
    min_spacing = 20;
    avoid = [settlements];
    cluster { radius = 5; count = 1; spacing = 2; }
  }
}`,
      'cluster_spacing.ashfox',
    ),
  );
  assert.ok(clusterSeedWorld.scatters.length >= 6);
  for (let i = 0; i < clusterSeedWorld.scatters.length; i += 1) {
    for (let j = i + 1; j < clusterSeedWorld.scatters.length; j += 1) {
      const a = clusterSeedWorld.scatters[i]!.position;
      const b = clusterSeedWorld.scatters[j]!.position;
      const d = Math.hypot(a[0] - b[0], a[2] - b[2]);
      assert.ok(d >= 20 - 1e-6, `seed spacing violated: ${d}m < 20m`);
    }
  }

  // Verify tiny cluster.spacing << min_spacing remains O(1) bounded without bucket blowup
  const t0 = Date.now();
  const tinyClusterWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world tiny_cluster_spacing {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 128u; chunk_size = 64u; seed = 11; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  scatter micro_cluster {
    asset = english_oak;
    biome = any;
    density = 0.25;
    min_spacing = 20;
    avoid = [settlements];
    cluster { radius = 5; count = 1; spacing = 0.000001; }
  }
}`,
      'tiny_cluster.ashfox',
    ),
  );
  assert.ok(Date.now() - t0 < 1500, 'tiny cluster spacing must not hang scatter lookup');
  assert.ok(tinyClusterWorld.scatters.length >= 4);

  // Verify cluster.count cannot exceed remaining scatter density budget or maxAttempts
  const budgetWorld = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world cluster_budget {
  import "../structures/trees/english_oak.ashfox" as english_oak;
  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter bounded_grove {
    asset = english_oak;
    biome = any;
    density = 0.001;
    min_spacing = 8;
    avoid = [settlements];
    cluster { radius = 20; count = 1000000; spacing = 0.01; }
  }
}`,
      'cluster_budget.ashfox',
    ),
  );
  assert.equal(budgetWorld.scatters.length, 1);
};

testParserAndClosedContracts();
testNoUnsolicitedAutoPlacement();
testAllLandformsAndClimates();
testDeterminismAndInvariants();
testPoiVoxelGroundingAndClusterSpacing();
