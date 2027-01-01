import { blockSalt } from '../../../math/blockHash';
import { nearestSection } from '../../../math/terrainMask';
import type { WorldIntent } from '../../../project/world/intent';
import { patchValue } from './surfaceMix';
import type { WorldTerrain } from './terrain';
import {
  RegionalFailure,
  type CoverCell,
  type GroundFamily,
  type SurfaceCover,
  type RegionalPlan,
  type RegionalTile,
} from './types';

const SIDE = 16;
type Rows = Map<number, Map<number, CoverCell>>;
type Rule = NonNullable<WorldIntent['covers']>[number];

// The smaller signed distance to the exterior and to a hole is 1-Lipschitz.
// A cell beyond the half diagonal cannot contain an eligible sample.
function place(
  rows: Rows,
  terrain: WorldTerrain,
  rule: Rule,
  resolve: (rule: Rule) => GroundFamily,
  iRule: number,
) {
  const {
    bounds,
    tileBlocks,
    offsetX: x,
    offsetZ: z,
    work,
    spec: { blockMeters: bm },
  } = terrain;
  const box = rule.ring?.bounds;
  // Boundary tiles also sample the padding outside the authored domain.
  const first = (low: number) => Math.floor(low / tileBlocks) * tileBlocks;
  const last = (high: number) => first(high) + tileBlocks - 1;
  const left = Math.floor(Math.max(first(bounds.minX), (box?.minX ?? -Infinity) / bm - x) / SIDE);
  const right = Math.floor(Math.min(last(bounds.maxX), (box?.maxX ?? Infinity) / bm - x) / SIDE);
  const back = Math.floor(Math.max(first(bounds.minZ), (box?.minZ ?? -Infinity) / bm - z) / SIDE);
  const front = Math.floor(Math.min(last(bounds.maxZ), (box?.maxZ ?? Infinity) / bm - z) / SIDE);
  if (right < left || front < back) return;
  const { ring, exclude, elevation, water_depth, fade } = rule;
  const points = (ring?.points.length ?? 0) + (exclude?.points.length ?? 0);
  work.charge((right - left + 1) * (front - back + 1) + points, 0, points * 128 + 256);
  const entry = {
    ring,
    exclude,
    elevation,
    water_depth,
    fade,
    family: resolve(rule),
    patch: rule.patch ?? 4,
    salt: blockSalt('cover', terrain.seed) ^ iRule,
  };
  const radius = 1000 * bm * SIDE * Math.SQRT1_2;
  for (let j = back; j <= front; j++) {
    const v = (z + (j + 0.5) * SIDE) * bm;
    for (let i = left; i <= right; i++) {
      const u = (x + (i + 0.5) * SIDE) * bm;
      if (marginOf(entry, u, v) < -radius) continue;
      append(rows, terrain, i, j, entry);
    }
  }
}

// One sample consults exactly one list. Reserve the longest scan before
// extending it, including the index and each retained rule reference.
function append(rows: Rows, { work }: WorldTerrain, i: number, j: number, entry: SurfaceCover) {
  let row = rows.get(j);
  if (!row) {
    work.charge(1, 0, 128);
    rows.set(j, (row = new Map()));
  }
  let cell = row.get(i);
  if (!cell) {
    work.charge(1, 0, 256);
    row.set(i, (cell = { wet: [], dry: [] }));
  }
  const list = entry.water_depth ? cell.wet : cell.dry;
  const longest = Math.max(cell.wet.length, cell.dry.length);
  work.charge(1 + (list.length === longest ? SIDE * SIDE : 0), 0, 16);
  list.push(entry);
}

export function indexCover(
  terrain: WorldTerrain,
  rules: readonly Rule[],
  resolve: (rule: Rule) => GroundFamily,
) {
  const rows: Rows = new Map();
  for (const [i, rule] of rules.entries()) {
    try {
      place(rows, terrain, rule, resolve, i);
    } catch (error) {
      if (error instanceof RegionalFailure)
        throw new RegionalFailure({ ...error.detail, span: rule.span });
      throw error;
    }
  }
  return { rows, x: terrain.offsetX, z: terrain.offsetZ };
}

// Signed distance, in millimetres, to the nearest included or excluded outline.
function marginOf(rule: SurfaceCover, x: number, z: number) {
  if (!rule.ring) return Infinity;
  const edge = nearestSection(rule.ring, x, z).distance;
  return (
    1000 * (rule.exclude ? Math.min(edge, -nearestSection(rule.exclude, x, z).distance) : edge)
  );
}

export function covering(
  plan: RegionalPlan,
  x: number,
  z: number,
  high: number,
  water: RegionalTile['media'][number],
) {
  const index = plan.ground.cover;
  if (!index || high <= plan.field.floor) return;
  const { blockMeters: bm } = plan.terrain;
  const cell = index.rows.get(Math.floor(z / SIDE))?.get(Math.floor(x / SIDE));
  if (!cell) return;
  const wet = water?.find((run) => run.low === high);
  const depth = wet ? wet.surface - high : 0;
  const u = x + index.x,
    v = z + index.z;
  const mm = Math.round(1000 * bm);
  const submerged = depth > 0;
  const value = submerged
    ? (depth * mm) / 2
    : (high * mm) / 2 - Math.round(plan.terrain.seaLevelMeters * 1000);
  for (const rule of submerged ? cell.wet : cell.dry) {
    const band = rule.water_depth ?? rule.elevation;
    if (band && (value < band[0] || value >= band[1])) continue;
    const margin = marginOf(rule, (u + 0.5) * bm, (v + 0.5) * bm);
    if (margin <= 0) continue;
    const edge = band ? Math.min(margin, value - band[0], band[1] - value) : margin;
    if (
      !rule.fade ||
      edge >= rule.fade ||
      patchValue(rule.salt, rule.patch, u, v) < edge / rule.fade
    )
      return rule;
  }
}
