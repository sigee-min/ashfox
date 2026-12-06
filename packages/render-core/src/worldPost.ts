import type * as THREE from 'three';
import {
  WORLD_GRADE_FRAGMENT_GLSL,
  WORLD_GRADE_SHADER_SPEC,
  WORLD_GRADE_VERTEX_GLSL,
  WORLD_WATER_TUNING,
} from '@ashfox/engine-core/exports/worldSdk';
import { createAshfoxWorldPost } from '../../../library/sdk/three/v185/worldPost';
import { isSoftwareWebGl } from './webglSoftware';

export { WORLD_GRADE_FRAGMENT_GLSL, WORLD_GRADE_VERTEX_GLSL };

/**
 * Mounts the canonical `@ashfox/engine-core` Three.js outdoor post chain:
 * half-res GTAO, restrained HDR bloom, linear color grading, and ACES tone mapping.
 */
export const createWorldPost = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: { readonly fastSoftware?: boolean },
) => {
  const software = isSoftwareWebGl(renderer);
  return createAshfoxWorldPost(renderer, scene, {
    software,
    fastSoftware: Boolean(options?.fastSoftware && software),
    spec: WORLD_GRADE_SHADER_SPEC,
    waterTuning: WORLD_WATER_TUNING,
  });
};
