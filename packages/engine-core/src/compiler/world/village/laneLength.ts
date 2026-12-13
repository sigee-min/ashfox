import type { WorldCompiledLane } from '../contract';

/** Horizontal distance along a compiled lane, independent of elevation. */
export const laneLength = (points: WorldCompiledLane['points']): number => {
  let len = 0;
  for (let i = 1; i < points.length; i += 1) {
    const [a, b] = [points[i - 1]!, points[i]!];
    len += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  return len;
};
