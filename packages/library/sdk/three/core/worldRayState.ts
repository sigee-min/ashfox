/**
 * Hands the lights, the bounce colors and the water materials of a world to the ray producers.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import type { Phase2AreaLightInput, Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import type { createWorldLighting } from './worldLights';
import { applyWaterRayUniforms } from './worldWater';

export interface SkyBounce {
  readonly color: THREE.Color;
  readonly groundColor: THREE.Color;
  intensity: number;
}

export const syncWorldRayState = (
  producers: Phase2ProducerBundle | undefined,
  fill: SkyBounce | undefined,
  lighting: ReturnType<typeof createWorldLighting>,
  waterMeshes: ReadonlySet<THREE.Mesh>,
  scratch: Phase2AreaLightInput[],
): void => {
  if (!producers || producers.isDisposed()) return;
  if (fill) {
    const { color: sky, groundColor: ground, intensity: i } = fill;
    producers.setRayBounce(
      [sky.r * i, sky.g * i, sky.b * i],
      [ground.r * i, ground.g * i, ground.b * i],
    );
  }
  scratch.length = 0;
  lighting.forEachAreaLight((light, meta) => {
    scratch.push({
      x: light.position.x,
      y: light.position.y,
      z: light.position.z,
      r: light.color.r,
      g: light.color.g,
      b: light.color.b,
      intensity: light.intensity,
      radiusM: meta.radiusM,
      extentM: meta.extentM,
      shadow: meta.shadow,
    });
  });
  producers.setAreaLights(scratch);
  for (const mesh of waterMeshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (m instanceof THREE.ShaderMaterial) {
        applyWaterRayUniforms(m.uniforms, producers.rayUniforms);
      }
    }
  }
};
