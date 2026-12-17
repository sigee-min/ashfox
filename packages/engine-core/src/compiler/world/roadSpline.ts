const pointSegDistSq = (
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
): number => {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  if (len2 <= 1e-8) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vz) / len2));
  const dx = p[0] - (a[0] + vx * t);
  const dz = p[1] - (a[1] + vz * t);
  return dx * dx + dz * dz;
};

const markDouglasPeucker = (
  pts: readonly (readonly [number, number])[],
  start: number,
  end: number,
  epsSq: number,
  keep: Uint8Array,
): void => {
  if (end <= start + 1) return;
  let bestIdx = -1;
  let bestDistSq = 0;
  const a = pts[start]!;
  const b = pts[end]!;
  for (let i = start + 1; i < end; i += 1) {
    const d2 = pointSegDistSq(pts[i]!, a, b);
    if (d2 > bestDistSq) {
      bestDistSq = d2;
      bestIdx = i;
    }
  }
  if (bestIdx >= 0 && bestDistSq > epsSq) {
    keep[bestIdx] = 1;
    markDouglasPeucker(pts, start, bestIdx, epsSq, keep);
    markDouglasPeucker(pts, bestIdx, end, epsSq, keep);
  }
};

const simplifyAndSubdivide2d = (
  raw: readonly (readonly [number, number])[],
  eps: number,
  maxCtrlSpan: number,
): [number, number][] => {
  const dedup: [number, number][] = [];
  for (const [x, z] of raw) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(x - prev[0], z - prev[1]) > 1e-4) dedup.push([x, z]);
  }
  if (dedup.length <= 2) return dedup;
  const keep = new Uint8Array(dedup.length);
  keep[0] = 1;
  keep[dedup.length - 1] = 1;
  markDouglasPeucker(dedup, 0, dedup.length - 1, eps * eps, keep);
  const simplified: [number, number][] = [];
  for (let i = 0; i < dedup.length; i += 1) {
    if (keep[i]) simplified.push(dedup[i]!);
  }
  const out: [number, number][] = [simplified[0]!];
  for (let i = 1; i < simplified.length; i += 1) {
    const a = simplified[i - 1]!;
    const b = simplified[i]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const splits = Math.max(1, Math.ceil(len / maxCtrlSpan));
    for (let s = 1; s <= splits; s += 1) {
      const t = s / splits;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
};

const evalCentripetalCatmullRom = (
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number],
  u: number,
): [number, number] => {
  const dt0 = Math.max(1e-3, Math.sqrt(Math.hypot(p1[0] - p0[0], p1[1] - p0[1])));
  const dt1 = Math.max(1e-3, Math.sqrt(Math.hypot(p2[0] - p1[0], p2[1] - p1[1])));
  const dt2 = Math.max(1e-3, Math.sqrt(Math.hypot(p3[0] - p2[0], p3[1] - p2[1])));
  const t1 = dt0;
  const t2 = t1 + dt1;
  const t3 = t2 + dt2;
  const t = t1 + u * dt1;
  const lerp2 = (
    a: readonly [number, number],
    b: readonly [number, number],
    ta: number,
    tb: number,
  ): [number, number] => {
    const w = (t - ta) / Math.max(1e-5, tb - ta);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  const a1 = lerp2(p0, p1, 0, t1);
  const a2 = lerp2(p1, p2, t1, t2);
  const a3 = lerp2(p2, p3, t2, t3);
  const b1 = lerp2(a1, a2, 0, t2);
  const b2 = lerp2(a2, a3, t1, t3);
  return lerp2(b1, b2, t1, t2);
};

const sampleCatmullRomCurve = (
  ctrl: readonly (readonly [number, number])[],
  cellSize: number,
): [number, number][] => {
  if (ctrl.length <= 2) return ctrl.map(([x, z]) => [x, z]);
  const n = ctrl.length;
  const head: [number, number] = [ctrl[0]![0] * 2 - ctrl[1]![0], ctrl[0]![1] * 2 - ctrl[1]![1]];
  const tail: [number, number] = [
    ctrl[n - 1]![0] * 2 - ctrl[n - 2]![0],
    ctrl[n - 1]![1] * 2 - ctrl[n - 2]![1],
  ];
  const dense: [number, number][] = [[ctrl[0]![0], ctrl[0]![1]]];
  const stepHint = Math.max(0.45, Math.min(1.5, cellSize * 0.4));
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = i === 0 ? head : ctrl[i - 1]!;
    const p1 = ctrl[i]!;
    const p2 = ctrl[i + 1]!;
    const p3 = i + 2 >= n ? tail : ctrl[i + 2]!;
    const steps = Math.max(4, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) / stepHint));
    for (let s = 1; s <= steps; s += 1) {
      dense.push(evalCentripetalCatmullRom(p0, p1, p2, p3, s / steps));
    }
  }
  return dense;
};

export const roadSegmentCount = (length: number, cellSize: number) => {
  const step = Math.max(1.25, Math.min(Math.max(2.5, cellSize * 0.5), length / 180));
  return Math.max(1, Math.round(length / step));
};

export const resampleByArcLength2d = (
  dense: readonly (readonly [number, number])[],
  cellSize: number,
): [number, number][] => {
  if (dense.length <= 2) return dense.map(([x, z]) => [x, z]);
  const arc = new Float64Array(dense.length);
  for (let i = 1; i < dense.length; i += 1) {
    const a = dense[i - 1]!;
    const b = dense[i]!;
    arc[i] = arc[i - 1]! + Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const totalLen = arc[dense.length - 1]!;
  if (totalLen <= 1e-4) return [[dense[0]![0], dense[0]![1]]];
  const count = roadSegmentCount(totalLen, cellSize) + 1;
  const out: [number, number][] = [[dense[0]![0], dense[0]![1]]];
  let cursor = 1;
  for (let k = 1; k < count - 1; k += 1) {
    const targetS = (k / (count - 1)) * totalLen;
    while (cursor < dense.length - 1 && arc[cursor]! < targetS) cursor += 1;
    const prevS = arc[cursor - 1]!;
    const span = Math.max(1e-6, arc[cursor]! - prevS);
    const t = Math.max(0, Math.min(1, (targetS - prevS) / span));
    const a = dense[cursor - 1]!;
    const b = dense[cursor]!;
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }
  const last = dense[dense.length - 1]!;
  out.push([last[0], last[1]]);
  return out;
};

const relaxControlPoints2d = (pts: [number, number][], passes: number): [number, number][] => {
  const out: [number, number][] = pts.map(([x, z]) => [x, z]);
  for (let p = 0; p < passes; p += 1) {
    for (let i = 1; i < out.length - 1; i += 1) {
      const a = out[i - 1]!;
      const b = out[i]!;
      const c = out[i + 1]!;
      out[i] = [a[0] * 0.25 + b[0] * 0.5 + c[0] * 0.25, a[1] * 0.25 + b[1] * 0.5 + c[1] * 0.25];
    }
  }
  return out;
};

const isSegmentBlocked = (
  a: readonly [number, number],
  b: readonly [number, number],
  isBlocked: (x: number, z: number) => boolean,
  step: number,
): boolean => {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(1, Math.ceil(len / step));
  for (let s = 0; s <= n; s += 1) {
    const t = s / n;
    if (isBlocked(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return true;
  }
  return false;
};

const isPolylineBlocked = (
  pts: readonly (readonly [number, number])[],
  isBlocked: (x: number, z: number) => boolean,
  cellSize: number,
): boolean => {
  const step = Math.max(0.5, cellSize * 0.5);
  for (let i = 0; i < pts.length; i += 1) {
    if (isBlocked(pts[i]![0], pts[i]![1])) return true;
    if (i > 0 && isSegmentBlocked(pts[i - 1]!, pts[i]!, isBlocked, step)) return true;
  }
  return false;
};

// Walk grid boundaries so a short crossing near a cell corner cannot fall between samples.
export const crossesSolid = (
  a: readonly [number, number],
  b: readonly [number, number],
  cellSize: number,
  size: number,
  solid: (x: number, z: number) => boolean,
) => {
  const grid = (v: number) => (v + size / 2) / cellSize;
  const x = grid(a[0]),
    z = grid(a[1]);
  const dx = grid(b[0]) - x,
    dz = grid(b[1]) - z;
  const sx = Math.sign(dx),
    sz = Math.sign(dz);
  let gx = Math.round(x),
    gz = Math.round(z);
  const endX = Math.round(grid(b[0])),
    endZ = Math.round(grid(b[1]));
  while (gx !== endX || gz !== endZ) {
    const tx = gx === endX ? Infinity : (gx + sx * 0.5 - x) / dx;
    const tz = gz === endZ ? Infinity : (gz + sz * 0.5 - z) / dz;
    if (tx <= tz) gx += sx;
    if (tz <= tx) gz += sz;
    if (solid(gx * cellSize - size / 2, gz * cellSize - size / 2)) return true;
  }
  return false;
};

/** Converts a 16-dir A* polyline into a Douglas-Peucker + Centripetal Catmull-Rom + arc-length resampled spline. */
export const smoothLegToSpline = (
  raw: readonly (readonly [number, number])[],
  cellSize: number,
  width: number,
  isBlocked: (x: number, z: number) => boolean,
  solid: (x: number, z: number) => boolean,
  size: number,
): [number, number][] | null => {
  const clear = (pts: readonly (readonly [number, number])[]) =>
    pts.length > 0 &&
    !solid(...pts[0]!) &&
    pts.every((p, i) => !i || !crossesSolid(pts[i - 1]!, p, cellSize, size, solid));
  const eps = Math.max(2.0, Math.min(cellSize * 2.8, width * 0.7));
  const maxCtrlSpan = Math.max(12, cellSize * 7);
  const ctrl = relaxControlPoints2d(simplifyAndSubdivide2d(raw, eps, maxCtrlSpan), 2);
  const smoothed = resampleByArcLength2d(sampleCatmullRomCurve(ctrl, cellSize), cellSize);
  if (!isPolylineBlocked(smoothed, isBlocked, cellSize) && clear(smoothed)) return smoothed;
  const tightCtrl = simplifyAndSubdivide2d(
    raw,
    Math.min(1.0, cellSize * 0.6),
    Math.max(8, cellSize * 4),
  );
  const tight = resampleByArcLength2d(sampleCatmullRomCurve(tightCtrl, cellSize), cellSize);
  if (!isPolylineBlocked(tight, isBlocked, cellSize) && clear(tight)) return tight;
  // Repulsion and water are soft costs. Only solid obstacles invalidate the original route.
  const resampled = resampleByArcLength2d(raw, cellSize);
  if (clear(resampled)) return resampled;
  return clear(raw) ? raw.map(([x, z]) => [x, z]) : null;
};
