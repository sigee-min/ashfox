import { DRY_WATER_LEVEL } from './waterSurface';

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
  floors: readonly number[] = [],
): void => {
  let start = 0;
  while (start < out.length - 1) {
    let end = start + 1;
    let hasFloor = false;
    while (end < out.length - 1 && !locked[end]) {
      if (floors.length && floors[end]! > DRY_WATER_LEVEL) hasFloor = true;
      end++;
    }
    if (hasFloor) {
      const forward = floorLimit(out, floors, start, end, 1, limit);
      const feasible = floorLimit(out, floors, end, start, -1, forward);
      clampLockedSpan(out, start, end, feasible);
      raiseToFloors(out, floors, start, end, 1, feasible);
      raiseToFloors(out, floors, end, start, -1, feasible);
    } else clampLockedSpan(out, start, end, limit);
    start = end;
  }
};

// Each floor raises its neighbours by at most the permitted rise per edge.
// When a floor cannot be reached from a fixed anchor, preserve both heights
// and relax the slope just enough for this span.
const floorLimit = (
  out: RoadPoint[],
  floors: readonly number[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
) => {
  let distance = 0;
  for (let i = start + step; i !== end; i += step) {
    const p = out[i]!,
      prev = out[i - step]!;
    distance += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    if (distance > 0) limit = Math.max(limit, (floors[i]! - out[start]![1]) / distance);
  }
  return limit;
};

const raiseToFloors = (
  out: RoadPoint[],
  floors: readonly number[],
  start: number,
  end: number,
  step: 1 | -1,
  limit: number,
) => {
  let min = -Infinity;
  for (let i = start + step; i !== end; i += step) {
    const p = out[i]!,
      prev = out[i - step]!;
    min = Math.max(floors[i]!, min - limit * Math.hypot(p[0] - prev[0], p[2] - prev[2]));
    p[1] = Math.max(p[1], min);
  }
};
