import assert from 'node:assert/strict';
import {
  ART_DIRECTION_AREA_MASKS,
  ART_DIRECTION_VECTORS,
  DEFAULT_ART_DIRECTION_CONTRACT,
  artDirectionAreaMaskAt,
  atmosphereOpticalDepth,
  linearLuminance,
  readArtDirectionContract,
  serializeArtDirectionContract,
  srgbToLinear,
  validateArtDirectionMaterial,
} from '../../../../packages/library/sdk/spec/artDirection.ts';

// 1. Canonical contract round-trip and exact wire expectations for TS and Rust consumers.
const wire = serializeArtDirectionContract(ART_DIRECTION_VECTORS.canonical);
const parsed = readArtDirectionContract(JSON.parse(wire));
assert.equal(serializeArtDirectionContract(parsed), wire);
const exp = ART_DIRECTION_VECTORS.expectedWire;
assert.ok(Math.abs(srgbToLinear(128 / 255) - exp.srgb128Linear) < 1e-12);
assert.equal(srgbToLinear(0), 0);
assert.equal(srgbToLinear(1), 1);
assert.equal(parsed.stages.noon.exposureEv100, exp.noonExposureEv100);
assert.equal(parsed.stages.noon.sunLux, exp.noonSunLux);
assert.equal(parsed.atmosphere.clearAirM, exp.clearAirM);
assert.equal(atmosphereOpticalDepth(parsed.atmosphere, 35, 10), exp.opticalDepth35m);
assert.ok(
  Math.abs(atmosphereOpticalDepth(parsed.atmosphere, 135, 10) - exp.opticalDepth135mAt10m) < 1e-12,
);

// 2. Deterministic 70/20/10 area masks and ordered linear luminance bands.
const counts = { primary: 0, secondary: 0, accent: 0 };
for (let y = 0; y < ART_DIRECTION_AREA_MASKS.tileSpan; y += 1) {
  for (let x = 0; x < ART_DIRECTION_AREA_MASKS.tileSpan; x += 1)
    counts[artDirectionAreaMaskAt(x, y)] += 1;
}
assert.deepEqual(counts, exp.maskCounts100);
assert.ok(linearLuminance([0.1, 0.1, 0.1]) < linearLuminance([0.4, 0.4, 0.4]));

// 3. Valid boundary, mixed metal, wet/dry, and independent alpha/emission/optical materials.
for (const mat of ART_DIRECTION_VECTORS.materials) {
  assert.equal(validateArtDirectionMaterial(mat).id, mat.id);
}

// 4. Fail-closed negative cases: nonfinite, ambiguous unit, unknown ID, inverted band, missing field, bounds, air.
const base = JSON.parse(wire);
const clone = () => structuredClone(base);
const invalidContracts: readonly [string, (d: typeof base) => void, RegExp][] = [
  ['missing required field', (d) => void delete d.atmosphere, /missing required field/],
  ['ambiguous unit', (d) => void (d.units.sunLux = 'intensity'), /units\.sunLux mismatch/],
  [
    'nonfinite exposure',
    (d) => void (d.stages.noon.exposureEv100 = Number.NaN),
    /not a valid finite/,
  ],
  ['inverted band', (d) => void (d.luminanceBands.terrain = { min: 0.3, max: 0.2 }), /inverted/],
  ['overlapping band', (d) => void (d.luminanceBands.roads.min = 0.2), /inverted or overlaps/],
  ['tolerance below 8%', (d) => void (d.luminanceTolerance = 0.05), /luminanceTolerance/],
  ['area sum drift', (d) => void (d.areaMasks.accent = 0.15), /sum to 1/],
  ['clear air < 35m', (d) => void (d.atmosphere.clearAirM = 20), /clearAirM/],
  ['layer gap', (d) => void (d.atmosphere.layers[1].baseHeightM = 100), /vertical gap/],
  ['unknown material id', (d) => void (d.palette[0].id = 'mystery_clay'), /unknown material id/],
  ['dry nonmetal coat', (d) => void (d.palette[0].coat = 0.1), /coat must be 0/],
  [
    'dry albedo too low',
    (d) => void (d.palette[0].albedoLinear = [0.02, 0.1, 0.1]),
    /albedoLinear/,
  ],
  [
    'dry albedo too high',
    (d) => void (d.palette[12].albedoLinear = [0.7, 0.5, 0.4]),
    /albedoLinear/,
  ],
  ['dry roughness too low', (d) => void (d.palette[3].roughness = 0.5), /roughness/],
  ['dry roughness too high', (d) => void (d.palette[3].roughness = 0.99), /roughness/],
  ['unknown field', (d) => void (d.extra = 1), /unknown field/],
];
for (const [name, mutate, pattern] of invalidContracts) {
  const doc = clone();
  mutate(doc);
  assert.throws(() => readArtDirectionContract(doc), pattern, name);
}
assert.throws(
  () =>
    validateArtDirectionMaterial({
      ...DEFAULT_ART_DIRECTION_CONTRACT.palette[15],
      metallic: 0.5,
      albedoLinear: [0.9, 0.9, 0.9],
      coat: 0.2,
      surfaceState: 'dry',
    }),
  /coat must be 0/,
);
assert.throws(() => srgbToLinear(Number.POSITIVE_INFINITY), /srgb/);
console.log(
  `artdirection: contract, wire vectors and ${invalidContracts.length + 2} negative cases ok`,
);
