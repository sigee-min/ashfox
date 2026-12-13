type RoadPoint = [number, number, number];

const clampEdge = (cur: RoadPoint, anchor: RoadPoint, limit: number): boolean => {
  const delta = Math.hypot(cur[0] - anchor[0], cur[2] - anchor[2]) * limit;
  const height = Math.max(anchor[1] - delta, Math.min(anchor[1] + delta, cur[1]));
  if (Object.is(height, cur[1])) return false;
  cur[1] = height;
  return true;
};

const sweep = (
  out: RoadPoint[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
): boolean => {
  let changed = false;
  for (let i = start + step; i !== end; i += step) {
    if (clampEdge(out[i]!, out[i - step]!, limit)) changed = true;
  }
  return changed;
};

const clampLockedSpan = (out: RoadPoint[], a: number, b: number, limit: number): void => {
  if (b - a <= 1) return;
  let spanLen = 0;
  for (let i = a + 1; i <= b; i += 1) {
    spanLen += Math.hypot(out[i]![0] - out[i - 1]![0], out[i]![2] - out[i - 1]![2]);
  }
  const dy = Math.abs(out[b]![1] - out[a]![1]);
  const effLimit = spanLen > 1e-3 ? Math.max(limit, (dy / spanLen) * 1.001) : limit;
  for (let pass = 0; pass < 16; pass += 1) {
    const forward = sweep(out, a, b, 1, effLimit);
    const backward = sweep(out, b, a, -1, effLimit);
    if (!forward && !backward) break;
  }
};

export const clampPolylineSlopes = (
  out: RoadPoint[],
  limit: number,
  locked: readonly boolean[],
): void => {
  let start = 0;
  while (start < out.length - 1) {
    let end = start + 1;
    while (end < out.length - 1 && !locked[end]) end += 1;
    clampLockedSpan(out, start, end, limit);
    start = end;
  }
};
