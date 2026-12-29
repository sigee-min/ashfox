import { terrainAxis } from '../../../math/terrainAxis';
import type { TerrainVolume } from './schema';

export function checkAxis(
  xs: readonly number[] | undefined,
  zs: readonly number[] | undefined,
  rows: readonly (readonly number[] | undefined)[],
) {
  const n = xs?.length ?? 0;
  if (n < 2 || n > 16 || zs?.length !== n || rows.some((row) => row?.length !== n))
    return 'needs 2 to 16 matching controls';
  if (xs!.some((x, i) => i > 0 && x === xs![i - 1] && zs[i] === zs[i - 1]))
    return 'has coincident consecutive controls';
}

function points(v: TerrainVolume) {
  let length = 0;
  const axis = terrainAxis(v.axis_x!, v.axis_z!, (mix) => ({
    radius: mix(v.width!),
    floor: 2 * mix(v.floor!),
    clearance: 2 * mix(v.headroom!),
    depth: v.depth ? 2 * mix(v.depth) : 0,
    bank: v.bank ? mix(v.bank) : 0,
    exponent: v.falloff ? mix(v.falloff) : 1,
    length: 0,
  }));
  for (let i = 1; i < axis.length; i++) {
    const a = axis[i - 1]!,
      b = axis[i]!;
    length += Math.hypot(b.x - a.x, b.z - a.z);
    b.length = length;
  }
  return axis;
}

export function sweepOf(
  v: TerrainVolume,
  invalid: (reason: string) => undefined,
): TerrainVolume['sweep'] {
  const required = [v.axis_x, v.axis_z, v.width, v.floor, v.headroom];
  const extras = [v.depth, v.bank, v.falloff].filter((row) => row !== undefined);
  if (v.shape !== 'sweep') {
    if (required.some(Boolean) || extras.length || v.lining || v.fade)
      invalid('has profile fields without a sweep');
    if (v.shape === 'landing' && (v.op !== 'union' || v.noise))
      invalid('needs a flat union landing without noise');
    return;
  }
  if (v.op !== 'subtract') return invalid('needs a subtract operation for a sweep');
  if (v.depth && !v.bank && !v.fade) return invalid('needs bank or fade to shape the incision');
  const error = checkAxis(v.axis_x, v.axis_z, [...required.slice(2), ...extras]);
  if (error) return invalid(error);
  const axis = points(v);
  const length = axis.at(-1)!.length;
  if (2 * (v.fade ?? 0) > length) return invalid('has overlapping endpoint fades');
  const lining = v.lining ?? 0;
  const edges = [];
  for (let i = 1; i < axis.length; i++) {
    const a = axis[i - 1]!,
      b = axis[i]!;
    const r = Math.max(a.radius, b.radius) + lining / 2;
    const minX = Math.floor(Math.min(a.x, b.x) - r),
      maxX = Math.ceil(Math.max(a.x, b.x) + r);
    const minZ = Math.floor(Math.min(a.z, b.z) - r),
      maxZ = Math.ceil(Math.max(a.z, b.z) + r);
    if (minX < v.low[0] || maxX > v.high[0] || minZ < v.low[2] || maxZ > v.high[2])
      return invalid('extends outside its horizontal bounds');
    edges.push({ id: v.name + '/' + i, a, b, minX, maxX, minZ, maxZ });
  }
  if (
    axis.some(
      (p) =>
        p.floor - lining < v.low[1] ||
        p.floor + p.clearance + lining > v.high[1] ||
        p.depth > p.clearance,
    )
  )
    return invalid('exceeds its vertical bounds or clearance');
  return { edges, length };
}
