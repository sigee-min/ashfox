import {
  testBiomes,
  testClimates,
  testBridgeProfiles,
  testStructureCatalog,
} from '../support/look';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mock } from 'node:test';
import { compileStructureUnits, parseStructureSource } from '../../src';
import { measureGridAllocations } from '../support/gridallocations';
import { compileBiomesAndSplatmap } from '../../src/compiler/world/biome';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { distToPlacementBox } from '../../src/compiler/world/footprint';
import {
  buildWorldLandUseMask,
  isFloraHardExcludedLandUse,
  isVillageOrBuildingLandUse,
  scatterPropRadius,
} from '../../src/compiler/world/landUse';
import { fullLandUse } from '../../src/compiler/world/landUseView';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';
import { createVillageWalk } from '../../src/compiler/world/village/walkGrid';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildChunkFloraMesh } from '../../src/export/targets/gltf/world/worldFlora';
import { buildWorldHorizonGlb } from '../../src/export/targets/gltf/world/worldHorizon';
import { district } from '../support/district';
import { testGrowth } from '../support/fixtures';
import { villageFiles } from '../support/sealvillages';
import { compileTestWorld, VILLAGE_TREE_IMPORTS } from '../support/world';
import { decodePrimitive, parseGlb } from './blockglb';
import { generateMacroTerrain } from '../../src/compiler/world/macro';
import { applyTerrainErosion } from '../../src/compiler/world/erosion';
import {
  gridWorldCoord,
  sampleCellBilinear,
  sampleGridBilinear,
} from '../../src/compiler/world/noise';
import { createPhysicalSampler } from '../../src/compiler/world/fields';
import { hasHighReliefRegion } from '../../src/compiler/world/relief';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { type WorldSourceUnit } from '../../src/project/world/contract';
import { WORLD_GRID_MAX_SAMPLES, WORLD_MAX_REGIONS } from '../../src/project/world/limits';
import { compileWithStdLook } from '../support/look';

// Field generation evaluates every region at every heightfield sample, so the parser bounds the
// region count. Both sides of the limit are exercised at the largest supported terrain grid.
const LANDFORMS = [
  'continent',
  'island',
  'archipelago',
  'basin',
  'alpine_valley',
  'canyon',
  'caldera',
  'ridged_spire',
] as const;

/** A 4-wide lattice of overlapping regions cycling through every landform and climate. */
const regionBlock = (i: number): string => {
  const x = (i % 4) * 240 - 360;
  const z = (Math.floor(i / 4) % 4) * 240 - 360;
  const landform = LANDFORMS[i % LANDFORMS.length]!;
  const climate = testClimates[i % testClimates.length]!;
  const warp = i % 4 === 0 ? 0.3 : 0;
  return `  region r${i} { landform = ${landform}; at = (${x}, ${z}); radius = 160; elevation = ${60 + i * 4}; climate = ${climate}; coast_warp = ${warp}; }`;
};

const maxGridWorld = (regionCount: number): string =>
  [
    'ashfox 1',
    'world probe {',
    '  outputs = [glb];',
    '  terrain { size = 1024u; chunk_size = 128u; chunk_quads = 128; seed = 7; }',
    ...Array.from({ length: regionCount }, (_, i) => regionBlock(i)),
    '}',
    '',
  ].join('\n');

const FIRST_REGION_LINE = 5;

// Any count above the limit stops at the first excess block with one world.syntax diagnostic.
for (const count of [WORLD_MAX_REGIONS + 1, 100]) {
  assert.throws(
    () => parseWorldSource(maxGridWorld(count), 'probe.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof WorldInputError);
      assert.equal(error.detail.code, 'world.syntax');
      assert.equal(error.detail.expected, 'at most 16 region blocks per world');
      assert.equal(error.detail.actual, 'region block 17');
      assert.equal(error.detail.span?.start.line, FIRST_REGION_LINE + WORLD_MAX_REGIONS);
      return true;
    },
    `${count} regions`,
  );
}

const digest = (...arrays: readonly (Float32Array | Uint8Array)[]): string => {
  const hash = createHash('sha256');
  for (const a of arrays) hash.update(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));
  return hash.digest('hex').slice(0, 16);
};

// Materialize only in this test to retain the original field-by-field digests.
const collectFields = (world: WorldSourceUnit, highRelief: boolean) => {
  const sample = createPhysicalSampler(testBridgeProfiles, world, highRelief);
  const { size, chunkSize, chunkQuads } = world.terrain;
  const gridSize = Math.round(size / chunkSize) * chunkQuads + 1;
  const field = () => new Float32Array(gridSize ** 2);
  const fields = {
    continentalness: field(),
    erosion: field(),
    peaksValleys: field(),
    pvGain: field(),
    strataMask: field(),
    elevScale: field(),
    temperatureBase: field(),
    moistureBase: field(),
  };
  const climates = new Uint8Array(gridSize ** 2);
  const keys = Object.keys(fields) as (keyof typeof fields)[];
  for (let i = 0; i < climates.length; i++) {
    const cell = sample(
      gridWorldCoord(i % gridSize, gridSize, size),
      gridWorldCoord(Math.floor(i / gridSize), gridSize, size),
    );
    for (const key of keys) fields[key][i] = cell[key];
    climates[i] = cell.climateIdx;
  }
  return { ...fields, climates, gridSize };
};

const source = parseWorldSource(maxGridWorld(WORLD_MAX_REGIONS), 'probe.ashfox');
assert.equal(source.regions.length, WORLD_MAX_REGIONS);

// Digests match the unbounded parser: accepted worlds keep their exact fields.
const fields = collectFields(source, hasHighReliefRegion(source.regions));
assert.equal(fields.gridSize, WORLD_GRID_MAX_SAMPLES);
assert.equal(
  digest(fields.climates, fields.temperatureBase, fields.moistureBase),
  '9bb6ad8efa1de7c4',
  'climate fields',
);
assert.equal(
  digest(
    fields.continentalness,
    fields.erosion,
    fields.peaksValleys,
    fields.pvGain,
    fields.strataMask,
    fields.elevScale,
  ),
  'f79684e965c4b646',
  'landform fields',
);

const compileDigest = (): string => {
  const { heightfield } = compileWithStdLook(source);
  assert.equal(heightfield.gridSize, WORLD_GRID_MAX_SAMPLES);
  return digest(heightfield.heights, heightfield.biomes);
};
assert.equal(compileDigest(), compileDigest(), 'a world at the region limit is deterministic');

const reliefWorld = (elevation: number) =>
  parseWorldSource(
    `ashfox 1
world relief_probe {
  outputs = [glb];
  terrain {
    size = 128u; chunk_size = 64u; sea_level = 0; ocean_floor = -18; seed = 77;
    erosion { hydraulic = 0.7; thermal = 0.45; }
    hydrology { rivers = 3; lakes = true; }
  }
  region basin { landform = basin; at = (0, 0); radius = 60; elevation = 40; climate = temperate; blend = 20; }
  region spire { landform = ridged_spire; at = (10, -10); radius = 30; elevation = ${elevation}; climate = tundra; blend = 12; }
  region coast { landform = basin; at = (50, 50); radius = 20; elevation = -10; climate = temperate; blend = 8; }
}
`,
    'relief_probe.ashfox',
  );

// Preserve the fields and terrain/water bytes produced before relief classification was shared.
const reliefCases = [
  { elevation: 75, highRelief: false, fields: 'eeaca0dc63f5934b', terrain: 'd7f0ef668b282082' },
  { elevation: 76, highRelief: true, fields: '0cd14fdb70056f27', terrain: '1288254ca4e44f14' },
  { elevation: 77, highRelief: true, fields: '4f8eec85583479ff', terrain: '8d3970c445e5de8c' },
];

for (const probe of reliefCases) {
  const world = reliefWorld(probe.elevation);
  const highRelief = hasHighReliefRegion(world.regions);
  assert.equal(highRelief, probe.highRelief, `relief classification at ${probe.elevation}`);
  const physical = collectFields(world, highRelief);
  assert.equal(
    digest(
      physical.continentalness,
      physical.erosion,
      physical.peaksValleys,
      physical.pvGain,
      physical.strataMask,
      physical.elevScale,
    ),
    probe.fields,
    `physical fields at ${probe.elevation}`,
  );
  const { heightfield, rivers } = compileWithStdLook(world);
  assert.equal(heightfield.chunksPerAxis, 2);
  assert.equal(rivers.length, 3);
  assert.equal(
    digest(heightfield.heights, heightfield.riverMask, heightfield.waterLevel),
    probe.terrain,
    `compiled terrain and water at ${probe.elevation}`,
  );
}

// Reference bytes from the dense two-pass generator and separate erosion samplers.
const seededCases = [
  ['ocean', false, '19453e159c9f46dc', '0c665f51eecdbee8'],
  ['ocean', true, '06a839edfc5de8c7', 'eca2ed99cb919961'],
  ['landlocked', false, '6477f5c3820b771f', '12f94324a10689b0'],
  ['landlocked', true, '7f57856a46c9402f', 'c1c80bf3a7d4c384'],
] as const;
const noise: {
  fbm2d: typeof import('../../src/math/noise').fbm2d;
} = require('../../src/math/noise');
const bias: {
  warpedRegionDist: typeof import('../../src/compiler/world/landformBias').warpedRegionDist;
} = require('../../src/compiler/world/landformBias');
const probeWorld = reliefWorld(77);
for (const [edge, sparse, macroHash, erosionHash] of seededCases) {
  const terrain = { ...probeWorld.terrain, edge };
  const regions = probeWorld.regions.map((r) =>
    sparse ? { ...r, radius: 16, blend: 0, coastWarp: 0.3 } : r,
  );
  const world = { ...probeWorld, terrain, regions };
  const { fbm2d } = noise;
  const { warpedRegionDist } = bias;
  let baseCalls = 0;
  let warps = 0;
  try {
    noise.fbm2d = (...args) => {
      if (args[2] === terrain.seed + 17 && args[3] === 4) baseCalls++;
      return fbm2d(...args);
    };
    bias.warpedRegionDist = (...args) => {
      warps++;
      return warpedRegionDist(...args);
    };
    const { result: m, lengths } = measureGridAllocations(() =>
      generateMacroTerrain(testBridgeProfiles, world, true),
    );
    const count = m.gridSize ** 2;
    assert.deepEqual(lengths, Array(5).fill(count));
    assert.equal(baseCalls, count, 'one valley or ocean evaluation per sample');
    assert.ok(warps > 0 && warps < count * regions.length);
    if (sparse) {
      const region = regions[0]!;
      const sample = createPhysicalSampler(
        testBridgeProfiles,
        { ...world, regions: [region] },
        true,
      );
      // Radius 16, zero blend, full warp. The conservative limit is 36.85 m.
      const before = warps;
      sample(region.at[0] + 36.8, region.at[1]);
      sample(region.at[0] + 37, region.at[1]);
      assert.equal(warps - before, 1, 'skip warp just beyond the conservative bound');
    }
    assert.equal(
      digest(m.heights, m.erosionField, m.temperature, m.moisture, m.climates),
      macroHash,
    );
    const sed = applyTerrainErosion(
      m.heights,
      m.gridSize,
      m.cellSize,
      terrain.erosion,
      terrain.seed,
      true,
    );
    assert.equal(digest(m.heights, sed), erosionHash);
  } finally {
    noise.fbm2d = fbm2d;
    bias.warpedRegionDist = warpedRegionDist;
  }
}

const plane = (n: number, dx: number, dz: number) =>
  Float32Array.from({ length: n * n }, (_, i) => 10 + (i % n) * dx + Math.floor(i / n) * dz);
const grad = new Float64Array(2);
const slopeGrid = plane(5, 2, -3);
for (const [x, z] of [
  [0.25, 1.75],
  [2.5, 3.125],
  [4, 4],
]) {
  const h = sampleCellBilinear(slopeGrid, 5, x, z, grad);
  assert.equal(h, sampleCellBilinear(slopeGrid, 5, x, z));
  assert.equal(h, 10 + x * 2 - z * 3);
  assert.deepEqual([...grad], [2, -3]);
}

const water = new Float32Array([-1e6, -1e6, 10, -1e6, -1e6, 20, 30, 40, 50]);
for (const edge of [1, 1.2, 20]) {
  const at = (x: number, z: number) => sampleGridBilinear(water, 3, 2, x, z);
  assert.equal(at(edge, -edge), 10);
  assert.equal(at(-edge, edge), 30);
  assert.equal(at(edge, edge), 50);
  assert.equal(at(-edge, -edge), -1e6);
  assert.equal(at(edge, -0.5), 15);
  assert.equal(at(0.5, edge), 45);
}
assert.equal(sampleGridBilinear(slopeGrid, 5, 8, -1, 1), 5.5);
assert.equal(sampleGridBilinear(new Float32Array([8]), 1, 2, 1, 1), 8);

for (const [dx, dz] of [
  [1, 0],
  [0, 1],
  [-1, 1],
  [0.25, 0.25],
  [0, 0],
]) {
  const n = dx || dz ? 5 : 1;
  const zero = new Float32Array(n * n);
  const { normals } = compileBiomesAndSplatmap(
    testBridgeProfiles,
    plane(n, dx * 2, dz * 2),
    zero,
    zero,
    new Uint8Array(n * n),
    zero,
    zero,
    zero,
    n,
    2,
    0,
  );
  const len = Math.hypot(dx, 1, dz);
  for (let i = 0; i < n * n; i++) {
    assert.equal(normals[3 * i], Math.fround(-dx / len) || 0);
    assert.equal(normals[3 * i + 1], Math.fround(1 / len));
    assert.equal(normals[3 * i + 2], Math.fround(-dz / len) || 0);
    assert.equal(normals[3 * i + 1] < 0.78, 1 / len < 0.78, 'cliff decision');
  }
}

// Isolate splat quantization from the continuous soil model at the exact snow threshold.
const soil: {
  computeSoilDepth: typeof import('../../src/compiler/world/soilDepth').computeSoilDepth;
} = require('../../src/compiler/world/soilDepth');
const { computeSoilDepth } = soil;
const biomeCases = [
  ['ocean_floor', -2, 'temperate', 0, 'sand'],
  ['beach_sand', 1, 'temperate', 0, 'sand'],
  ['temperate_grass', 10, 'temperate', 0, 'grass'],
  ['temperate_forest', 10, 'temperate', 1, 'grass'],
  ['alpine_rock', 10, 'temperate', 0, 'rock'],
  ['snow_peak', 150, 'temperate', 0, 'snow'],
  ['tundra', 10, 'tundra', 0, 'grass'],
  ['desert_sand', 10, 'arid', 0, 'sand'],
  ['savanna', 10, 'arid', 1, 'grass'],
  ['tropical_rainforest', 10, 'tropical', 1, 'grass'],
  ['volcanic_basalt', 10, 'volcanic', 0, 'rock'],
  ['riverbed', 10, 'temperate', 0, 'sand'],
] as const;
assert.deepEqual(
  biomeCases.map(([id]) => id),
  testBiomes,
);
const scalar = (value: number) => new Float32Array([value]);
try {
  for (const [depth, r, g, snowRock, snow] of [
    [0.21, 69, 185, 60, 194],
    [0.22, 62, 192, 53, 201],
    [0.23, 55, 199, 48, 206],
  ]) {
    const expected = {
      rock: [255, 0, 0, 0],
      sand: [r, 0, 0, 255 - r],
      grass: [r, 0, g, 1],
      snow: [snowRock, snow, 0, 1],
    };
    for (const [id, h, climate, moist, kind] of biomeCases) {
      soil.computeSoilDepth = () => (id === 'alpine_rock' ? 0 : depth);
      const result = compileBiomesAndSplatmap(
        testBridgeProfiles,
        scalar(h),
        scalar(0.5),
        scalar(moist),
        new Uint8Array([testClimates.indexOf(climate)]),
        scalar(id === 'riverbed' ? 1 : 0),
        scalar(0),
        scalar(0),
        1,
        1,
        0,
      );
      assert.equal(testBiomes[result.biomes[0]!], id);
      assert.deepEqual([...result.splatmap], expected[kind], id);
    }
  }
} finally {
  soil.computeSoilDepth = computeSoilDepth;
}

// Village zoning cleanliness, horizon chunk containment & non-integer lattice / edge-walk / spatial-bin review checks.
{
  const assertZoningClean = (prod: WorldProduct, label: string) => {
    const lu = fullLandUse(prod.landUse);
    for (const inst of prod.scatters) {
      const [wx, , wz] = inst.position,
        rad = scatterPropRadius(testGrowth, inst.asset);
      assert.equal(isVillageOrBuildingLandUse(lu.sample(wx, wz)), false, label);
      for (const s of prod.settlements)
        for (const p of s.placements) assert.ok(distToPlacementBox(p, wx, wz) >= rad + 0.5, label);
    }
  };
  for (const file of ['plaza_ring', 'crossroads', 'main_street']) {
    const prod = district(file),
      lu = fullLandUse(prod.landUse);
    assertZoningClean(prod, file);
    const { step, n } = worldLod0ColumnGrid(prod.heightfield),
      sc = ensureChunkColumnScratch(null, n * n);
    const { size, chunkSize: cs, chunksPerAxis } = prod.heightfield,
      half = size * 0.5;
    let yardFlora = 0;
    for (let cz = 0; cz < chunksPerAxis; cz += 1)
      for (let cx = 0; cx < chunksPerAxis; cx += 1) {
        const [ox, oz] = [-half + cx * cs, -half + cz * cs];
        if (
          !prod.settlements.some(
            (s) =>
              Math.hypot(s.at[0] - (ox + cs * 0.5), s.at[1] - (oz + cs * 0.5)) <= s.safeZone + cs,
          )
        )
          continue;
        fillChunkColumnScratch(prod, ox, oz, step, n, sc);
        const flora = buildChunkFloraMesh(prod, sc, ox, oz, step, n, 1);
        if (!flora) continue;
        for (let i = 0; i < flora.positions.length; i += 3) {
          const fx = flora.positions[i]!,
            fz = flora.positions[i + 2]!,
            cellLu = lu.sample(fx, fz);
          assert.equal(isFloraHardExcludedLandUse(cellLu), false);
          if (cellLu === 'village_yard') yardFlora++;
          for (const s of prod.settlements)
            for (const pl of s.placements)
              if (pl.doorThreshold)
                assert.ok(Math.hypot(fx - pl.doorThreshold[0], fz - pl.doorThreshold[1]) >= 1.25);
        }
      }
    assert.ok(yardFlora > 0, file);
    const { doc, bin } = parseGlb(buildWorldHorizonGlb(prod)),
      mesh = decodePrimitive(doc, bin, doc.nodes.find((nd) => nd.mesh === 0) ?? { mesh: 0 }, 0);
    const orig = -size * 0.5,
      eps = Math.max(1e-3 * cs, 0.1);
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const pts = [0, 1, 2].map(
        (k) =>
          [
            mesh.positions[mesh.indices[t + k]! * 3]!,
            mesh.positions[mesh.indices[t + k]! * 3 + 2]!,
          ] as const,
      );
      const cx = Math.floor(((pts[0]![0] + pts[1]![0] + pts[2]![0]) / 3 - orig) / cs),
        cz = Math.floor(((pts[0]![1] + pts[1]![1] + pts[2]![1]) / 3 - orig) / cs);
      assert.ok(
        pts.every(
          ([x, z]) =>
            x >= orig + cx * cs - eps &&
            x <= orig + (cx + 1) * cs + eps &&
            z >= orig + cz * cs - eps &&
            z <= orig + (cz + 1) * cs + eps,
        ),
      );
    }
  }
  assertZoningClean(
    compileTestWorld(
      parseWorldSource(
        `ashfox 1\nworld zoning_noavoid {\n${VILLAGE_TREE_IMPORTS}\n  import "../structures/tavern.ashfox" as tavern;\n  terrain { size = 128u; chunk_size = 64u; seed = 7; sea_level = 0; ocean_floor = -16; hydrology { rivers = 0; lakes = false; } }\n  region slope_hills { landform = continent; at = (0, 0); radius = 64; elevation = 24; climate = temperate; blend = 12; ruggedness = 0.25; }\n  settlement test_hamlet { at = (0, 0); plan = plaza_ring; center = well; buildings { tavern as inn; } }\n  scatter unguarded { asset = orchard_tree; biome = any; density = 0.8; min_spacing = 4; avoid = [water]; }\n}`,
        'noavoid.ashfox',
      ),
      villageFiles,
    ),
    'noavoid',
  );

  const st = compileStructureUnits(
    testStructureCatalog,
    'hall.ashfox',
    new Map([
      [
        'hall.ashfox',
        parseStructureSource(
          'ashfox 1\nstructure hall { size = (9b, 6b, 9b); palette { oak = oak_planks; } floor ground { at = 0b; height = 4b; room main { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = scifi; } architecture { molding = strip_light; strip_light_color = "#0077ff"; } } } } }',
          'hall.ashfox',
        ),
      ],
    ]),
    {},
    (_, p) => p,
  );
  const w = compileWithStdLook(
    parseWorldSource(
      'ashfox 1\nworld review_fixture { import "./hall.ashfox" as hall; terrain { size = 128.5u; chunk_size = 64.25u; sea_level = 0; seed = 21; hydrology { rivers = 0; lakes = false; } } region land { landform = continent; at = (0, 0); radius = 59; elevation = 46; climate = temperate; } settlement center { at = (0, 0); radius = 30; center = none; dressing = low; infill = false; buildings { use house : hall { facing = south; } } } }',
      'review_fixture.ashfox',
    ),
    {
      file: 'review_fixture.ashfox',
      structures: new Map([
        ['hall', { id: 'hall', emissiveAliases: {}, grid: st.grid, size: st.grid.size }],
      ]),
    },
  );
  const s = w.settlements[0]!,
    pl = s.placements[0]!,
    cw = 64.25 / 64;
  assert.ok(s.village?.parcels?.some((p) => p.occupiedBy === pl.alias));
  assert.deepEqual([pl.position[0], pl.position[2]], [-11.5 * cw, 0.5 * cw]);
  assert.ok(
    st.playableMeta.lights.some((l) => l.color === '#0077ff') &&
      w.worldState.interiorLights?.some((l) => l.color === '#0077ff'),
  );

  const edgeW = compileWithStdLook(
    parseWorldSource(
      'ashfox 1\nworld edge_world { terrain { size = 195u; chunk_size = 65u; sea_level = 0; seed = 21; } region land { landform = continent; at = (-72, 0); radius = 60; elevation = 46; climate = temperate; } }',
      'edge_world.ashfox',
    ),
  );
  const walk = createVillageWalk(edgeW, {
    name: 'terrain_edge',
    at: [-94, 0],
    radius: 5,
    safeZone: 6,
    padElevation: 20,
    placements: [],
  });
  const edge = walk.cellAt(-94, 0),
    [ex, ey, ez] = walk.pointOf(edge);
  assert.ok(
    edge >= 0 &&
      Number.isInteger(edge) &&
      Number.isFinite(ey) &&
      walk.cellAt(ex, ez) === edge &&
      walk.cellAt(-93, 0) === edge + 1,
  );

  const add = WorldSpatialBins.prototype.add;
  const watch = mock.method(
    WorldSpatialBins.prototype,
    'add',
    function (this: WorldSpatialBins<unknown>, b: WorldXzBounds, v: unknown) {
      const half = w.heightfield.size / 2;
      assert.ok(b.minX >= -half && b.minZ >= -half && b.maxX <= half && b.maxZ <= half);
      add.call(this, b, v);
    },
  );
  try {
    const mask = buildWorldLandUseMask({
      ...w.heightfield,
      settlements: [{ ...s, safeZone: 1_000_000 }],
    });
    assert.ok(
      watch.mock.callCount() > 0 &&
        mask.cells.length === w.heightfield.gridSize ** 2 &&
        fullLandUse(mask).sample(pl.position[0], pl.position[2]) === 'building_footprint',
    );
  } finally {
    watch.mock.restore();
  }
}
