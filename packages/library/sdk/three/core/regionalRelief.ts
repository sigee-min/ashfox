/**
 * Relief writes the depth of a pixel, and a program that writes depth runs for pixels that turn out
 * to be hidden. Past the end of the relief fade nothing is recessed, so what lies wholly beyond it
 * draws a copy of its material that leaves the depth alone.
 *
 * Owner: three/core.
 */
import * as THREE from 'three';

import type { RegionalLayer } from '../../spec/regionalIndex';
import { getArraySurface } from './arraySurface';
import { cloneSharingUserData } from './helpers';

/** The uniforms of the compiled program of a material, once it has one. */
export type RegionalUniformsOf = (
  material: THREE.Material,
) => Record<string, THREE.IUniform | undefined> | undefined;

export const regionalLayerReach = (layer: RegionalLayer): number =>
  layer.reliefDepthM > 0 && layer.reliefSteps > 0 ? layer.reliefFadeEndM : 0;

/** A page keeps one mesh and one shadow caster across both programs. */
function bindReliefPage(
  pages: Set<() => void>,
  eye: THREE.Vector3,
  near: (bounds: THREE.Box3, limit: number) => boolean,
  mesh: THREE.Mesh,
  close: THREE.Material,
  far: THREE.Material,
  plants: boolean,
) {
  const closest = new THREE.Vector3();
  const bounds = new THREE.Box3();
  let limit = 0;
  const select = () => {
    // Three sorts material IDs before distance. Draw opaque pages first,
    // then masked terrain from the eye out, including pages without relief.
    if (plants) mesh.renderOrder = 1 + bounds.clampPoint(eye, closest).distanceToSquared(eye);
    const material = near(bounds, limit) ? close : far;
    if (mesh.material !== material) mesh.material = material;
  };
  const release = () => {
    pages.delete(select);
    close.removeEventListener('dispose', release);
    far.removeEventListener('dispose', release);
    if (far !== close) (mesh.material === close ? far : close).dispose();
  };
  close.addEventListener('dispose', release);
  far.addEventListener('dispose', release);
  return (reach: number) => {
    mesh.updateWorldMatrix(true, false);
    bounds.copy(mesh.geometry.boundingBox!).applyMatrix4(mesh.matrixWorld);
    limit = reach;
    pages.add(select);
    select();
  };
}

type ReliefPairs = WeakMap<THREE.Object3D, readonly [THREE.Material, THREE.Material]>;

/** Stand-ins that wear the material each page draws on the other side of the fade. */
function unwornRelief(pairs: ReliefPairs, holder: THREE.Object3D) {
  const stand: THREE.Mesh[] = [];
  holder.traverse((object) => {
    const pair = pairs.get(object);
    if (!pair) return;
    const { geometry, material } = object as THREE.Mesh;
    stand.push(new THREE.Mesh(geometry, material === pair[0] ? pair[1] : pair[0]));
  });
  return stand;
}

export const createRegionalRelief = (uniformsOf: RegionalUniformsOf) => {
  const eye = new THREE.Vector3();
  const beyond = new Map<THREE.Material, number | undefined>();
  const pages = new Set<() => void>();
  const pairs: ReliefPairs = new WeakMap();
  const closest = new THREE.Vector3();
  let fadeEnd = Infinity;
  const near = (bounds: THREE.Box3, end = fadeEnd) =>
    end > 0 && bounds.clampPoint(eye, closest).distanceToSquared(eye) <= end * end;
  const drop = (material: THREE.Material) => {
    material.defines = { ...material.defines, ASHFOX_POM_BEYOND_FADE: 1 };
    material.needsUpdate = true;
  };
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
      drop(material);
      material.addEventListener('dispose', () => beyond.delete(material));
    },
    page(mesh: THREE.Mesh, bind: () => void, plants: boolean) {
      const spare = this.copy(mesh.material as THREE.Material);
      bind();
      const close = mesh.material as THREE.Material;
      let far = close;
      if (this.writesDepth(close)) {
        mesh.material = spare;
        bind();
        far = mesh.material as THREE.Material;
        drop(far);
        mesh.material = close;
      } else {
        spare.dispose();
        if (!plants) return;
      }
      if (far !== close) pairs.set(mesh, [close, far]);
      return bindReliefPage(pages, eye, near, mesh, close, far, plants);
    },
    /** What a page links besides the material it wears, before a draw picks the other. */
    unworn: (holder: THREE.Object3D) => unwornRelief(pairs, holder),
    /** The eye, in world space. */
    look(from: THREE.Vector3): void {
      fadeEnd = beyond.size ? 0 : Infinity;
      for (const [material, limit] of beyond) {
        const end = limit ?? uniformsOf(material)?.uAshfoxPomFadeEnd?.value;
        fadeEnd = Math.max(fadeEnd, end ?? Infinity);
      }
      if (eye.equals(from)) return;
      eye.copy(from);
      for (const select of pages) select();
    },
    near,
  };
};

export type RegionalRelief = ReturnType<typeof createRegionalRelief>;
