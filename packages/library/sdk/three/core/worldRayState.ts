/**
 * Hands the lights, the bounce colors and the water materials of a world to the ray producers.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import type { WorldAtmosphereWire } from '../../spec/lookWire';
import type { Phase2AreaLightInput, Phase2ProducerBundle } from './temporalCamera/frame/contracts';
import type { createWorldLighting } from './worldLights';
import type { AshfoxWorldAtmosphere } from './worldTypes';
import { applyWaterRayUniforms } from './worldWater';

const srgbByteToLinear = (c: number): number => {
  const s = Math.max(0, Math.min(1, c / 255));
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
};

export const syncWorldRayState = (
  producers: Phase2ProducerBundle | undefined,
  { atmosphere: atmoMeta }: { readonly atmosphere?: WorldAtmosphereWire },
  lighting: ReturnType<typeof createWorldLighting>,
  waterMeshes: ReadonlySet<THREE.Mesh>,
  scratch: Phase2AreaLightInput[],
  atmosphere: AshfoxWorldAtmosphere | undefined,
): void => {
  if (!producers || producers.isDisposed()) return;
  if (atmoMeta) {
    const daylight = atmosphere ? atmosphere.getWaterEnv().daylight : 1;
    // Scale bounce irradiance across day/twilight/night while preserving authored look hues.
    const skyScale = 0.08 + 0.92 * daylight;
    const groundScale = 0.06 + 0.94 * daylight;
    const [sr, sg, sb] = atmoMeta.skyBounceRgb;
    const gb = atmoMeta.groundBounceRgb;
    producers.setRayBounce(
      [sr * skyScale, sg * skyScale, sb * skyScale],
      [
        srgbByteToLinear(gb[0]) * groundScale,
        srgbByteToLinear(gb[1]) * groundScale,
        srgbByteToLinear(gb[2]) * groundScale,
      ],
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
