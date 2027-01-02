import * as THREE from 'three';
import { WEATHER_TUNING } from '../../spec/ambient';
import { applyWorldInitialLod0 } from './helpers';
import { threeAdapter } from './adapter';
import { VFX_RUNTIME_BLEND, type VfxRuntimeBlendMode } from '../../spec/vfx';
import { channelMaterials } from './channels';

const blendTypes = {
  CustomBlending: THREE.CustomBlending,
  NormalBlending: THREE.NormalBlending,
};

// Straight-alpha texels add radiance. Coverage uses source-over so opaque HDR targets stay opaque.
export const ASHFOX_VFX_BLENDING = {
  additive: {
    blending: blendTypes[VFX_RUNTIME_BLEND.additive.three],
    blendSrc: THREE.SrcAlphaFactor,
    blendDst: THREE.OneFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
  },
  blend: { blending: blendTypes[VFX_RUNTIME_BLEND.blend.three] },
} as const;

export function isAdditiveMaterial(mat: THREE.Material | null | undefined): boolean {
  const additive = ASHFOX_VFX_BLENDING.additive;
  return (
    mat?.blending === THREE.AdditiveBlending ||
    (mat?.blending === additive.blending &&
      mat.blendEquation === THREE.AddEquation &&
      mat.blendSrc === additive.blendSrc &&
      mat.blendDst === additive.blendDst)
  );
}

export function effectTint(color: THREE.Color, additive: boolean): THREE.Color {
  return color.multiplyScalar(VFX_RUNTIME_BLEND[additive ? 'additive' : 'blend'].threeRadiance);
}

const preparedMaterials = new WeakSet<THREE.Material>();
function prepareMaterial(mat: THREE.Material): void {
  const ud = mat.userData as
    { ashfoxBlendMode?: VfxRuntimeBlendMode; KHR_materials_unlit?: unknown } | undefined;
  if (preparedMaterials.has(mat)) return;
  if (mat.userData.ashfoxPatches) threeAdapter().materialHooks.bindPaint(mat);
  const channel = channelMaterials.get(mat);
  // After the expression patch, whose atlas selection the channel lookup follows.
  if (channel) threeAdapter().materialHooks.bindChannels(mat, channel.rows, channel.index);
  const mode = ud?.ashfoxBlendMode;
  if (mode !== undefined) {
    if (!Object.hasOwn(ASHFOX_VFX_BLENDING, mode)) {
      throw new Error(
        `ashfox: unknown ashfoxBlendMode "${mode}" on material "${mat.name}"; regenerate the SDK for this asset build`,
      );
    }
    Object.assign(mat, ASHFOX_VFX_BLENDING[mode]);
    if (mat instanceof THREE.MeshBasicMaterial) effectTint(mat.color, mode === 'additive');
    mat.premultipliedAlpha = false;
    mat.transparent = true;
    mat.depthWrite = false;
    mat.needsUpdate = true;
  }
  if (mode !== undefined || mat.userData.ashfoxPatches || channel) preparedMaterials.add(mat);
  if (ud?.KHR_materials_unlit !== undefined || mat.type === 'MeshBasicMaterial') {
    mat.toneMapped = false;
  }
}

function prepareNode(obj: THREE.Object3D): void {
  const mesh = obj as THREE.Mesh;
  if (mesh.isMesh && mesh.material) {
    if (Array.isArray(mesh.material)) {
      for (let i = 0; i < mesh.material.length; i += 1) prepareMaterial(mesh.material[i]!);
    } else {
      prepareMaterial(mesh.material);
      if (mesh.material.userData.ashfoxFlora?.windSway) {
        // Wind displacement is in metres, quantized geometry is in local units.
        const scale = mesh.getWorldScale(new THREE.Vector3());
        const pad = WEATHER_TUNING.floraMaxAmp / Math.min(scale.x, scale.y, scale.z);
        mesh.geometry.computeBoundingBox();
        mesh.geometry.boundingBox!.expandByScalar(pad);
        mesh.geometry.computeBoundingSphere();
        mesh.geometry.boundingSphere!.radius += pad;
      }
    }
  }
  if ((obj as THREE.InstancedMesh).isInstancedMesh) {
    const inst = obj as THREE.InstancedMesh;
    inst.computeBoundingBox();
    inst.computeBoundingSphere();
  }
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
  applyWorldInitialLod0(root);
  root.traverse(prepareNode);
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
