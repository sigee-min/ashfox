/**
 * Relief writes the depth of a pixel, and a program that writes depth runs for pixels that turn out
 * to be hidden. Past the end of the relief fade nothing is recessed, so what lies wholly beyond it
 * draws a copy of its material that leaves the depth alone.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import { getArraySurface } from './arraySurface';
import { cloneSharingUserData } from './helpers';

/** The uniforms of the compiled program of a material, once it has one. */
export type RegionalUniformsOf = (
  material: THREE.Material,
) => Record<string, THREE.IUniform | undefined> | undefined;

export const createRegionalRelief = (uniformsOf: RegionalUniformsOf) => {
  const eye = new THREE.Vector3();
  const beyond = new Map<THREE.Material, number | undefined>();
  let fadeEnd = Infinity;
  return {
    /** A material like `source` before anything is bound to it; the textures are shared. */
    copy: (source: THREE.Material): THREE.Material => cloneSharingUserData(source),
    /** Whether a bound material marches relief, and so writes depth. */
    writesDepth: (material: THREE.Material): boolean =>
      material.customProgramCacheKey().includes('|pom:'),
    /** Takes the depth write out of the program of a material. */
    drop(material: THREE.Material): void {
      // A far variant may never compile while all boxes are classified as near.
      const layers = getArraySurface(material)?.layers;
      beyond.set(
        material,
        layers?.reduce((end, layer) => Math.max(end, layer.reliefFadeEndM ?? 0), 0),
      );
      material.defines = { ...material.defines, ASHFOX_POM_BEYOND_FADE: 1 };
      material.addEventListener('dispose', () => beyond.delete(material));
      material.needsUpdate = true;
    },
    /** The eye, in world space. */
    look(from: THREE.Vector3): void {
      eye.copy(from);
      fadeEnd = beyond.size ? 0 : Infinity;
      for (const [material, limit] of beyond) {
        const end = limit ?? uniformsOf(material)?.uAshfoxPomFadeEnd?.value;
        fadeEnd = Math.max(fadeEnd, end ?? Infinity);
      }
    },
    /** Whether relief may show on anything inside the world space box. */
    near(box: THREE.Box3): boolean {
      return box.distanceToPoint(eye) <= fadeEnd;
    },
  };
};

export type RegionalRelief = ReturnType<typeof createRegionalRelief>;
