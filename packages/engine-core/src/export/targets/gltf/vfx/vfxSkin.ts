import type { LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import { addVertexColorAttribute } from '../mesh/primitive';
import {
  RIGID_WEIGHT_BYTES,
  computePositionsBounds,
  normalizePositionsWithBounds,
  type PositionBounds,
} from '../mesh/vertexLayout';
import {
  addUnsignedByteVec4Accessor,
  addVfxSkinDequantIbmAccessor,
  type VfxGlbState,
} from './vfxState';

/** Upper bound of joints bound by one skinned VFX primitive (portable across runtimes). */
export const MAX_VFX_SKIN_JOINTS = 64;

interface WeldedVfxMesh {
  readonly positions: readonly number[];
  readonly indices: readonly number[];
}

/** One rigid copy of the shared particle mesh, bound to a single joint node with a flat linear tint. */
export interface VfxSkinCopy {
  readonly joint: number;
  readonly color: LinearRgb;
}

interface VfxSkinChunkOptions {
  readonly name: string;
  readonly ownerId: string;
  readonly material: number;
  readonly skeleton: number;
  /** Copies that must stay in one chunk (for example every color stage of one particle). */
  readonly groupSize: number;
}

/**
 * Welds the unlit particle mesh by position so per-face normal splits do not multiply the
 * skinned vertex count; unlit VFX materials never sample normals.
 */
export const weldVfxPositions = (
  positions: ArrayLike<number>,
  indices: ArrayLike<number>,
  scale: number,
): WeldedVfxMesh => {
  const remap = new Map<string, number>();
  const welded: number[] = [];
  const vertexMap: number[] = [];
  for (let v = 0; v < positions.length / 3; v += 1) {
    const x = positions[v * 3]! * scale;
    const y = positions[v * 3 + 1]! * scale;
    const z = positions[v * 3 + 2]! * scale;
    const key = `${Math.fround(x)},${Math.fround(y)},${Math.fround(z)}`;
    let index = remap.get(key);
    if (index === undefined) {
      index = welded.length / 3;
      remap.set(key, index);
      welded.push(x, y, z);
    }
    vertexMap.push(index);
  }
  const remapped: number[] = [];
  for (let i = 0; i < indices.length; i += 1) remapped.push(vertexMap[indices[i]!]!);
  return { positions: welded, indices: remapped };
};

/** Splits copies into the fewest chunks of <= 64 joints, balanced so equal chunks share a mesh. */
const chunkCopies = (
  copies: readonly VfxSkinCopy[],
  groupSize: number,
): readonly (readonly VfxSkinCopy[])[] => {
  const group = Math.max(1, Math.min(groupSize, MAX_VFX_SKIN_JOINTS));
  const groups = Math.ceil(copies.length / group);
  const chunkCount = Math.ceil(groups / Math.floor(MAX_VFX_SKIN_JOINTS / group));
  const perChunk = Math.ceil(groups / chunkCount) * group;
  const chunks: VfxSkinCopy[][] = [];
  for (let start = 0; start < copies.length; start += perChunk) {
    chunks.push(copies.slice(start, start + perChunk));
  }
  return chunks;
};

interface ChunkGeometry {
  readonly positions: number[];
  readonly colors: LinearVertexColors;
  readonly joints: number[];
  readonly weights: number[];
  readonly indices: number[];
}

const buildChunkGeometry = (mesh: WeldedVfxMesh, chunk: readonly VfxSkinCopy[]): ChunkGeometry => {
  const positions: number[] = [];
  const colors = createVertexColorWriter(4);
  const joints: number[] = [];
  const weights: number[] = [];
  const indices: number[] = [];
  const vertexCount = mesh.positions.length / 3;
  chunk.forEach((copy, localJoint) => {
    const base = localJoint * vertexCount;
    for (let v = 0; v < vertexCount; v += 1) {
      positions.push(
        mesh.positions[v * 3]!,
        mesh.positions[v * 3 + 1]!,
        mesh.positions[v * 3 + 2]!,
      );
      colors.corner(copy.color);
      joints.push(localJoint, 0, 0, 0);
      weights.push(...RIGID_WEIGHT_BYTES);
    }
    for (const index of mesh.indices) indices.push(base + index);
  });
  return { positions, colors: colors.finish(), joints, weights, indices };
};

const emitChunkMesh = (
  state: VfxGlbState,
  mesh: WeldedVfxMesh,
  chunk: readonly VfxSkinCopy[],
  name: string,
  material: number,
  bounds: PositionBounds,
): number => {
  const geometry = buildChunkGeometry(mesh, chunk);
  const { writer } = state;
  const qPositions = normalizePositionsWithBounds(geometry.positions, bounds);
  const meshIndex = state.meshes.length;
  state.meshes.push({
    name,
    primitives: [
      {
        attributes: {
          POSITION: writer.addNormalizedShortVec3Accessor(qPositions, 34962),
          ...addVertexColorAttribute(writer, geometry.colors),
          JOINTS_0: addUnsignedByteVec4Accessor(writer, geometry.joints, false),
          WEIGHTS_0: addUnsignedByteVec4Accessor(writer, geometry.weights, true),
        },
        indices: writer.addIndexAccessor(geometry.indices),
        material,
        mode: 4,
      },
    ],
  });
  return meshIndex;
};

const chunkMeshKey = (chunk: readonly VfxSkinCopy[]): string =>
  chunk.map((copy) => copy.color.join(',')).join(';');

const emitChunkNode = (
  state: VfxGlbState,
  meshIndex: number,
  chunk: readonly VfxSkinCopy[],
  chunkIndex: number,
  options: VfxSkinChunkOptions,
  bounds: PositionBounds,
): number => {
  const skin = state.skins.length;
  state.skins.push({
    name: `${options.name}_skin${chunkIndex}`,
    skeleton: options.skeleton,
    joints: chunk.map((copy) => copy.joint),
    inverseBindMatrices: addVfxSkinDequantIbmAccessor(state.writer, bounds, chunk.length),
  });
  const nodeIndex = state.nodes.length;
  state.nodes.push({
    name: `${options.name}_k${chunkIndex}`,
    mesh: meshIndex,
    skin,
    extras: { ashfoxId: options.ownerId, ashfoxKind: 'vfx_burst_skin' },
  });
  state.rootNodes.push(nodeIndex);
  return nodeIndex;
};

/**
 * Emits rigid one-joint-per-copy skinned primitives: every chunk is one draw call that binds at
 * most {@link MAX_VFX_SKIN_JOINTS} joints, replacing one mesh node per particle and color stage.
 * Skinned mesh nodes are scene roots without local transforms, so only joint transforms apply;
 * balanced chunks with identical layouts reuse one mesh and differ only in their skin joints.
 */
export const emitVfxSkinnedChunks = (
  state: VfxGlbState,
  mesh: WeldedVfxMesh,
  copies: readonly VfxSkinCopy[],
  options: VfxSkinChunkOptions,
): readonly number[] => {
  const meshes = new Map<string, number>();
  const bounds = computePositionsBounds([mesh.positions]);
  return chunkCopies(copies, options.groupSize).map((chunk, chunkIndex) => {
    const key = chunkMeshKey(chunk);
    let meshIndex = meshes.get(key);
    if (meshIndex === undefined) {
      meshIndex = emitChunkMesh(
        state,
        mesh,
        chunk,
        `${options.name}_k${chunkIndex}`,
        options.material,
        bounds,
      );
      meshes.set(key, meshIndex);
    }
    return emitChunkNode(state, meshIndex, chunk, chunkIndex, options, bounds);
  });
};
