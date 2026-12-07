import * as THREE from 'three';
import { applyWorldInitialLod0 } from './helpers';
import { ASHFOX_VFX_BLEND_MODES } from './tuning';

const THREE_BLENDING_BY_NAME: Readonly<Record<'AdditiveBlending' | 'NormalBlending', THREE.Blending>> =
  {
    AdditiveBlending: THREE.AdditiveBlending,
    NormalBlending: THREE.NormalBlending,
  };

const ASHFOX_VFX_BLENDING: Readonly<Record<string, THREE.Blending>> = Object.fromEntries(
  Object.entries(ASHFOX_VFX_BLEND_MODES).map(([mode, name]) => [
    mode,
    THREE_BLENDING_BY_NAME[name],
  ]),
);

function applyAshfoxMaterials(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      const ud = mat.userData as
        | { ashfoxBlendMode?: string; KHR_materials_unlit?: unknown }
        | undefined;
      const mode = ud?.ashfoxBlendMode;
      if (mode !== undefined) {
        const blending = ASHFOX_VFX_BLENDING[mode];
        if (blending === undefined) {
          throw new Error(
            `ashfox: unknown ashfoxBlendMode "${mode}" on material "${mat.name}"; regenerate the SDK for this asset build`,
          );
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
    }
  });
}

/** One-time template preparation shared by every clone: material flags, initial LOD0 visibility, InstancedMesh bounds, and skinned VFX culling. */
export function prepareAshfoxTemplate(root: THREE.Object3D): void {
  applyAshfoxMaterials(root);
  applyWorldInitialLod0(root);
  root.traverse((obj) => {
    if ((obj as THREE.InstancedMesh).isInstancedMesh) {
      const inst = obj as THREE.InstancedMesh;
      inst.computeBoundingBox();
      inst.computeBoundingSphere();
    }
    const kind = (obj.userData as { ashfoxKind?: string } | undefined)?.ashfoxKind;
    if (kind !== 'vfx_burst_skin' && kind !== 'vfx_frame_skin') return;
    obj.traverse((child) => {
      if ((child as THREE.SkinnedMesh).isSkinnedMesh) child.frustumCulled = false;
    });
  });
}

/** Exported `ashfoxLoop`: only "loop" repeats; once and hold_on_last_frame stop on the last frame. */
export function isAshfoxLoopClip(clip: THREE.AnimationClip): boolean {
  return (clip.userData as { ashfoxLoop?: string } | undefined)?.ashfoxLoop === 'loop';
}

export function applyAshfoxLoop(action: THREE.AnimationAction, loop: boolean): void {
  action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
  action.clampWhenFinished = !loop;
}
