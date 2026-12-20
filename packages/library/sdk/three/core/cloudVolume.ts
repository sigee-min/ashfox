import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';

interface CloudStepBudget {
  readonly viewSteps: number;
  readonly lightSteps: number;
}

export interface CloudVolumeUniforms {
  readonly uCloudCamPos: { value: THREE.Vector3 };
  readonly uCloudWindDir: { value: THREE.Vector2 };
  readonly uCloudWindSpeed: { value: number };
  readonly uCloudSteps: { value: number };
  readonly uCloudLightSteps: { value: number };
}

/** Shared physical shell and advection constants for world-anchored 3D cloud transport. */
const CLOUD_VOLUME_CONFIG = Object.freeze({
  baseWindDirX: 0.92,
  baseWindDirZ: 0.39,
  baseWindSpeedMps: 7.5,
  rainWindBoostMps: 11.0,
});

const CLOUD_TIER_BUDGETS: Readonly<Record<LookQualityTier, CloudStepBudget>> = Object.freeze({
  mobile: Object.freeze({ viewSteps: 14, lightSteps: 3 }),
  balanced: Object.freeze({ viewSteps: 20, lightSteps: 4 }),
  high: Object.freeze({ viewSteps: 26, lightSteps: 4 }),
  ultra: Object.freeze({ viewSteps: 32, lightSteps: 4 }),
});

/** Allocates reusable uniforms once per atmosphere instance (zero per-frame allocations). */
export function createCloudVolumeUniforms(tier: LookQualityTier): CloudVolumeUniforms {
  const budget = CLOUD_TIER_BUDGETS[tier];
  const invLen = 1 / Math.hypot(CLOUD_VOLUME_CONFIG.baseWindDirX, CLOUD_VOLUME_CONFIG.baseWindDirZ);
  return {
    uCloudCamPos: { value: new THREE.Vector3(0, 0, 0) },
    uCloudWindDir: {
      value: new THREE.Vector2(
        CLOUD_VOLUME_CONFIG.baseWindDirX * invLen,
        CLOUD_VOLUME_CONFIG.baseWindDirZ * invLen,
      ),
    },
    uCloudWindSpeed: { value: CLOUD_VOLUME_CONFIG.baseWindSpeedMps },
    uCloudSteps: { value: budget.viewSteps },
    uCloudLightSteps: { value: budget.lightSteps },
  };
}

/** Updates world-anchored camera origin and weather-coupled wind advection in place. */
export function syncCloudVolumeUniforms(
  uniforms: CloudVolumeUniforms,
  camPos: THREE.Vector3 | null,
  rainIntensity: number,
  tier?: LookQualityTier,
): void {
  if (camPos) uniforms.uCloudCamPos.value.copy(camPos);
  const rain = Math.min(1, Math.max(0, rainIntensity));
  uniforms.uCloudWindSpeed.value =
    CLOUD_VOLUME_CONFIG.baseWindSpeedMps + CLOUD_VOLUME_CONFIG.rainWindBoostMps * rain;
  if (tier) {
    const budget = CLOUD_TIER_BUDGETS[tier];
    uniforms.uCloudSteps.value = budget.viewSteps;
    uniforms.uCloudLightSteps.value = budget.lightSteps;
  }
}
