import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generatePhysicalFields } from '../../src/compiler/world/fields';
import { hasHighReliefRegion } from '../../src/compiler/world/relief';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { WORLD_CLIMATES } from '../../src/project/world/contract';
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
  const climate = WORLD_CLIMATES[i % WORLD_CLIMATES.length]!;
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

const source = parseWorldSource(maxGridWorld(WORLD_MAX_REGIONS), 'probe.ashfox');
assert.equal(source.regions.length, WORLD_MAX_REGIONS);

// Digests match the unbounded parser: accepted worlds keep their exact fields.
const fields = generatePhysicalFields(source, hasHighReliefRegion(source.regions));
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
  const physical = generatePhysicalFields(world, highRelief);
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

console.log('world regions: count limit, max-grid fields and compile determinism ok');
