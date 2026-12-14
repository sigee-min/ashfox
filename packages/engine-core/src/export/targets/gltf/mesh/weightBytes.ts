/**
 * Quantizes a 4-weight skin tuple to normalized UNSIGNED_BYTE values whose sum is exactly
 * 255 (largest remainder; ties resolve to the lower slot). Negative or non-finite weights
 * count as 0; an all-zero tuple binds fully to the first slot.
 */
export const quantizeWeightBytes = (
  weights: readonly [number, number, number, number],
): [number, number, number, number] => {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const total = clean.reduce((sum, w) => sum + w, 0);
  if (total <= 0) return [255, 0, 0, 0];
  const scaled = clean.map((w) => (w / total) * 255);
  const bytes = scaled.map(Math.floor);
  let remaining = 255 - bytes.reduce((sum, b) => sum + b, 0);
  const order = [0, 1, 2, 3].sort(
    (left, right) =>
      scaled[right]! - bytes[right]! - (scaled[left]! - bytes[left]!) || left - right,
  );
  for (const slot of order) {
    if (remaining <= 0) break;
    bytes[slot] += 1;
    remaining -= 1;
  }
  return [bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!];
};
