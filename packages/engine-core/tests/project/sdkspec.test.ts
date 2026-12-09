import assert from 'node:assert/strict';
import {
  DEFAULT_WETNESS_STATE,
  WATER_OPTICAL_PRESETS,
  WETNESS_TUNING,
  WETNESS_UNIFORMS,
  WORLD_ATMO_TUNING as SPEC_ATMO,
  WORLD_WATER_TUNING as SPEC_WATER,
  normalizeWetnessState,
  stepWetnessState,
  type AshfoxWetnessState,
} from '../../../../library/sdk/spec';
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING } from '../../src/settings';

// 1. engine-core settings are hard-cut re-exports of the spec SSOT.
assert.equal(WORLD_ATMO_TUNING, SPEC_ATMO);
assert.equal(WORLD_WATER_TUNING, SPEC_WATER);
assert.ok(Object.isFrozen(SPEC_ATMO) && Object.isFrozen(SPEC_ATMO.fallbackAmbientRgb));
assert.ok(Object.isFrozen(SPEC_WATER.underwaterExtinction));

// 2. Water optical presets obey linear Beer-Lambert and Fresnel invariants.
const presets = Object.values(WATER_OPTICAL_PRESETS);
assert.deepEqual(Object.keys(WATER_OPTICAL_PRESETS).sort(), [
  'alpine_stream',
  'coastal_shallow',
  'deep_ocean',
  'temperate_river',
]);
const transmit = (sigma: number, depth: number): number => Math.exp(-sigma * depth);
const meanSigma = (id: keyof typeof WATER_OPTICAL_PRESETS): number =>
  WATER_OPTICAL_PRESETS[id].extinctionPerMeter.reduce((sum, s) => sum + s, 0) / 3;
for (const preset of presets) {
  assert.equal(WATER_OPTICAL_PRESETS[preset.id], preset);
  assert.ok(Object.isFrozen(preset) && Object.isFrozen(preset.extinctionPerMeter));
  assert.equal(preset.fresnelF0, 0.02);
  assert.equal(preset.fresnelF0, SPEC_WATER.fresnelF0);
  assert.equal(preset.fresnelMax, 0.96);
  assert.equal(preset.minSurfaceAlpha, 0.06);
  assert.ok(preset.ggxRoughness > 0 && preset.ggxRoughness < 0.2);
  assert.ok(preset.toksvigDistMeters > 0 && preset.toksvigRoughnessGain > 0);
  const [sr, sg, sb] = preset.extinctionPerMeter;
  // Red is always absorbed fastest by water itself.
  assert.ok(sr > sg && sr > sb, `${preset.id}: red extinction must dominate`);
  for (const sigma of preset.extinctionPerMeter) {
    assert.ok(sigma > 0 && sigma < 2);
    assert.equal(transmit(sigma, 0), 1);
    // Beer-Lambert is multiplicative over depth: T(a + b) = T(a) * T(b).
    assert.ok(Math.abs(transmit(sigma, 3) - transmit(sigma, 1) * transmit(sigma, 2)) < 1e-12);
    assert.ok(transmit(sigma, 4) < transmit(sigma, 2));
  }
  const [r, g, b] = preset.scatterAlbedo;
  assert.ok(
    [r, g, b].every((c) => c > 0 && c < 0.1),
    `${preset.id}: scatter must be dim linear`,
  );
  const cyan = Math.abs(g - b) < 0.25 * Math.max(g, b) && r < 0.5 * Math.min(g, b);
  assert.ok(!cyan, `${preset.id}: scatter must not collapse to cyan`);
}
assert.ok(meanSigma('alpine_stream') < meanSigma('temperate_river'));
assert.ok(meanSigma('deep_ocean') < meanSigma('coastal_shallow'));
const [, , oceanBlue] = WATER_OPTICAL_PRESETS.deep_ocean.extinctionPerMeter;
assert.ok(oceanBlue === Math.min(...WATER_OPTICAL_PRESETS.deep_ocean.extinctionPerMeter));

// 3. Wetness accumulation, puddle lag and drying physics.
const simulate = (state: AshfoxWetnessState, rain: number, seconds: number, dt = 0.5) => {
  let next = state;
  for (let t = 0; t < seconds; t += dt) next = stepWetnessState(next, rain, dt);
  return next;
};
assert.deepEqual(stepWetnessState(DEFAULT_WETNESS_STATE, 1, 0), DEFAULT_WETNESS_STATE);
assert.deepEqual(stepWetnessState(DEFAULT_WETNESS_STATE, 1, Number.NaN), DEFAULT_WETNESS_STATE);
assert.deepEqual(simulate(DEFAULT_WETNESS_STATE, 0, 30), DEFAULT_WETNESS_STATE);
const early = simulate(DEFAULT_WETNESS_STATE, 1, 10);
assert.ok(early.rainIntensity > 0.9 && early.surfaceWetness > 0.2);
assert.ok(early.puddleCoverage < early.surfaceWetness * 0.1, 'puddles lag surface wetness');
const soaked = simulate(DEFAULT_WETNESS_STATE, 1, 600);
assert.ok(soaked.surfaceWetness > 0.99);
assert.ok(Math.abs(soaked.puddleCoverage - WETNESS_TUNING.puddleMaxCoverage) < 0.01);
assert.ok(stepWetnessState(early, 1, 1).surfaceWetness > early.surfaceWetness, 'monotone wetting');
const dried = simulate(soaked, 0, 60);
assert.ok(dried.rainIntensity < 0.001);
assert.ok(
  dried.surfaceWetness < soaked.surfaceWetness && dried.surfaceWetness > 0.4,
  'slow drying',
);
const surfaceLoss = soaked.surfaceWetness - dried.surfaceWetness;
const puddleLoss = soaked.puddleCoverage - dried.puddleCoverage;
assert.ok(
  puddleLoss / soaked.puddleCoverage < surfaceLoss / soaked.surfaceWetness,
  'puddles drain slowest',
);
// Frame-rate independence for a constant target.
const coarse = simulate(soaked, 0, 40, 2);
const fine = simulate(soaked, 0, 40, 0.25);
assert.ok(Math.abs(coarse.surfaceWetness - fine.surfaceWetness) < 0.02);
assert.deepEqual(stepWetnessState(early, 0.6, 0.5), stepWetnessState(early, 0.6, 0.5));
assert.ok(Object.isFrozen(stepWetnessState(early, 0.6, 0.5)));

// 4. Normalization clamps and rejects invalid input.
const normalized = normalizeWetnessState({
  rainIntensity: 4,
  surfaceWetness: -1,
  puddleCoverage: Number.POSITIVE_INFINITY,
  reflectionTier: 'ssr',
});
assert.deepEqual(normalized, {
  rainIntensity: 1,
  surfaceWetness: 0,
  puddleCoverage: 0,
  reflectionTier: 'ssr',
});
const invalidTier = { reflectionTier: 'raytraced' } as unknown as Partial<AshfoxWetnessState>;
assert.equal(normalizeWetnessState(invalidTier, normalized).reflectionTier, 'ssr');
assert.deepEqual(
  Object.values(WETNESS_UNIFORMS).filter((n) => !n.startsWith('uAshfox')),
  [],
);
