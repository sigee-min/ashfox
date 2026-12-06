import * as THREE from 'three';

/**
 * The one three.js interpretation of Ashfox glTF extras for preview and QA consumers (the site
 * viewer, its thumbnails and the demo game pool, which all load through the viewer cache).
 * It is the same rule the generated SDK ships as `prepareAshfoxTemplate` and `applyAshfoxLoop`
 * (engine-core `sdk/three/actor.ts`); `scripts/landing/parity.test.mjs` runs both on one
 * fixture and requires identical material and playback state.
 */

interface AshfoxMaterialExtras {
  readonly ashfoxBlendMode?: string;
  readonly KHR_materials_unlit?: unknown;
}

const VFX_BLENDING: Readonly<Record<string, THREE.Blending>> = {
  additive: THREE.AdditiveBlending,
  blend: THREE.NormalBlending,
  premul: THREE.NormalBlending,
};

const prepareMaterial = (mat: THREE.Material): void => {
  const ud = mat.userData as AshfoxMaterialExtras | undefined;
  const mode = ud?.ashfoxBlendMode;
  if (mode !== undefined) {
    const blending = VFX_BLENDING[mode];
    if (blending === undefined) {
      throw new Error(`ashfox: unknown ashfoxBlendMode "${mode}" on material "${mat.name}"`);
    }
    mat.blending = blending;
    mat.premultipliedAlpha = false;
    mat.transparent = true;
    mat.depthWrite = false;
    mat.needsUpdate = true;
  }
  if (ud?.KHR_materials_unlit !== undefined || mat.type === 'MeshBasicMaterial') {
    mat.toneMapped = false;
  }
};

/** Applies Ashfox blend/unlit material flags, InstancedMesh bounds, and skinned-burst culling. */
export const prepareAshfoxScene = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    if ((obj as THREE.InstancedMesh).isInstancedMesh) {
      const inst = obj as THREE.InstancedMesh;
      inst.computeBoundingBox();
      inst.computeBoundingSphere();
    }
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      prepareMaterial(mat);
    }
  });
  root.traverse((obj) => {
    if ((obj.userData as { ashfoxKind?: string } | undefined)?.ashfoxKind !== 'vfx_burst_skin') {
      return;
    }
    obj.traverse((child) => {
      if ((child as THREE.SkinnedMesh).isSkinnedMesh) child.frustumCulled = false;
    });
  });
};

/** True only for clips exported with `ashfoxLoop: "loop"`; once and hold stop on the last frame. */
export const isAshfoxLoopClip = (clip: THREE.AnimationClip): boolean =>
  (clip.userData as { ashfoxLoop?: string } | undefined)?.ashfoxLoop === 'loop';

/** Configures an action's loop mode from its clip's exported `ashfoxLoop`. */
export const applyAshfoxLoop = (action: THREE.AnimationAction, loop: boolean): void => {
  action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
  action.clampWhenFinished = !loop;
};
