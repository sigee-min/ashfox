import * as THREE from 'three';
import { worldTimeJump } from '../../spec/timeStages';
import { STOCK_ART_TARGETS } from '../../spec/artDirection';
import { type PlanetProfile, type AtmoTuningSpec } from '../../spec/atmo';
import { type LookQualityTier } from '../../spec/look';
import { refreshWorldTransform, WorldFrameClock } from './worldFrame';
import { blendRainMistInto, clamp01, solarHorizonVisibility } from './worldAtmoMath';
import { type AshfoxWorldWaterEnv } from './worldTypes';
import { createWaterMedium } from './worldUnderwater';
import { createCloudVolumeUniforms, syncCloudVolumeUniforms } from './cloudVolume';
import type { createSkyDome } from './worldSkyCloud';
import { createLampHazeUniforms, syncLampHazeUniforms } from './lampHaze';
import { resolveStageLook, uVal } from './worldAtmoStage';

export type AshfoxAerialUniforms = NonNullable<AshfoxWorldWaterEnv['aerial']> &
  ReturnType<typeof createWaterMedium>;
export function createAerialUniforms(
  t: AtmoTuningSpec,
  medium = createWaterMedium(),
  clearAirM: number = STOCK_ART_TARGETS.clearAirMinM,
): AshfoxAerialUniforms {
  const sunDir = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  // No air until a stage is applied: the fog colour comes from that stage's sky table.
  const a: AshfoxAerialUniforms = {
    uAerialHorizonBase: uVal(new THREE.Vector3()),
    uAerialHorizonRayleigh: uVal(new THREE.Vector3()),
    uAerialHorizonMie: uVal(new THREE.Vector3()),
    uAerialUpperRayleigh: uVal(new THREE.Vector3()),
    uAerialSunDir: uVal(sunDir),
    uAerialFogDensity: uVal(0),
    uAerialHeightFalloff: uVal(t.defaultFogHeightFalloff),
    uAerialRefY: uVal(0),
    uAerialClearAirM: uVal(clearAirM),
    uAerialMistAltitude: uVal(0),
    uAerialMistDensity: uVal(0),
    uCameraSubterraneanFactor: uVal(0),
    ...medium,
  };
  return a;
}

const createSkyFrame = (
  dome: ReturnType<typeof createSkyDome>,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  lampHaze: ReturnType<typeof createLampHazeUniforms>,
  aerial: AshfoxAerialUniforms,
) => ({
  dome,
  deck: new THREE.Vector2(),
  cam: new THREE.Vector3(),
  local: new THREE.Vector3(),
  inv: new THREE.Matrix4(),
  cloudVol,
  lampHaze,
  aerial,
});
const applySkyFrameUniforms = (
  f: Readonly<ReturnType<typeof createSkyFrame>>,
  rain: number,
  daylight: number,
  delta = 0,
): void => {
  const prior = f.cloudVol.uCloudCamPos.value;
  const zone = (y: number) => Number(y >= f.deck.x) + Number(y >= f.deck.y);
  if (
    worldTimeJump(0, delta) ||
    prior.distanceToSquared(f.cam) > 64 ||
    zone(prior.y) !== zone(f.cam.y)
  )
    f.dome.advance(true);
  else if (delta > 0 || !prior.equals(f.cam)) f.dome.advance();
  const { sky } = f.dome;
  const skyParent = sky.parent;
  if (skyParent) {
    refreshWorldTransform(skyParent);
    f.local.copy(f.cam).applyMatrix4(f.inv.copy(skyParent.matrixWorld).invert());
  } else {
    f.local.copy(f.cam);
  }
  if (!sky.position.equals(f.local)) sky.position.copy(f.local);
  syncCloudVolumeUniforms(f.cloudVol, f.cam, rain);
  syncLampHazeUniforms(
    f.lampHaze,
    f.aerial.uAerialFogDensity.value,
    f.aerial.uAerialMistDensity.value,
    rain,
    daylight,
  );
};

const syncRainMistAerial = (
  aerial: AshfoxAerialUniforms,
  rainHaze: number,
  horizonDaylight: number,
): void => {
  if (rainHaze <= 0) return;
  const mistMix = rainHaze * (0.78 + 0.14 * (1 - horizonDaylight));
  blendRainMistInto(aerial.uAerialHorizonBase.value, mistMix);
  blendRainMistInto(aerial.uAerialHorizonRayleigh.value, mistMix);
  blendRainMistInto(aerial.uAerialUpperRayleigh.value, mistMix);
  aerial.uAerialHorizonMie.value.multiplyScalar(1 - 0.72 * rainHaze);
};

const syncSkyPrecomputed = (
  skyU: ReturnType<typeof createSkyUniforms>,
  planet: PlanetProfile,
  deck: THREE.Vector2,
): void => {
  const s = skyU.uSunDir.value;
  const storm = clamp01(skyU.uRainHaze.value);
  const cov0 = clamp01(skyU.uCloudCover.value);
  const effCover = cov0 + (Math.max(cov0, 0.88) - cov0) * storm;
  const baseAlt = Math.min(900, Math.max(90, skyU.uCloudAltitude.value));
  skyU.uHasClouds.value =
    effCover > 0.001 &&
    skyU.uCloudDensity.value * (1 + storm * 0.45) > 0.001 &&
    skyU.uCloudSteps.value > 0;
  const slabThick = 145 + (290 - 145) * effCover;
  deck.set(baseAlt, baseAlt + slabThick);
  skyU.uCloudSunVis.value.set(
    solarHorizonVisibility(planet, baseAlt, s.y),
    solarHorizonVisibility(planet, baseAlt + slabThick, s.y),
    Math.asin(THREE.MathUtils.clamp(s.y, -1, 1)),
  );
};

const syncAerialMeta = (
  aerial: AshfoxAerialUniforms,
  fogDensity: number,
  fogHeightFalloff: number,
  seaLevel: unknown,
  mistAlt: number,
  mistDensity: number,
  lampHaze: ReturnType<typeof createLampHazeUniforms>,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  rain: number,
  daylight: number,
  tier: LookQualityTier,
): void => {
  aerial.uAerialFogDensity.value = fogDensity;
  aerial.uAerialHeightFalloff.value = fogHeightFalloff;
  aerial.uAerialRefY.value = typeof seaLevel === 'number' ? seaLevel : 0;
  aerial.uAerialMistAltitude.value = mistAlt;
  aerial.uAerialMistDensity.value = mistDensity;
  syncLampHazeUniforms(lampHaze, fogDensity, mistDensity, rain, daylight);
  syncCloudVolumeUniforms(cloudVol, null, rain, tier);
};

const createSkyPrecomputedUniforms = () => ({
  uHasClouds: uVal(false),
  uSkyScale: uVal(1),
  uSkyMean: uVal(new THREE.Color()),
  uSkyLut: uVal<THREE.Texture | null>(null),
  uCloudSunVis: uVal(new THREE.Vector3()),
});
function createSkyUniforms(
  tuning: AtmoTuningSpec,
  cloudVolumeUniforms: ReturnType<typeof createCloudVolumeUniforms>,
  aerial: AshfoxAerialUniforms,
  medium: ReturnType<typeof createWaterMedium>,
) {
  return {
    ...resolveStageLook(undefined, tuning).sky,
    uHaze: uVal(new THREE.Color(tuning.fallbackFogColor)),
    uGround: uVal(new THREE.Color(tuning.hemiGroundCoolHex)),
    uDirectNormal: uVal(new THREE.Color(0)),
    uTime: new WorldFrameClock(),
    uCloudCover: uVal(tuning.defaultCloudCoverage),
    uCloudAltitude: uVal(tuning.defaultCloudAltitude),
    uCloudDensity: uVal(tuning.defaultCloudDensity),
    uCloudContrast: uVal(tuning.defaultCloudContrast),
    ...cloudVolumeUniforms,
    uRainHaze: uVal(0),
    uAerialFogDensity: uVal(tuning.fallbackFogDensity),
    uAerialHeightFalloff: aerial.uAerialHeightFalloff,
    uAerialRefY: aerial.uAerialRefY,
    ...medium,
    ...createSkyPrecomputedUniforms(),
  };
}

export { createSkyFrame, applySkyFrameUniforms, createSkyUniforms, syncSkyPrecomputed };
export { syncRainMistAerial, syncAerialMeta };
