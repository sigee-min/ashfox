import { linearFactor } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import type { CompiledVfxElement } from '../../../../vfx/contract';
import type { GltfAnimation, GltfNode } from '../contract';
import { addVertexColorAttribute } from '../mesh/primitive';
import {
  RIGID_WEIGHT_BYTES,
  computePositionsBounds,
  normalizePositionsWithBounds,
} from '../mesh/vertexLayout';
import { MAX_VFX_SKIN_JOINTS } from './vfxSkin';
import {
  UNIT_SCALE,
  type VfxGlbState,
  addAnimatedChannel,
  addUnsignedByteVec4Accessor,
  addVfxSkinDequantIbmAccessor,
  visibilityTrackStart,
} from './vfxState';

/** One flipbook or alpha-stage frame of an element: its UVs and flat vertex alpha byte. */
export interface VfxFrame {
  readonly uvs?: ArrayLike<number>;
  readonly alpha?: number;
}

interface FrameGeometry {
  readonly positions: number[];
  readonly uvs: number[];
  readonly colors: LinearVertexColors | null;
  readonly joints: number[];
  readonly weights: number[];
  readonly indices: number[];
}

const WHITE_LINEAR = linearFactor(1, 1, 1);

const buildFrameGeometry = (el: CompiledVfxElement, frames: readonly VfxFrame[]): FrameGeometry => {
  const positions: number[] = [];
  const uvs: number[] = [];
  const colorWriter = createVertexColorWriter(4);
  let hasColors = false;
  const joints: number[] = [];
  const weights: number[] = [];
  const indices: number[] = [];
  const { positions: srcPositions, indices: srcIndices } = el.mesh;
  const vertexCount = srcPositions.length / 3;
  frames.forEach((frame, f) => {
    for (let i = 0; i < srcPositions.length; i += 1) {
      positions.push(srcPositions[i]! * UNIT_SCALE);
    }
    if (frame.uvs) for (let i = 0; i < frame.uvs.length; i += 1) uvs.push(frame.uvs[i]!);
    if (frame.alpha !== undefined) {
      hasColors = true;
      colorWriter.repeat(vertexCount, WHITE_LINEAR, 1, frame.alpha / 255);
    }
    for (let v = 0; v < vertexCount; v += 1) {
      joints.push(f, 0, 0, 0);
      weights.push(...RIGID_WEIGHT_BYTES);
    }
    for (const index of srcIndices) indices.push(f * vertexCount + index);
  });
  return {
    positions,
    uvs,
    colors: hasColors ? colorWriter.finish() : null,
    joints,
    weights,
    indices,
  };
};

/** STEP-switched frame joints under the element root; frame `f` shows during its time slice. */
const emitFrameJoints = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
  count: number,
): number[] => {
  const span = Math.max(0.01, el.endTime - el.startTime);
  const joints: number[] = [];
  for (let f = 0; f < count; f += 1) {
    const joint = state.nodes.length;
    state.nodes.push({ name: `vfx_el_${el.id}_f${f}`, scale: f === 0 ? [1, 1, 1] : [0, 0, 0] });
    joints.push(joint);
    const t0 = Number((el.startTime + (f / count) * span).toFixed(4));
    const t1 = Number((el.startTime + ((f + 1) / count) * span).toFixed(4));
    const times: number[] = f === 0 ? [t0] : [visibilityTrackStart(t0), t0];
    const vals: number[] = f === 0 ? [1, 1, 1] : [0, 0, 0, 1, 1, 1];
    if (f < count - 1 && t1 <= duration) {
      times.push(t1);
      vals.push(0, 0, 0);
    }
    addAnimatedChannel(state, anim, joint, 'scale', times, vals, 3, 'STEP');
  }
  return joints;
};

/**
 * Emits every frame of a flipbook or alpha-staged element as one rigid skinned primitive with one
 * material: each frame is a copy of the element mesh bound to its own STEP-switched joint, so the
 * element costs one draw call instead of one per frame. Unlit frames carry no normals.
 */
export const emitVfxFrameSkin = (
  state: VfxGlbState,
  anim: GltfAnimation,
  el: CompiledVfxElement,
  duration: number,
  root: { readonly index: number; readonly node: GltfNode },
  frames: readonly VfxFrame[],
  material: number,
): void => {
  if (frames.length > MAX_VFX_SKIN_JOINTS) {
    throw new Error(
      `VFX element ${el.id} has ${frames.length} frames (max ${MAX_VFX_SKIN_JOINTS}).`,
    );
  }
  const joints = emitFrameJoints(state, anim, el, duration, frames.length);
  root.node.children = joints;
  const geometry = buildFrameGeometry(el, frames);
  const { writer } = state;
  const bounds = computePositionsBounds([geometry.positions]);
  const qPositions = normalizePositionsWithBounds(geometry.positions, bounds);
  const meshIndex = state.meshes.length;
  state.meshes.push({
    name: `${el.id}_frames`,
    primitives: [
      {
        attributes: {
          POSITION: writer.addNormalizedShortVec3Accessor(qPositions, 34962),
          ...(geometry.uvs.length > 0
            ? { TEXCOORD_0: writer.addNormalizedVec2Accessor(geometry.uvs, 34962) }
            : {}),
          ...(geometry.colors ? addVertexColorAttribute(writer, geometry.colors) : {}),
          JOINTS_0: addUnsignedByteVec4Accessor(writer, geometry.joints, false),
          WEIGHTS_0: addUnsignedByteVec4Accessor(writer, geometry.weights, true),
        },
        indices: writer.addIndexAccessor(geometry.indices),
        material,
        mode: 4,
      },
    ],
  });
  const skin = state.skins.length;
  state.skins.push({
    name: `vfx_el_${el.id}_skin`,
    skeleton: root.index,
    joints,
    inverseBindMatrices: addVfxSkinDequantIbmAccessor(writer, bounds, joints.length),
  });
  const nodeIndex = state.nodes.length;
  state.nodes.push({
    name: `vfx_el_${el.id}_frames`,
    mesh: meshIndex,
    skin,
    extras: { ashfoxId: el.id, ashfoxKind: 'vfx_frame_skin' },
  });
  state.rootNodes.push(nodeIndex);
};
