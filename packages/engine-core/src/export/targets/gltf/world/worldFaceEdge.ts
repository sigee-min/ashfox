/**
 * Build-time per-face 4-edge classification (`_FACE_EDGE`) and outer-edge-aware greedy rectangle
 * merging for world-chunk terrain quads.
 */
import { WORLD_FACE_EDGE } from '../../../../../../../packages/library/sdk/spec/worldManifest';
import type { ChunkVoxelVolume } from './worldChunkVolume';

export interface FaceAxisSpec {
  readonly normal: readonly [number, number, number];
  readonly uAxis: readonly [number, number, number];
  readonly vAxis: readonly [number, number, number];
}

export const FACE_SPECS: readonly FaceAxisSpec[] = [
  { normal: [0, 1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, -1] },
  { normal: [0, -1, 0], uAxis: [1, 0, 0], vAxis: [0, 0, 1] },
  { normal: [0, 0, 1], uAxis: [1, 0, 0], vAxis: [0, 1, 0] },
  { normal: [0, 0, -1], uAxis: [-1, 0, 0], vAxis: [0, 1, 0] },
  { normal: [1, 0, 0], uAxis: [0, 0, -1], vAxis: [0, 1, 0] },
  { normal: [-1, 0, 0], uAxis: [0, 0, 1], vAxis: [0, 1, 0] },
];

import { classifyContact, packFaceEdgeWord } from '../../../../math/faceEdge';
export {
  packFaceEdgeWord,
  unpackFaceEdgeKinds,
  remapFaceEdgeToUv,
  consumeEdgeAwareGreedyRectangle,
} from '../../../../math/faceEdge';
// Each core column has a one-cell halo in X/Z. Only Y needs clipping.
interface Offset {
  readonly column: number;
  readonly y: number;
  readonly index: number;
}
const offset = (vol: ChunkVoxelVolume, column: number, y: number): Offset => ({
  column,
  y,
  index: column * vol.height + y,
});
const layerAt = (vol: ChunkVoxelVolume, index: number, y: number): number =>
  y < 0 || y >= vol.height ? -1 : vol.layers[index]! - 1;
const wet = (vol: ChunkVoxelVolume, col: number, y: number): boolean =>
  y >= 0 && y <= vol.waterTopLy[col]!;

const classifySingleEdge = (
  vol: ChunkVoxelVolume,
  col: number,
  y: number,
  index: number,
  normal: Offset,
  side: Offset,
  layer: number,
  back: number,
  water: boolean,
  submerged: boolean,
): number => {
  const by = y + side.y,
    fy = by + normal.y;
  const beside = layerAt(vol, index + side.index, by);
  const front = layerAt(vol, index + side.index + normal.index, fy);
  if (water) {
    const bc = col + side.column;
    if (front < 0 && wet(vol, bc + normal.column, fy) !== submerged)
      return WORLD_FACE_EDGE.kindWaterContact;
    if (!submerged && beside < 0 && wet(vol, bc, by)) return WORLD_FACE_EDGE.kindWaterContact;
  }
  return classifyContact(vol, front, beside, layer, side.y < 0, back);
};

/** Resolve the five linear offsets once per direction, outside the voxel pass. */
export const faceEdgeClassifier = (vol: ChunkVoxelVolume, faceIdx: number, water = true) => {
  const { normal, uAxis, vAxis } = FACE_SPECS[faceIdx]!;
  const step = ([x, y, z]: FaceAxisSpec['normal'], sign = 1) =>
    offset(vol, sign * (x + z * vol.stride), sign * y);
  const n = step(normal),
    a = step(uAxis, -1),
    b = step(uAxis),
    c = step(vAxis, -1),
    d = step(vAxis);
  return (cx: number, y: number, cz: number, layer: number): number => {
    const col = (cz + 1) * vol.stride + cx + 1,
      index = col * vol.height + y;
    const back = layerAt(vol, index - n.index, y - n.y);
    const submerged = water && wet(vol, col + n.column, y + n.y);
    return packFaceEdgeWord(
      classifySingleEdge(vol, col, y, index, n, a, layer, back, water, submerged),
      classifySingleEdge(vol, col, y, index, n, b, layer, back, water, submerged),
      classifySingleEdge(vol, col, y, index, n, c, layer, back, water, submerged),
      classifySingleEdge(vol, col, y, index, n, d, layer, back, water, submerged),
    );
  };
};
