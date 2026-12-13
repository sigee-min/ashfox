const clampLockedSpan = (
  out: [number, number, number][],
  a: number,
  b: number,
  limit: number,
): void => {
  if (b - a <= 1) return;
  let spanLen = 0;
  for (let i = a + 1; i <= b; i += 1) {
    spanLen += Math.hypot(out[i]![0] - out[i - 1]![0], out[i]![2] - out[i - 1]![2]);
  }
  const dy = Math.abs(out[b]![1] - out[a]![1]);
  const effLimit = spanLen > 1e-3 ? Math.max(limit, (dy / spanLen) * 1.001) : limit;
  for (let pass = 0; pass < 16; pass += 1) {
    for (let i = a + 1; i < b; i += 1) {
      const prev = out[i - 1]!;
      const cur = out[i]!;
      const dPrev = Math.hypot(cur[0] - prev[0], cur[2] - prev[2]) * effLimit;
      cur[1] = Math.max(prev[1] - dPrev, Math.min(prev[1] + dPrev, cur[1]));
    }
    for (let i = b - 1; i > a; i -= 1) {
      const next = out[i + 1]!;
      const cur = out[i]!;
      const dNext = Math.hypot(cur[0] - next[0], cur[2] - next[2]) * effLimit;
      cur[1] = Math.max(next[1] - dNext, Math.min(next[1] + dNext, cur[1]));
    }
  }
};

export const clampPolylineSlopes = (
  out: [number, number, number][],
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
