type RectangleMask = Int32Array | Uint32Array;

const rowMatches = (
  mask: RectangleMask,
  detail: Int32Array | undefined,
  start: number,
  width: number,
  key: number,
  detailKey: number,
): boolean => {
  for (let offset = 0; offset < width; offset += 1) {
    const cell = start + offset;
    if (mask[cell] !== key || (detail && detail[cell] !== detailKey)) return false;
  }
  return true;
};

/** Consumes the widest matching run at an occupied cell, then extends it down matching rows. */
export const consumeGreedyRectangle = (
  mask: RectangleMask,
  stride: number,
  start: number,
  maxWidth: number,
  maxHeight: number,
  detail?: Int32Array,
): number => {
  const key = mask[start]!;
  const detailKey = detail?.[start] ?? 0;
  let width = 1;
  while (
    width < maxWidth &&
    mask[start + width] === key &&
    (!detail || detail[start + width] === detailKey)
  ) {
    width += 1;
  }
  let height = 1;
  while (
    height < maxHeight &&
    rowMatches(mask, detail, start + height * stride, width, key, detailKey)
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
