import type * as THREE from 'three';
import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING } from '@ashfox/engine-core/exports/worldSdk';
import { createAshfoxWorldAtmosphere } from '../../../library/sdk/three/v185/worldAtmo';
import type { AshfoxWorldWaterEnv } from '../../../library/sdk/three/v185/worldTypes';
import { FAST_WORLD_SKY_FRAGMENT_GLSL, isSoftwareWebGl } from './webglSoftware';

export type WorldWaterEnv = AshfoxWorldWaterEnv;

/**
 * Mounts the canonical `@ashfox/engine-core` Three.js world atmosphere: Rayleigh/Mie
 * sky dome, multi-layered sunlit cumulus clouds, CSM directional sun, cool skylight
 * GI bounce, PMREM sky reflections, and distance-layered aerial perspective.
 */
export const createWorldAtmosphere = (
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: { readonly fastSoftware?: boolean },
) => {
  const fastSoftware = Boolean(options?.fastSoftware && isSoftwareWebGl(renderer));
  return createAshfoxWorldAtmosphere(scene, renderer, {
    fastSoftware,
    ...(fastSoftware ? { skyFragmentShader: FAST_WORLD_SKY_FRAGMENT_GLSL } : {}),
    tuning: WORLD_ATMO_TUNING,
    waterTuning: WORLD_WATER_TUNING,
    isSoftwareRenderer: isSoftwareWebGl,
  });
};
