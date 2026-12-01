import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  WORLD_CLIMATES,
  WORLD_LANDFORMS,
  WorldInputError,
  parseWorldSource,
} from '../../src/project/world';
import { compileDirectoryWorkspace } from '../../src';
import { compileWorld } from '../../src/compiler/world';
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
    sun_elevation = 20deg;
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
  scatter pine_woods {
    asset = alpine_pine;
    biome = [temperate_forest, temperate_grass, tundra];
    density = 0.14;
    min_spacing = 7;
    avoid = [settlements, roads, water, cliffs];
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
  assert.equal(unit.terrain.size, 256);
  assert.equal(unit.terrain.chunkSize, 64);
  assert.equal(unit.terrain.chunkQuads, 64);
  assert.equal(unit.atmosphere.preset, 'golden_hour');
  assert.equal(unit.regions.length, 2);
  assert.equal(unit.settlements.length, 2);
  assert.equal(unit.settlements[0]!.places.length, 2);
  assert.equal(unit.roads.length, 1);
  assert.equal(unit.scatters.length, 2);
  assert.equal(unit.zones.length, 1);
  assert.equal(unit.zones[0]!.name, 'frost_sanctum');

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
world bad_anchor {
  road r { from = missing_town; to = (10, 10); }
}`,
        'bad_anchor.ashfox',
      ),
    (err: unknown) => err instanceof WorldInputError && err.message.includes('missing_town'),
  );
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
  assert.equal(sha256(JSON.stringify(a.roads)), sha256(JSON.stringify(b.roads)));
  assert.equal(sha256(JSON.stringify(a.scatters)), sha256(JSON.stringify(b.scatters)));

  for (let i = 0; i < a.heightfield.heights.length; i += 1) {
    assert.ok(Number.isInteger(a.heightfield.heights[i]!), 'heights must be 1m quantized integers');
    const sBase = i * 4;
    const splatSum =
      a.heightfield.splatmap[sBase]! +
      a.heightfield.splatmap[sBase + 1]! +
      a.heightfield.splatmap[sBase + 2]! +
      a.heightfield.splatmap[sBase + 3]!;
    assert.equal(splatSum, 255, '4-channel splatmap must sum to 255');
  }

  assert.ok(a.rivers.length >= 1, 'should carve at least 1 river channel');
  assert.ok(a.scatters.length >= 10, 'should scatter trees/boulders');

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
  route climb { kind = trail; from = (-36, 0); to = (0, 0); width = 3; max_slope = 0.12; surface = dirt; }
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
    { path: 'assets/module/shared.ashfox', source: 'ashfox 1\nmodule shared {}\n' },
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
  terrain { size = 512u; chunk_size = 128u; sea_level = 0; ocean_floor = -24; seed = 5; }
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

testParserAndClosedContracts();
testAllLandformsAndClimates();
testDeterminismAndInvariants();
