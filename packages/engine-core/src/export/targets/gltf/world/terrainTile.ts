import type { WorldHeightfield } from '../../../../compiler/world/contract';
import { fbm2d } from '../../../../compiler/world/noise';
import { visitNearest } from '../../../../textures/procedural/cutout';
import type { SurfaceBlock } from './worldSurfaceTable';

type Profile = WorldHeightfield['biomeProfiles'][number];
type Condition = NonNullable<Profile['rules'][number]['when']>;
const distances = new WeakMap<WorldHeightfield, Float64Array>();

const distanceToWater = (hf: WorldHeightfield, i: number) => {
  const hit = distances.get(hf);
  if (hit) return hit[i]!;
  const n = hf.gridSize;
  const values = new Float64Array(n * n);
  const wet = (j: number) => hf.waterLevel[j]! > hf.heights[j]! + 0.05;
  const any = visitNearest(n, wet, (a, b) => {
    values[a] = hf.cellSize * Math.hypot((a % n) - (b % n), Math.floor(a / n) - Math.floor(b / n));
  });
  if (!any) values.fill(Infinity);
  distances.set(hf, values);
  return values[i]!;
};

const within = (range: readonly number[] | undefined, value: number) =>
  !range || (value >= range[0]! && value <= range[1]!);
const intervals = (
  r: Condition,
  hf: WorldHeightfield,
  i: number,
  ny: number,
  alt: number,
  noise: number,
) =>
  within(r.height, alt) &&
  within(r.noise, noise) &&
  within(r.moisture, hf.moisture[i]!) &&
  (!r.slope || within(r.slope, (Math.acos(Math.min(1, ny)) * 180) / Math.PI)) &&
  (!r.distance_to_water || within(r.distance_to_water, distanceToWater(hf, i)));

const relief = (r: Condition, ny: number, alt: number, river: number) =>
  ny < (r.normal_below ?? Infinity) &&
  ny >= (r.normal_min ?? -Infinity) &&
  river >= (r.river_min ?? -Infinity) &&
  alt > (r.altitude_above ?? -Infinity) &&
  alt < (r.altitude_below ?? Infinity) &&
  alt <= (r.altitude_max ?? Infinity);

const texture = (r: Condition, patch: number, detail: number, strata: number) =>
  patch > (r.noise_above ?? -Infinity) &&
  patch < (r.noise_below ?? Infinity) &&
  detail > (r.detail_above ?? -Infinity) &&
  strata > (r.strata_above ?? -Infinity) &&
  strata < (r.strata_below ?? Infinity);

export const terrainTile = (
  profile: Profile,
  hf: WorldHeightfield,
  i: number,
  { wx, wz, y, seed }: SurfaceBlock,
) => {
  const { rules, start } = profile;
  const river = hf.riverMask[i]!;
  const first = start && (river <= start.river[0] || river >= start.river[1]) ? start.skip : 0;
  if (first === rules.length - 1) return rules[first]!.tile;
  const detail = Math.min(1, Math.max(0, fbm2d(wx * 0.08, wz * 0.08, seed + 719, 2) * 0.5 + 0.5));
  const patch = fbm2d(wx * 0.03, wz * 0.03, seed + 311, 2);
  const strata = profile.grain
    ? Math.sin((y + patch * 5.5) * 0.42) + 0.45 * Math.cos((y - detail * 3) * 0.19)
    : 0;
  const ny = Math.max(0.01, hf.normals[i * 3 + 1]!);
  const alt = y + 1 - hf.seaLevel;
  for (let n = first; n < rules.length; n++) {
    const { tile, when: r } = rules[n]!;
    if (
      !r ||
      (relief(r, ny, alt, river) &&
        texture(r, patch, detail, strata) &&
        intervals(r, hf, i, ny, alt, patch))
    )
      return tile;
  }
  throw new Error('Missing terrain fallback in ' + profile.id);
};
