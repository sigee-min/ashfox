type RectangleMask = Int32Array | Uint32Array;
/** Expected primary key at a rectangle-local offset; null forbids that offset. */
type RectangleKeyAt = (u: number, v: number) => number | null;

const rowMatches = (
  mask: RectangleMask,
  detail: Int32Array | undefined,
  start: number,
  width: number,
  key: number,
  detailKey: number,
  row: number,
  keyAt?: RectangleKeyAt,
): boolean => {
  for (let offset = 0; offset < width; offset += 1) {
    const cell = start + offset;
    if (detail && detail[cell] !== detailKey) return false;
    if (mask[cell] !== (keyAt ? keyAt(offset, row) : key)) return false;
  }
  return true;
};

/**
 * Consumes the widest matching run at an occupied cell, then extends it down matching rows.
 * A caller may project its primary key across the rectangle; the detail key must still match.
 */
export const consumeGreedyRectangle = (
  mask: RectangleMask,
  stride: number,
  start: number,
  maxWidth: number,
  maxHeight: number,
  detail?: Int32Array,
  keyAt?: RectangleKeyAt,
): number => {
  const key = mask[start]!;
  const detailKey = detail?.[start] ?? 0;
  let width = 1;
  while (
    width < maxWidth &&
    (!detail || detail[start + width] === detailKey) &&
    mask[start + width] === (keyAt ? keyAt(width, 0) : key)
  ) {
    width += 1;
  }
  let height = 1;
  while (
    height < maxHeight &&
    rowMatches(mask, detail, start + height * stride, width, key, detailKey, height, keyAt)
  ) {
    height += 1;
  }
  for (let row = 0; row < height; row += 1) {
    const from = start + row * stride;
    mask.fill(0, from, from + width);
  }
  // Both callers bound their dimensions to 16 bits. Leave the secondary mask untouched.
  return (width << 16) | height;
};
