import assert from 'node:assert/strict';
import {
  ART_DIRECTION_AREA_MASKS,
  ART_DIRECTION_MATERIAL_IDS,
  ART_DIRECTION_MICRO_RELIEF,
  ART_DIRECTION_VECTORS,
  DEFAULT_ART_DIRECTION_CONTRACT,
  artDirectionAreaMaskAt,
  evaluateAtmosphereSegment,
  evaluateContactVisibility,
  evaluateSurfaceResponse,
  getArtDirectionMaterial,
  getArtDirectionMicroRelief,
  linearLuminance,
  readArtDirectionContract,
  serializeArtDirectionContract,
  srgbToLinear,
  validateArtDirectionMaterial,
} from '../../../../packages/library/sdk/spec/artDirection.ts';

// 1. Canonical round-trip, 40 m continuity, height integrals, contact, moisture and chromaticity.
const wire = serializeArtDirectionContract(ART_DIRECTION_VECTORS.canonical);
const p = readArtDirectionContract(JSON.parse(wire));
const exp = ART_DIRECTION_VECTORS.expectedWire;
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < exp.tolerances.float);
const seg = (d: number, h0: number, h1 = h0, mu = 1) =>
  evaluateAtmosphereSegment(p.atmosphere, d, h0, h1, mu);
assert.equal(serializeArtDirectionContract(p), wire);
near(srgbToLinear(128 / 255), exp.srgb128Linear);
assert.ok(srgbToLinear(0) === 0 && srgbToLinear(1) === 1);
assert.ok(
  p.stages.noon.exposureEv100 === exp.noonExposureEv100 && p.stages.noon.sunLux === exp.noonSunLux,
);
const [a39, a40, a401, bk] = [seg(39.99, 10), seg(40, 10), seg(40.01, 10), seg(40.01, 10, 10, -1)];
assert.ok(
  p.atmosphere.clearAirM === exp.clearAirM && a39.opticalDepth === 0 && a40.opticalDepth === 0,
);
assert.ok(a40.inScatterWeight === 0 && a401.inScatterWeight > bk.inScatterWeight);
for (const r of `40.01,10,10,${exp.opticalDepth40_01mAt10m};140,10,10,${exp.opticalDepth140mAt10m};140,70,70,${exp.opticalDepth140mAt70m};140,200,200,${exp.opticalDepth140mAt200m};140,500,500,0;200,0,160,${exp.opticalDepthSlant0To160At200m}`.split(
  ';',
)) {
  const [d, h0, h1, want] = r.split(',').map(Number);
  near(seg(d!, h0!, h1!).opticalDepth, want!);
}
const clear = { clearAirM: 40, mediaKind: 'clear' as const, layers: [] };
near(evaluateAtmosphereSegment(clear, 200, 10).opticalDepth, 0);
for (const r of `0,1,${p.contact.minVisibility};40,1,${exp.contactMid};80,1,1;0,0.1,1`.split(';')) {
  const [d, s, w] = r.split(',').map(Number);
  near(evaluateContactVisibility(p.contact, d!, s!), w!);
}
const stone = p.palette[11]!;
const dry = evaluateSurfaceResponse(p.moisture, stone, 1, p.moisture.shelterDryCutoff);
const wet = evaluateSurfaceResponse(p.moisture, stone, 1, 1);
assert.ok(dry.effectiveWetness === 0 && dry.coat === 0 && dry.roughness === stone.roughness);
wet.albedoLinear.forEach((c, i) => near(c, exp.wetWallStoneAlbedo[i]!));
assert.ok(Math.abs(wet.roughness - exp.wetWallStoneRoughness) < exp.tolerances.float);
assert.ok(Math.abs(wet.coat - p.moisture.wetCoatMax) < exp.tolerances.float);

// 2. 70/20/10 10x10 histogram, chromaticity ratios and material boundaries.
const counts = { primary: 0, secondary: 0, accent: 0 };
for (let y = 0; y < ART_DIRECTION_AREA_MASKS.tileSpan; y += 1)
  for (let x = 0; x < ART_DIRECTION_AREA_MASKS.tileSpan; x += 1)
    counts[artDirectionAreaMaskAt(x, y)] += 1;
assert.deepEqual(counts, exp.maskCounts100);
assert.ok(linearLuminance([0.1, 0.1, 0.1]) < linearLuminance([0.4, 0.4, 0.4]));
assert.deepEqual(p.stages.dawn.directSpectralRatio, [1, 0.72, 0.46]);
for (const mat of ART_DIRECTION_VECTORS.materials)
  assert.equal(validateArtDirectionMaterial(mat).id, mat.id);

// 3. Fail-closed negative cases: 10/20/70, sub-40 m air, missing/nonfinite fields and bounds.
const base = JSON.parse(wire);
const bad: readonly [(d: typeof base) => void, RegExp][] = [
  [(d) => void delete d.atmosphere, /missing required field/],
  [(d) => void delete d.contact, /missing required field/],
  [(d) => void (d.units.sunLux = 'intensity'), /units\.sunLux mismatch/],
  [(d) => void (d.stages.noon.exposureEv100 = Number.NaN), /not a valid finite/],
  [(d) => void (d.luminanceBands.terrain = { min: 0.3, max: 0.2 }), /inverted/],
  [(d) => void (d.luminanceBands.roads.min = 0.2), /inverted or overlaps/],
  [(d) => void (d.luminanceTolerance = 0.05), /luminanceTolerance/],
  [(d) => void Object.assign(d.areaMasks, { primary: 0.1, accent: 0.7 }), /areaMasks\.primary/],
  [(d) => void (d.atmosphere.clearAirM = 35), /clearAirM/],
  [(d) => void (d.atmosphere.mediaKind = 'clear'), /must be empty/],
  [(d) => void (d.atmosphere.layers[1].baseHeightM = 100), /vertical gap/],
  [(d) => void (d.stages.noon.skySpectralRatio = [1, 1, 1]), /skySpectralRatio/],
  [(d) => void (d.palette[0].id = 'mystery_clay'), /unknown material id/],
  [(d) => void (d.palette[0].coat = 0.1), /coat must be 0/],
  [(d) => void (d.palette[0].albedoLinear = [0.02, 0.1, 0.1]), /albedoLinear/],
  [(d) => void (d.palette[12].albedoLinear = [0.7, 0.5, 0.4]), /albedoLinear/],
  [(d) => void (d.palette[3].roughness = 0.5), /roughness/],
  [(d) => void (d.palette[3].roughness = 0.99), /roughness/],
  [(d) => void (d.extra = 1), /unknown field/],
];
for (const [mutate, pattern] of bad) {
  const doc = structuredClone(base);
  mutate(doc);
  assert.throws(() => readArtDirectionContract(doc), pattern);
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
// Bake-only micro-relief profiles cover every canonical ID without altering wire bytes.
const mr = ART_DIRECTION_MICRO_RELIEF;
assert.deepEqual(Object.keys(mr).sort(), [...ART_DIRECTION_MATERIAL_IDS].sort());
assert.ok(!('microRelief' in p) && !wire.includes('microRelief') && !wire.includes('rmsHeightM'));
for (const id of ['glass_clear', 'water_surface', 'foliage_canopy'] as const)
  assert.deepEqual(Object.values(getArtDirectionMicroRelief(id)), [0, 0, 0, 0, 'none']);
assert.ok(mr.wall_timber.freqVCyclesPerM > mr.wall_timber.freqUCyclesPerM);
assert.throws(() => getArtDirectionMaterial('unknown_mat'), /unknown material id/);
assert.throws(() => getArtDirectionMicroRelief('unknown_mat'), /unknown material id/);
console.log(`artdirection: contract, wire vectors and ${bad.length + 2} negative cases ok`);
