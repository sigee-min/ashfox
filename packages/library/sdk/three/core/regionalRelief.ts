/**
 * Relief writes the depth of a pixel, and a program that writes depth runs for pixels that turn out
 * to be hidden. Past the end of the relief fade nothing is recessed, so what lies wholly beyond it
 * draws a copy of its material that leaves the depth alone.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

/** The uniforms of the compiled program of a material, once it has one. */
export type RegionalUniformsOf = (
  material: THREE.Material,
) => Record<string, THREE.IUniform | undefined> | undefined;

export const createRegionalRelief = (uniformsOf: RegionalUniformsOf) => {
  const eye = new THREE.Vector3();
  const beyond = new Set<THREE.Material>();
  // The fade end the programs read; until one is compiled, everything is near.
  let fadeEnd: THREE.IUniform<number> | undefined;
  return {
    /** A material like `source` before anything is bound to it; the textures are shared. */
    copy(source: THREE.Material): THREE.Material {
      const held = source.userData;
      source.userData = {};
      try {
        const copy = source.clone();
        copy.userData = { ...held };
        return copy;
      } finally {
        source.userData = held;
      }
    },
    /** Whether a bound material marches relief, and so writes depth. */
    writesDepth: (material: THREE.Material): boolean =>
      material.customProgramCacheKey().includes('|pom:'),
    /** Takes the depth write out of the program of a material. */
    drop(material: THREE.Material): void {
      beyond.add(material);
      material.defines = { ...material.defines, ASHFOX_POM_BEYOND_FADE: 1 };
      material.addEventListener('dispose', () => beyond.delete(material));
      material.needsUpdate = true;
    },
    /** The eye, in world space. */
    look(from: THREE.Vector3): void {
      eye.copy(from);
      for (const material of beyond) {
        if (fadeEnd) break;
        fadeEnd = uniformsOf(material)?.uAshfoxPomFadeEnd as THREE.IUniform<number> | undefined;
      }
    },
    /** Whether relief may show on anything inside the world space box. */
    near(box: THREE.Box3): boolean {
      return box.distanceToPoint(eye) <= (fadeEnd?.value ?? Infinity);
    },
  };
};

export type RegionalRelief = ReturnType<typeof createRegionalRelief>;
