import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_CLIMATES, WORLD_LANDFORMS } from '../../src/project/world/contract';
import { compileDirectoryWorkspace } from '../../src';
import { compileWorld } from '../../src/compiler/world';
import { sampleVoxelColumnElevation } from '../../src/compiler/world/noise';
import { evaluateWorldAudit } from '../../src/audit/world';

const sha256 = (data: Uint8Array | string): string =>
  crypto.createHash('sha256').update(data).digest('hex');

const FROSTSPIRE_SOURCE = `ashfox 1
world frostspire_basin {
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
  atmosphere {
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
    place keep as frost_keep { offset = (0, 0, 0); facing = south; footprint = (10, 10); }
    place smithy as east_smithy { offset = (9, 0, 4); facing = west; footprint = (6, 6); }
  }
  settlement watchpost {
    at = (66, -42);
    radius = 16;
    safe_zone = 22;
    flatten { blend = 10; }
    place tower as north_tower { offset = (0, 0, 0); facing = north; footprint = (6, 6); }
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
    at = (32, -8);
    span = 14;
    style = arch;
  }
  cave spire_grotto {
    entrance = (-18, 22);
    path = [(-6, 12), (4, 6)];
    radius = 4;
    kind = cavern;
  }
  place lantern_post as gate_lantern {
    at = (-42, 42);
    facing = east;
    scale = 1.1;
  }
  scatter pine_woods {
    asset = alpine_pine;
    biome = [temperate_forest, temperate_grass, tundra];
    density = 0.14;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
    cluster { radius = 14; count = 4; spacing = 5; }
  }
  scatter ridge_boulders {
    asset = basalt_boulder;
    biome = any;
    density = 0.05;
    min_spacing = 11;
    avoid = [settlements, roads, water];
  }
  zone frost_sanctum {
    kind = safe_haven;
    radius = 28;
  }
}`;

const testParserAndClosedContracts = (): void => {
  const unit = parseWorldSource(FROSTSPIRE_SOURCE, 'frostspire.ashfox');
  assert.equal(unit.kind, 'world');
  assert.equal(unit.id, 'frostspire_basin');
  assert.equal(unit.caves.length, 1);
  assert.equal(unit.caves[0]!.kind, 'cavern');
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
  const prod = compileWorld(minimal);
  assert.equal(prod.bridges.length, 0, 'zero unsolicited bridges when bridge {} is omitted');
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
  landform = ${lf};
  climate = ${cl};
}`,
      `${lf}.ashfox`,
    );
    const product = compileWorld(unit);
    assert.equal(product.heightfield.gridSize, 129);
    const report = evaluateWorldAudit(product);
    assert.equal(report.passed, true, `${lf} failed audit: ${JSON.stringify(report.hardGates)}`);
  }
};

const testDeterminismAndInvariants = (): void => {
  const unit = parseWorldSource(FROSTSPIRE_SOURCE, 'frostspire.ashfox');
  const a = compileWorld(unit);
  const b = compileWorld(unit);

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
  assert.ok(a.scatters.every((s) => s.asset === 'alpine_pine' || s.asset === 'basalt_boulder'));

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

  const domeWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world dome_road {
  terrain { size = 128u; chunk_size = 64u; seed = 5; }
  region core { landform = continent; at = (0, 0); radius = 70; elevation = 40; climate = temperate; }
  road cross { from = (-30, 0); to = (30, 0); width = 4; max_slope = 0.28; surface = cobble; }
}`,
      'dome.ashfox',
    ),
  );
  const domeAudit = evaluateWorldAudit(domeWorld);
  assert.equal(domeAudit.passed, true, JSON.stringify(domeAudit.hardGates));

  const cliffRoute = compileWorld(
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

  const wsCfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'world_mod',
    packages: [
      {
        name: 'world_mod',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'mod_world', path: 'worlds/mod_world.ashfox' }],
          modules: [{ subpath: './shared', path: 'module/shared.ashfox' }],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [
      {
        name: 'mod_world',
        entry: { packageName: 'world_mod', entryName: 'mod_world' },
        format: 'glb',
        directory: 'dist/world',
      },
    ],
  });
  const modCompiled = compileDirectoryWorkspace(wsCfg, [
    {
      path: 'assets/module/shared.ashfox',
      source: 'ashfox 1\nmodule shared {}\n',
    },
    {
      path: 'assets/worlds/mod_world.ashfox',
      source: `ashfox 1
world mod_world {
  import "../module/shared.ashfox" as shared;
  terrain { size = 128u; chunk_size = 64u; seed = 2; }
  region core { landform = continent; at = (0, 0); radius = 50; elevation = 32; climate = temperate; }
}`,
    },
  ]);
  assert.equal(modCompiled.ok, true, modCompiled.ok ? '' : JSON.stringify(modCompiled.diagnostics));

  const sparseTrees = compileWorld(
    parseWorldSource(
      `ashfox 1
world sparse_128 {
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }
  scatter pines { asset = pine_tree; biome = any; density = 0.001; min_spacing = 6; avoid = [water]; }
}`,
      'sparse.ashfox',
    ),
  );
  const denseTrees = compileWorld(
    parseWorldSource(
      `ashfox 1
world dense_128 {
  terrain { size = 128u; chunk_size = 64u; seed = 9; }
  region core { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; }
  scatter pines { asset = pine_tree; biome = any; density = 1; min_spacing = 6; avoid = [water]; }
}`,
      'dense.ashfox',
    ),
  );
  assert.ok(
    denseTrees.scatters.length > sparseTrees.scatters.length * 10,
    `dense (${denseTrees.scatters.length}) must far exceed sparse (${sparseTrees.scatters.length})`,
  );

  // Verify sparse spatial index handles tiny min_spacing without quadratic typed-array RangeError
  const microSpacing = compileWorld(
    parseWorldSource(
      `ashfox 1
world micro_spacing {
  terrain { size = 64u; chunk_size = 64u; seed = 3; }
  region core { landform = continent; at = (0, 0); radius = 40; elevation = 16; climate = temperate; }
  scatter pebbles { asset = basalt_boulder; biome = any; density = 0.2; min_spacing = 0.000001; avoid = [water]; }
}`,
      'micro.ashfox',
    ),
  );
  assert.ok(microSpacing.scatters.length >= 1);

  // Verify canyon relief does not leak outside its declared footprint across distant oceans
  const tinyCanyon = compileWorld(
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
  const shortRoadWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world short_road_world {
  terrain { size = 4096u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; seed = 9; }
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
  const slopeWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world poi_slope {
  terrain { size = 64u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region ridge { landform = continent; at = (14, 0); radius = 30; elevation = 48; climate = temperate; }
  poi auto_y { asset = lantern_post; at = (0, 0); }
  poi pinned_y { asset = rune_pillar; at = (2, 42, 2); }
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

  const clusterSeedWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world cluster_seed_spacing {
  terrain { size = 128u; chunk_size = 64u; seed = 9; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  scatter sparse_grove {
    asset = oak_tree;
    biome = any;
    density = 0.5;
    min_spacing = 20;
    avoid = [];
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
  const tinyClusterWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world tiny_cluster_spacing {
  terrain { size = 128u; chunk_size = 64u; seed = 11; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 0; }
  scatter micro_cluster {
    asset = oak_tree;
    biome = any;
    density = 0.25;
    min_spacing = 20;
    avoid = [];
    cluster { radius = 5; count = 1; spacing = 0.000001; }
  }
}`,
      'tiny_cluster.ashfox',
    ),
  );
  assert.ok(Date.now() - t0 < 1500, 'tiny cluster spacing must not hang scatter lookup');
  assert.ok(tinyClusterWorld.scatters.length >= 4);

  // Verify cluster.count cannot exceed remaining scatter density budget or maxAttempts
  const budgetWorld = compileWorld(
    parseWorldSource(
      `ashfox 1
world cluster_budget {
  terrain { size = 64u; chunk_size = 64u; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region flat { landform = continent; at = (0, 0); radius = 64; elevation = 12; climate = temperate; blend = 0; }
  scatter bounded_grove {
    asset = oak_tree;
    biome = any;
    density = 0.001;
    min_spacing = 8;
    avoid = [];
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
