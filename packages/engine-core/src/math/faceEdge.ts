import { WORLD_FACE_EDGE } from '../../../library/sdk/spec/worldManifest';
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
export const unpackFaceEdgeKinds = (word: number): readonly [number, number, number, number] => [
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

type RectangleKeyAt = (u: number, v: number) => number | null;

const internalSeamsContinue = (
  edgeMask: Uint16Array,
  prevRowCell: number,
  cell: number,
  offset: number,
): boolean => {
  const cellEdge = edgeMask[cell]!;
  if (((edgeMask[prevRowCell]! >>> POS_V_SHIFT) & EDGE_MASK) !== 0) return false;
  if (((cellEdge >>> NEG_V_SHIFT) & EDGE_MASK) !== 0) return false;
  if (offset === 0) return true;
  return ((edgeMask[cell - 1]! >>> POS_U_SHIFT) & EDGE_MASK) === 0 && (cellEdge & EDGE_MASK) === 0;
};

const edgeRowMatches = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  lightMask: Int32Array | undefined,
  prevRowStart: number,
  rowStart: number,
  width: number,
  key: number,
  detailKey: number,
  negU0: number,
  posU0: number,
  row: number,
  keyAt?: RectangleKeyAt,
): boolean => {
  if ((edgeMask[rowStart]! & EDGE_MASK) !== negU0) return false;
  if (((edgeMask[rowStart + width - 1]! >>> POS_U_SHIFT) & EDGE_MASK) !== posU0) return false;
  for (let offset = 0; offset < width; offset += 1) {
    const cell = rowStart + offset;
    if (lightMask && lightMask[cell] !== detailKey) return false;
    if (mask[cell] !== (keyAt ? keyAt(offset, row) : key)) return false;
    if (!internalSeamsContinue(edgeMask, prevRowStart + offset, cell, offset)) return false;
  }
  return true;
};

const canExtendFirstRowCell = (cellEdge: number, negV0: number, row0PosV: number): boolean =>
  (cellEdge & EDGE_MASK) === 0 &&
  ((cellEdge >>> NEG_V_SHIFT) & EDGE_MASK) === negV0 &&
  ((cellEdge >>> POS_V_SHIFT) & EDGE_MASK) === row0PosV;

const measureFirstRowWidth = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  start: number,
  maxW: number,
  key: number,
  detailKey: number,
  negV0: number,
  row0PosV: number,
  lightMask?: Int32Array,
  keyAt?: RectangleKeyAt,
): number => {
  let width = 1;
  let prevEdge = edgeMask[start]!;
  while (width < maxW && ((prevEdge >>> POS_U_SHIFT) & EDGE_MASK) === 0) {
    const cell = start + width;
    if (lightMask && lightMask[cell] !== detailKey) break;
    if (mask[cell] !== (keyAt ? keyAt(width, 0) : key)) break;
    const cellEdge = edgeMask[cell]!;
    if (!canExtendFirstRowCell(cellEdge, negV0, row0PosV)) break;
    prevEdge = cellEdge;
    width += 1;
  }
  return width;
};

const hasUniformTopEdge = (
  edgeMask: Uint16Array,
  rowStart: number,
  width: number,
  posV0: number,
): boolean => {
  for (let offset = 1; offset < width; offset += 1) {
    if (((edgeMask[rowStart + offset]! >>> POS_V_SHIFT) & EDGE_MASK) !== posV0) return false;
  }
  return true;
};

const measureRectHeight = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  stride: number,
  start: number,
  width: number,
  maxH: number,
  key: number,
  detailKey: number,
  negU0: number,
  posU0: number,
  row0PosV: number,
  lightMask?: Int32Array,
  keyAt?: RectangleKeyAt,
): number => {
  let height = 1;
  while (
    row0PosV === 0 &&
    height < maxH &&
    edgeRowMatches(
      mask,
      edgeMask,
      lightMask,
      start + (height - 1) * stride,
      start + height * stride,
      width,
      key,
      detailKey,
      negU0,
      posU0,
      height,
      keyAt,
    )
  ) {
    height += 1;
  }
  return height;
};

/**
 * Consumes a maximal greedy rectangle whose outer edges (`-U, +U, -V, +V`) each carry one uniform
 * edge kind and whose internal seams are all `continue` (0).
 *
 * Returns a single SMI packing `(mergedEdge << 16) | (width << 8) | height` with zero allocation.
 */
export const consumeEdgeAwareGreedyRectangle = (
  mask: Int32Array,
  edgeMask: Uint16Array,
  stride: number,
  start: number,
  maxWidth: number,
  maxHeight: number,
  lightMask?: Int32Array,
  keyAt?: RectangleKeyAt,
): number => {
  const key = mask[start]!;
  const detailKey = lightMask?.[start] ?? 0;
  const startEdge = edgeMask[start]!;
  const negU0 = startEdge & EDGE_MASK;
  const negV0 = (startEdge >>> NEG_V_SHIFT) & EDGE_MASK;
  const row0PosV = (startEdge >>> POS_V_SHIFT) & EDGE_MASK;
  const width = measureFirstRowWidth(
    mask,
    edgeMask,
    start,
    Math.min(maxWidth, 255),
    key,
    detailKey,
    negV0,
    row0PosV,
    lightMask,
    keyAt,
  );
  const posU0 = (edgeMask[start + width - 1]! >>> POS_U_SHIFT) & EDGE_MASK;
  let height = measureRectHeight(
    mask,
    edgeMask,
    stride,
    start,
    width,
    Math.min(maxHeight, 255),
    key,
    detailKey,
    negU0,
    posU0,
    row0PosV,
    lightMask,
    keyAt,
  );
  const topRowStart = start + (height - 1) * stride;
  let posV0 = (edgeMask[topRowStart]! >>> POS_V_SHIFT) & EDGE_MASK;
  if (height > 1 && !hasUniformTopEdge(edgeMask, topRowStart, width, posV0)) {
    height -= 1;
    posV0 = 0;
  }
  for (let row = 0; row < height; row += 1) {
    const from = start + row * stride;
    mask.fill(0, from, from + width);
  }
  return (packFaceEdgeWord(negU0, posU0, negV0, posV0) << 16) | (width << 8) | height;
};
