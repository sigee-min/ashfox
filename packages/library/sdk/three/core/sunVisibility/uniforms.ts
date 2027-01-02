import * as THREE from 'three';
import { STOCK_ART_TARGETS, type SunVisibilityTierSpec } from '../../../spec/quality';
import {
  SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
  SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
  SUN_VISIBILITY_MAX_PENUMBRA_M,
  SUN_VISIBILITY_MIN_PENUMBRA_TEXELS,
  SUN_VISIBILITY_SHAFT_ANISOTROPY_G,
  SUN_VISIBILITY_SHAFT_EXTINCTION,
  SUN_VISIBILITY_SHAFT_MAX_DIST_M,
} from '../../../spec/sunVisibility/index';
import { CLOUD_VOLUME_CONFIG } from '../cloudVolume';

interface SunVisibilityUniforms {
  readonly uAshfoxSunDepthAtlas: { value: THREE.Texture | null };
  readonly uAshfoxSunVisReady: { value: number };
  readonly uAshfoxSunVisTier: { value: THREE.Vector4 };
  readonly uAshfoxSunVisParams: { value: THREE.Vector4 };
  readonly uAshfoxCascadeOrtho: { value: THREE.Vector4[] };
  readonly uAshfoxCascadeSplits: { value: THREE.Vector4 };
  readonly uAshfoxCloudShadow: { value: THREE.Vector4 };
  readonly uAshfoxCloudWind: { value: THREE.Vector4 };
  readonly uAshfoxCloudAdvect: { value: THREE.Vector4 };
  readonly uAshfoxCloudFieldWindow: { value: THREE.Vector4 };
  readonly uAshfoxCloudFieldTex: { value: THREE.Texture | null };
  readonly uAshfoxCloudFieldReady: { value: number };
  readonly uAshfoxSunVisDir: { value: THREE.Vector4 };
  readonly uAshfoxSunVisSunColor: { value: THREE.Color };
  readonly uAshfoxShaftParams: { value: THREE.Vector4 };
  readonly uAshfoxShaftClearAirM: { value: number };
}

const SUN_VIS_MAX_CASCADES = 4;
const defaultWindDir = (): readonly [number, number] => {
  const len = Math.hypot(CLOUD_VOLUME_CONFIG.baseWindDirX, CLOUD_VOLUME_CONFIG.baseWindDirZ);
  return [CLOUD_VOLUME_CONFIG.baseWindDirX / len, CLOUD_VOLUME_CONFIG.baseWindDirZ / len];
};

export function createSunVisUniforms(tierSpec: SunVisibilityTierSpec): SunVisibilityUniforms {
  return {
    uAshfoxSunDepthAtlas: { value: null },
    uAshfoxSunVisReady: { value: 0 },
    uAshfoxSunVisTier: {
      value: new THREE.Vector4(tierSpec.blockerTaps, tierSpec.filterTaps, tierSpec.shaftSteps, 1),
    },
    uAshfoxSunVisParams: {
      value: new THREE.Vector4(
        SUN_VISIBILITY_DEFAULT_ANGULAR_RADIUS_RAD,
        SUN_VISIBILITY_MAX_PENUMBRA_M,
        SUN_VISIBILITY_MIN_PENUMBRA_TEXELS,
        tierSpec.maxPenumbraTexels,
      ),
    },
    uAshfoxCascadeOrtho: {
      value: Array.from(
        { length: SUN_VIS_MAX_CASCADES },
        () => new THREE.Vector4(40, 40, 0.5, 400),
      ),
    },
    uAshfoxCascadeSplits: { value: new THREE.Vector4(32, 90, 160, 220) },
    uAshfoxCloudShadow: { value: new THREE.Vector4(220, 0, 0, 0) },
    uAshfoxCloudWind: { value: new THREE.Vector4(1, 1, 0, tierSpec.cloudLayers) },
    uAshfoxCloudAdvect: {
      value: new THREE.Vector4(...defaultWindDir(), CLOUD_VOLUME_CONFIG.baseWindSpeedMps, 1),
    },
    uAshfoxCloudFieldWindow: {
      value: new THREE.Vector4(0, 0, 1 / CLOUD_VOLUME_CONFIG.fieldSpanM, 220),
    },
    uAshfoxCloudFieldTex: { value: null },
    uAshfoxCloudFieldReady: { value: 0 },
    uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 1) },
    uAshfoxSunVisSunColor: { value: new THREE.Color(1, 1, 1) },
    uAshfoxShaftParams: {
      value: new THREE.Vector4(
        SUN_VISIBILITY_SHAFT_EXTINCTION,
        Math.max(SUN_VISIBILITY_SHAFT_ANISOTROPY_G, 0.84),
        SUN_VISIBILITY_SHAFT_MAX_DIST_M,
        SUN_VISIBILITY_DEPTH_REJECT_SIGMA_M,
      ),
    },
    uAshfoxShaftClearAirM: { value: STOCK_ART_TARGETS.clearAirMinM },
  };
}

export function syncSunVisUniformValues(
  target: SunVisibilityUniforms,
  source: SunVisibilityUniforms,
): void {
  target.uAshfoxSunDepthAtlas.value = source.uAshfoxSunDepthAtlas.value;
  target.uAshfoxSunVisReady.value = source.uAshfoxSunVisReady.value;
  target.uAshfoxSunVisTier.value.copy(source.uAshfoxSunVisTier.value);
  target.uAshfoxSunVisParams.value.copy(source.uAshfoxSunVisParams.value);
  for (let i = 0; i < SUN_VIS_MAX_CASCADES; i++) {
    target.uAshfoxCascadeOrtho.value[i]!.copy(source.uAshfoxCascadeOrtho.value[i]!);
  }
  target.uAshfoxCascadeSplits.value.copy(source.uAshfoxCascadeSplits.value);
  target.uAshfoxCloudShadow.value.copy(source.uAshfoxCloudShadow.value);
  target.uAshfoxCloudWind.value.copy(source.uAshfoxCloudWind.value);
  target.uAshfoxCloudAdvect.value.copy(source.uAshfoxCloudAdvect.value);
  target.uAshfoxCloudFieldWindow.value.copy(source.uAshfoxCloudFieldWindow.value);
  target.uAshfoxCloudFieldTex.value = source.uAshfoxCloudFieldTex.value;
  target.uAshfoxCloudFieldReady.value = source.uAshfoxCloudFieldReady.value;
  target.uAshfoxSunVisDir.value.copy(source.uAshfoxSunVisDir.value);
  target.uAshfoxSunVisSunColor.value.copy(source.uAshfoxSunVisSunColor.value);
  target.uAshfoxShaftParams.value.copy(source.uAshfoxShaftParams.value);
  target.uAshfoxShaftClearAirM.value = source.uAshfoxShaftClearAirM.value;
}

export { SUN_VIS_MAX_CASCADES, defaultWindDir, type SunVisibilityUniforms };
