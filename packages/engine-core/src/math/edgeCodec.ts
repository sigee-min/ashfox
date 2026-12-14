import { WORLD_FACE_EDGE } from '../../../library/sdk/spec/worldManifest';

export const EDGE_MASK = 7;
export const POS_U_SHIFT = WORLD_FACE_EDGE.bitsPerEdge;
export const NEG_V_SHIFT = WORLD_FACE_EDGE.bitsPerEdge * 2;
export const POS_V_SHIFT = WORLD_FACE_EDGE.bitsPerEdge * 3;

/** Unpacks a 12-bit edge word into `[negU, posU, negV, posV]`. */
export const unpackFaceEdgeKinds = (word: number): readonly [number, number, number, number] => [
  word & EDGE_MASK,
  (word >>> POS_U_SHIFT) & EDGE_MASK,
  (word >>> NEG_V_SHIFT) & EDGE_MASK,
  (word >>> POS_V_SHIFT) & EDGE_MASK,
];
