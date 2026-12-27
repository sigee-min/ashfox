import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { VFX_RUNTIME_BLEND } from '../../spec/vfx';

const THREE_BLENDING_BY_NAME: Readonly<
  Record<'AdditiveBlending' | 'NormalBlending', THREE.Blending>
> = {
  AdditiveBlending: THREE.AdditiveBlending,
  NormalBlending: THREE.NormalBlending,
};

const ASHFOX_VFX_BLENDING: Readonly<Record<string, THREE.Blending>> = Object.fromEntries(
  Object.entries(VFX_RUNTIME_BLEND).map(([mode, blend]) => [
    mode,
    THREE_BLENDING_BY_NAME[blend.three],
  ]),
);

const paintMaterials = new WeakSet<THREE.Material>();
function prepareMaterial(mat: THREE.Material): void {
  const ud = mat.userData as
    { ashfoxBlendMode?: string; KHR_materials_unlit?: unknown } | undefined;
  if (mat.userData.ashfoxPatches && !paintMaterials.has(mat)) {
    threeAdapter().materialHooks.bindPaint(mat);
    paintMaterials.add(mat);
  }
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

function prepareNode(obj: THREE.Object3D, isRoot: boolean, isInsideTier: boolean): void {
  const mesh = obj as THREE.Mesh;
  if (mesh.isMesh && mesh.material) {
    if (Array.isArray(mesh.material)) {
      for (let i = 0; i < mesh.material.length; i += 1) prepareMaterial(mesh.material[i]!);
    } else prepareMaterial(mesh.material);
  }
  let nextInsideTier = isInsideTier;
  if (!isRoot && !isInsideTier) {
    const tier = (obj.userData as { ashfoxTier?: unknown } | undefined)?.ashfoxTier;
    if (tier === 0 || tier === 1 || tier === 2) {
      obj.visible = tier === 0;
      nextInsideTier = true;
    }
  }
  if ((obj as THREE.InstancedMesh).isInstancedMesh) {
    const inst = obj as THREE.InstancedMesh;
    inst.computeBoundingBox();
    inst.computeBoundingSphere();
  }
  const { children } = obj;
  for (let i = 0; i < children.length; i += 1) prepareNode(children[i]!, false, nextInsideTier);
}

/** One-time template preparation shared by every clone: material flags, initial LOD0 visibility, and InstancedMesh bounds. */
export function prepareAshfoxTemplate(root: THREE.Object3D): void {
  // glTF skins are scene roots. Restore occurrence visibility and LOD ownership from the joint.
  for (const node of [...root.children]) {
    const mesh = (node as THREE.SkinnedMesh).isSkinnedMesh ? node : node.children[0];
    let owner = (mesh as THREE.SkinnedMesh | undefined)?.skeleton?.bones[0]?.parent;
    while (owner && owner.parent?.userData.ashfoxRole !== 'interior_props') owner = owner.parent;
    if (owner && owner !== node) owner.add(node);
  }
  prepareNode(root, true, false);
}

export function animationActions(clips: readonly THREE.AnimationClip[]) {
  const actions = new Map<string, THREE.AnimationClip>();
  for (const clip of clips) {
    for (const action of (clip.userData.ashfoxActions as readonly string[] | undefined) ?? []) {
      if (actions.has(action)) throw new Error('Duplicate animation action ' + action);
      actions.set(action, clip);
    }
  }
  return actions;
}

/** Exported `ashfoxLoop`: only "loop" repeats; once and hold_on_last_frame stop on the last frame. */
export function isAshfoxLoopClip(clip: THREE.AnimationClip): boolean {
  return (clip.userData as { ashfoxLoop?: string } | undefined)?.ashfoxLoop === 'loop';
}

export function applyAshfoxLoop(action: THREE.AnimationAction, loop: boolean): void {
  action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
  action.clampWhenFinished = !loop;
}
