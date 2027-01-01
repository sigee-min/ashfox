import * as THREE from 'three';
import { type PlanetProfile, type AtmoTuningSpec } from '../../spec/atmo';
import { type ResolvedCamera } from '../../spec/camera';
import { type WorldAtmosphereWire } from '../../spec/lookWire';
import {
  computeWorldStageParams,
  resolveWorldAtmoStage,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import { type AshfoxWorldStateMeta, type AshfoxWorldTimeStage } from './worldTypes';
import type { createLampHazeUniforms } from './lampHaze';

const uVal = <T>(value: T): { value: T } => ({ value });

// Four vec4 rows shared by the sky bake, the visible disc and cloud illumination.
export const planetUniform = (p: PlanetProfile) =>
  new Float32Array([
    p.radiusKm,
    p.atmosphereRadiusKm,
    p.sunRadiusRad,
    p.refractionRad,
    ...p.rayleighPerKm,
    p.rayleighHeightKm,
    p.mieScatteringPerKm,
    p.mieExtinctionPerKm,
    p.mieHeightKm,
    p.ozoneHalfWidthKm,
    ...p.ozoneAbsorptionPerKm,
    p.ozonePeakKm,
  ]);

interface SkyLutInputs {
  readonly uPlanet: { value: Float32Array };
  readonly uSunDir: { value: THREE.Vector3 };
  readonly uSunColor: { value: THREE.Color };
  readonly uZenith: { value: THREE.Color };
  readonly uHorizon: { value: THREE.Color };
  readonly uMieHalo: { value: number };
  readonly uAlpenglow: { value: number };
}
function copySkyInputs(inputs: SkyLutInputs, source: SkyLutInputs): void {
  inputs.uPlanet.value = source.uPlanet.value;
  inputs.uSunDir.value.copy(source.uSunDir.value);
  inputs.uSunColor.value.copy(source.uSunColor.value);
  inputs.uZenith.value.copy(source.uZenith.value);
  inputs.uHorizon.value.copy(source.uHorizon.value);
  inputs.uMieHalo.value = source.uMieHalo.value;
  inputs.uAlpenglow.value = source.uAlpenglow.value;
}

const SKY_ZENITH_SCALE = 0.94;
const SKY_GROUND_SCALE = 0.42;
const DAY_AMBIENT_CHROMATICITY_MIX = 0.55;
const colorLuma = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const normalizeByLuma = (c: THREE.Color, weight = 1): THREE.Color => {
  if (weight <= 0) return c;
  const l = colorLuma(c);
  if (l <= 1e-4) return c;
  if (weight === 1) return c.setRGB(c.r / l, c.g / l, c.b / l);
  return c.multiplyScalar(1 + (1 / l - 1) * weight);
};
const applyAmbientChromaticity = (
  target: THREE.Color,
  ambientRgb: readonly [number, number, number],
  defaultAmbientRgb: readonly [number, number, number],
  weight: number,
): THREE.Color => {
  if (weight <= 0) return target;
  const [ar, ag, ab] = ambientRgb;
  const [dr, dg, db] = defaultAmbientRgb;
  const ambL = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
  const defL = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
  if (!(ambL > 1e-4) || !(defL > 1e-4)) return target;
  const scale = (a: number, d: number): number =>
    1 + (Math.max(0, a / ambL) / Math.max(d / defL, 1e-4) - 1) * weight;
  return target.setRGB(
    target.r * scale(ar, dr),
    target.g * scale(ag, dg),
    target.b * scale(ab, db),
  );
};

const updateStageHemiAndSun = (
  lamps: ReturnType<typeof createLampHazeUniforms>,
  hemi: SkyBounce,
  skyZenith: THREE.Color,
  hazeTint: THREE.Color,
  skyBounceColor: THREE.Color,
  neutralFill: THREE.Color,
  fillColor: THREE.Color,
  resolved: ResolvedWorldAtmoStage,
  p: ReturnType<typeof computeWorldStageParams>,
  tuning: AtmoTuningSpec,
): void => {
  const skyRayleighWeight = p.sun.daylight * (1 - p.rainHaze * 0.85) * 0.72;
  hemi.color
    .copy(skyZenith)
    .lerp(skyBounceColor, tuning.hemiSkyBounceMix)
    .lerp(fillColor.setRGB(...resolved.planet.skyRgb), skyRayleighWeight);
  applyAmbientChromaticity(
    hemi.color,
    resolved.ambientRgb,
    tuning.fallbackAmbientRgb,
    p.sun.daylight * (1 - p.rainHaze) * (1 - resolved.emission) * DAY_AMBIENT_CHROMATICITY_MIX,
  );
  hemi.color.lerp(
    fillColor.setRGB(...resolved.ambientRgb),
    p.sun.daylight * p.rainHaze * DAY_AMBIENT_CHROMATICITY_MIX,
  );
  normalizeByLuma(hemi.color, p.sun.daylight);
  hemi.groundColor
    .copy(lamps.uAshfoxRoomAlbedo.value)
    .lerp(
      fillColor.copy(hazeTint).multiplyScalar(SKY_GROUND_SCALE),
      tuning.hemiGroundFogMix * (1 - p.sun.daylight * (1 - p.rainHaze)),
    )
    .lerp(
      fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
      p.sun.daylight * tuning.hemiGroundDayMix,
    );
  if (p.nightWeight > 0) {
    hemi.color.lerp(normalizeByLuma(skyBounceColor.clone()), p.nightWeight);
    hemi.groundColor.lerp(lamps.uAshfoxRoomAlbedo.value, p.nightWeight);
  }
  normalizeByLuma(hemi.color);
  hemi.intensity = p.hemiIntensity;
  lamps.uAshfoxRoomSky.value.copy(hemi.color).multiplyScalar(hemi.intensity);
};

interface WorldAtmoMeta {
  readonly seaLevel?: number;
  readonly atmosphere?: WorldAtmosphereWire;
  readonly cameraSpawn?: { readonly camera?: ResolvedCamera };
  readonly worldState?: AshfoxWorldStateMeta;
}
const resolveStageLook = (
  meta: WorldAtmoMeta | undefined,
  tuning: AtmoTuningSpec,
  plain?: AshfoxWorldTimeStage,
  weatherMult = 1,
) => {
  const state = meta?.worldState;
  const key = plain ?? state?.timeStages.find((k) => k.stage === state.defaultStage);
  if (!key && state?.timeStages.length)
    throw new RangeError('Unknown time key ' + state.defaultStage);
  const resolved = resolveWorldAtmoStage(key, tuning, meta?.atmosphere);
  const p = computeWorldStageParams(resolved, weatherMult, tuning);
  const tintedSun = new THREE.Color(p.sun.sunHex);
  // Only the direct beam has already traversed the atmosphere. The sky
  // integrates its own optical depth from a neutral incident spectrum.
  normalizeByLuma(tintedSun);
  const zenith = new THREE.Color(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE);
  const sky: SkyLutInputs = {
    uPlanet: uVal(planetUniform(resolved.planet)),
    uSunDir: uVal(new THREE.Vector3(...p.sun.sunDir).normalize()),
    uSunColor: uVal(new THREE.Color().setScalar(p.skySunScale)),
    uZenith: uVal(zenith.clone()),
    uHorizon: uVal(new THREE.Color(resolved.horizonColor)),
    uMieHalo: uVal(resolved.mieHalo),
    uAlpenglow: uVal(resolved.alpenglow),
  };
  if (p.nightWeight > 0) {
    const bounce = normalizeByLuma(new THREE.Color(...resolved.skyBounceRgb));
    sky.uZenith.value.lerp(
      new THREE.Color(...resolved.planet.nightZenith).multiply(bounce),
      p.nightWeight,
    );
    sky.uHorizon.value.lerp(
      new THREE.Color(...resolved.planet.nightHorizon).multiply(bounce),
      p.nightWeight,
    );
    if (resolved.sunElevationDeg < 0) {
      tintedSun.setRGB(...resolved.sunKeyRgb).multiply(new THREE.Color(...resolved.planet.moonRgb));
      normalizeByLuma(tintedSun);
    }
  }
  const mean = p.hemiIntensity / Math.PI;
  normalizeByLuma(sky.uZenith.value).multiplyScalar(mean);
  normalizeByLuma(sky.uHorizon.value).multiplyScalar(mean);
  return { meta, resolved, p, tintedSun, sky, zenith, weatherMult };
};

export interface SkyBounce {
  readonly color: THREE.Color;
  readonly groundColor: THREE.Color;
  intensity: number;
}

export { type SkyLutInputs, copySkyInputs, uVal, resolveStageLook, type WorldAtmoMeta };
export { SKY_GROUND_SCALE, normalizeByLuma, updateStageHemiAndSun };
