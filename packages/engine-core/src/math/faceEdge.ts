import { WORLD_FACE_EDGE } from '../../../library/sdk/spec/lightBake';
const EDGE_MASK = 7;
const POS_U_SHIFT = WORLD_FACE_EDGE.bitsPerEdge;
const NEG_V_SHIFT = WORLD_FACE_EDGE.bitsPerEdge * 2;
const POS_V_SHIFT = WORLD_FACE_EDGE.bitsPerEdge * 3;

/** Packs four 3-bit edge kinds (`-U, +U, -V, +V`) into one 12-bit word (bits 12..15 zero). */
export const packFaceEdgeWord = (negU: number, posU: number, negV: number, posV: number): number =>
  (negU & EDGE_MASK) |
  ((posU & EDGE_MASK) << POS_U_SHIFT) |
  ((negV & EDGE_MASK) << NEG_V_SHIFT) |
  ((posV & EDGE_MASK) << POS_V_SHIFT);

/** Unpacks a 12-bit edge word into `[negU, posU, negV, posV]`. */
const unpackFaceEdgeKinds = (word: number): readonly [number, number, number, number] => [
  word & EDGE_MASK,
  (word >>> POS_U_SHIFT) & EDGE_MASK,
  (word >>> NEG_V_SHIFT) & EDGE_MASK,
  (word >>> POS_V_SHIFT) & EDGE_MASK,
];

/** Splits a 12-bit edge word into its little-endian `VEC2 UNSIGNED_BYTE` attribute pair. */
const packFaceEdgeBytes = (word: number): readonly [number, number] => [
  word & 0xff,
  (word >>> 8) & 0x0f,
];

/**
 * Remaps slice-space `(negU, posU, negV, posV)` and metre extents `[extentU, extentV]` into
 * `TEXCOORD_0` UV space so the fragment shader computes `edgeDist = (uv, extent - uv)`.
 */
export const remapFaceEdgeToUv = (
  word: number,
  extentU: number,
  extentV: number,
  rot90: boolean,
  flipV: boolean,
): { readonly edge: readonly [number, number]; readonly st: readonly [number, number] } => {
  const [negU, posU, negV, posV] = unpackFaceEdgeKinds(word);
  const stU = Math.max(1, Math.min(255, Math.round(rot90 ? extentV : extentU)));
  const stV = Math.max(1, Math.min(255, Math.round(rot90 ? extentU : extentV)));
  const uvWord = rot90
    ? packFaceEdgeWord(negV, posV, negU, posU)
    : flipV
      ? packFaceEdgeWord(negU, posU, posV, negV)
      : word;
  return { edge: packFaceEdgeBytes(uvWord), st: [stU, stV] };
};

export const classifyContact = (
  vol: { readonly surfaceFlags: readonly { readonly natural: boolean }[] },
  front: number,
  beside: number,
  layer: number,
  bottom: boolean,
  back: number,
): number => {
  const natural = vol.surfaceFlags[layer]?.natural;
  if (!natural && bottom && vol.surfaceFlags[beside]?.natural)
    return WORLD_FACE_EDGE.kindGroundContact;
  if (front >= 0)
    return !natural && vol.surfaceFlags[front]?.natural
      ? WORLD_FACE_EDGE.kindGroundContact
      : WORLD_FACE_EDGE.kindConcave;
  if (beside === layer) return WORLD_FACE_EDGE.kindContinue;
  if (beside >= 0)
    return !natural && vol.surfaceFlags[beside]?.natural
      ? WORLD_FACE_EDGE.kindGroundContact
      : WORLD_FACE_EDGE.kindMaterialChange;
  return back >= 0 ? WORLD_FACE_EDGE.kindConvex : WORLD_FACE_EDGE.kindOpen;
};

