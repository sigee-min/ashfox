import { compareText } from '@ashfox/internal-contracts';
import { worldPointOf, type WorldPose } from '../../../animation/worldPose';
import type { IntVec3 } from '../../../project/structure/contract';
import { add3, addScaled3, length3, scale3, sub3 } from '../../../math/vec3';
import type { ModelAabb, ModelCollider } from '../../../model/collider';
import type { Vec3 } from '../../../model/identity';
import type {
  RegionTile,
  RegionTerrainSpec,
  SignedCell,
  WaterKind,
  WATER_NONE,
} from '../../world/regions/types';
import type { Box16 } from '../contract';
import type { SurfaceClassId } from '../../../../../library/sdk/spec/surface';
import type { LocalBox16 } from './physics';
import { castHull } from './spatialHull';

// Project only canonical occupied pieces (GridOccupancyQuery.solidAt).
// The caller supplies the placed cell origin in sixteenths, including rebasing.
export function spatialCellBox(origin16: IntVec3, { from, to }: LocalBox16): Box16 {
  return [...add3(origin16, from), ...add3(origin16, to)];
}

// The same half-block interval represents terrain up to the finished grade
// and, on wet columns only, water from that grade to waterLevelTicks.
export function spatialColumnBox({ x, z }: SignedCell, lowTick: number, highTick: number): Box16 {
  return [16 * x, 8 * lowTick, 16 * z, 16 * (x + 1), 8 * highTick, 16 * (z + 1)];
}

type Surface =
  | { readonly kind: 'solid' | 'trigger'; readonly surfaceClass: SurfaceClassId }
  | { readonly kind: 'water'; readonly waterKind: Exclude<WaterKind, typeof WATER_NONE> };
type Feature = Surface & { readonly id: string } & (
    { readonly box: Box16 } | { readonly part: ModelCollider; readonly pose: WorldPose }
  );
export interface SpatialSnapshot
  extends Pick<RegionTile, 'revision'>, Pick<RegionTerrainSpec, 'blockMeters'> {
  readonly features: readonly Feature[];
}
type Probe =
  | { readonly kind: 'point' }
  | { readonly kind: 'box'; readonly half: Vec3 }
  | { readonly kind: 'capsule'; readonly axis: Vec3; readonly radius: number };
type Path =
  | { readonly kind: 'overlap' }
  | { readonly kind: 'ground'; readonly travel: number }
  | { readonly kind: 'cast'; readonly travel: number; readonly direction: Vec3 };
export interface SpatialQuery {
  readonly origin: Vec3;
  readonly probe: Probe;
  readonly path: Path;
  readonly limit: number;
}
export interface SpatialContext {
  // Coverage includes both faces at seams and the entire swept footprint.
  readonly loaded: (bounds: ModelAabb) => boolean;
  readonly accepts: (feature: Feature) => boolean;
  readonly velocityAt: (feature: Feature, point: Vec3) => Vec3;
}
type Hit = Surface & {
  readonly id: string;
  readonly distance: number;
  readonly fraction: number;
  readonly point: Vec3;
  readonly normal: Vec3;
  readonly velocity: Vec3;
  readonly startOverlap: boolean;
};
interface Result {
  readonly revision: SpatialSnapshot['revision'];
  readonly status: 'invalid' | 'unknown' | 'miss' | 'hit' | 'truncated';
  readonly hits: readonly Hit[];
}

const axes = [0, 1, 2] as const;
const zero: Vec3 = [0, 0, 0];
const down: Vec3 = [0, -1, 0];
const finite = (v: Vec3) => v.length === 3 && axes.every((i) => Number.isFinite(v[i]));
function corners(min: Vec3, max: Vec3): Vec3[] {
  return Array.from({ length: 8 }, (_, i) => [
    (i & 1 ? max : min)[0],
    (i & 2 ? max : min)[1],
    (i & 4 ? max : min)[2],
  ]);
}

function probeGeometry(probe: Probe) {
  switch (probe.kind) {
    case 'point':
      return { offsets: [zero], radius: 0, extent: zero };
    case 'box':
      if (!finite(probe.half) || probe.half.some((x) => x <= 0)) return;
      return {
        offsets: corners(scale3(probe.half, -1), probe.half),
        radius: 0,
        extent: probe.half,
      };
    case 'capsule': {
      const { axis, radius } = probe;
      if (!finite(axis) || !Number.isFinite(radius) || radius <= 0) return;
      const extent: Vec3 = [
        Math.abs(axis[0]) + radius,
        Math.abs(axis[1]) + radius,
        Math.abs(axis[2]) + radius,
      ];
      return { offsets: [axis, scale3(axis, -1)], radius, extent };
    }
  }
}

function prepare({ origin, probe, path, limit }: SpatialQuery) {
  const shape = probeGeometry(probe);
  if (!shape || !finite(origin) || !Number.isSafeInteger(limit) || limit <= 0) return;
  const direction = path.kind === 'cast' ? path.direction : down;
  const travel = path.kind === 'overlap' ? 0 : path.travel;
  if (
    !Number.isFinite(travel) ||
    travel < 0 ||
    !finite(direction) ||
    Math.abs(length3(direction) - 1) > 1e-12
  )
    return;
  const end = addScaled3(origin, direction, travel);
  const min: Vec3 = [
    Math.min(origin[0], end[0]),
    Math.min(origin[1], end[1]),
    Math.min(origin[2], end[2]),
  ];
  const max: Vec3 = [
    Math.max(origin[0], end[0]),
    Math.max(origin[1], end[1]),
    Math.max(origin[2], end[2]),
  ];
  const bounds = { min: sub3(min, shape.extent), max: add3(max, shape.extent) };
  if (!finite(bounds.min) || !finite(bounds.max)) return;
  return { ...shape, direction, travel, bounds };
}

function relativePoints(feature: Feature, origin: Vec3, scale: number) {
  if ('box' in feature) {
    const [x, y, z, u, v, w] = feature.box;
    return corners(sub3(scale3([x, y, z], scale), origin), sub3(scale3([u, v, w], scale), origin));
  }
  const { part, pose } = feature;
  const relative = { ...pose, pos: sub3(pose.pos, origin) };
  const points = part.shape === 'box' ? corners(part.min, part.max) : part.vertices;
  return points.map((p) => worldPointOf(relative, p));
}

function surfaceOf(f: Feature): Surface {
  return f.kind === 'water'
    ? { kind: f.kind, waterKind: f.waterKind }
    : { kind: f.kind, surfaceClass: f.surfaceClass };
}

// Closed sets. Starting inside returns the nearest separating face at zero.
// Order by distance then opaque ID (ordinal UTF-16), before applying the cap.
export function querySpatial(
  snapshot: SpatialSnapshot,
  query: SpatialQuery,
  context: SpatialContext,
): Result {
  const { revision, blockMeters, features } = snapshot;
  const cast = prepare(query);
  if (!cast) return { revision, status: 'invalid', hits: [] };
  if (!context.loaded(cast.bounds)) return { revision, status: 'unknown', hits: [] };
  const hits: Hit[] = [];
  for (const f of features) {
    if (!context.accepts(f) || (query.path.kind === 'ground' && f.kind !== 'solid')) continue;
    const points = relativePoints(f, query.origin, blockMeters / 16);
    const best = castHull(points, cast.offsets, cast);
    if (!best) continue;
    const { distance, normal } = best;
    const point = add3(query.origin, best.point);
    hits.push({
      ...surfaceOf(f),
      id: f.id,
      point,
      distance,
      normal,
      velocity: context.velocityAt(f, point),
      fraction: cast.travel ? distance / cast.travel : 0,
      startOverlap: distance === 0,
    });
  }
  hits.sort((a, b) => a.distance - b.distance || compareText(a.id, b.id));
  const status = hits.length > query.limit ? 'truncated' : hits.length ? 'hit' : 'miss';
  return { revision, status, hits: hits.slice(0, query.limit) };
}

// Private in-memory fixture codec. Only the paired encoder supplies input.
declare const encoded: unique symbol;
type LocalSnapshot = string & { readonly [encoded]: true };
export function encodeSpatial(snapshot: SpatialSnapshot): LocalSnapshot {
  if (!(snapshot.blockMeters > 0 && Number.isFinite(snapshot.blockMeters)))
    throw new RangeError('blockMeters');
  const ids = new Set<string>();
  for (const f of snapshot.features) {
    if (ids.has(f.id)) throw new RangeError('duplicate feature');
    ids.add(f.id);
    if (
      'box' in f &&
      (f.box.length !== 6 ||
        !f.box.every(Number.isSafeInteger) ||
        axes.some((i) => f.box[i] >= f.box[i + 3]!))
    )
      throw new RangeError('Box16');
  }
  return JSON.stringify(snapshot, (_, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new RangeError('nonfinite snapshot');
    return value;
  }) as LocalSnapshot;
}
export const decodeSpatial = (data: LocalSnapshot): SpatialSnapshot => JSON.parse(data);

export function* spatialCases(seed: number, count: number): Generator<SpatialQuery> {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('count');
  let state = seed >>> 0;
  const sample = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return ((state >>> 26) - 24) / 16;
  };
  const probes: Probe[] = [
    { kind: 'point' },
    { kind: 'box', half: [0.5, 0.25, 0.125] },
    { kind: 'capsule', axis: [0, 0.5, 0], radius: 0.25 },
    { kind: 'capsule', axis: zero, radius: 0.5 },
  ];
  for (let i = 0; i < count; i++) {
    const path: Path =
      i % 3 === 0
        ? { kind: 'overlap' }
        : i % 3 === 1
          ? { kind: 'ground', travel: 8 }
          : { kind: 'cast', direction: [1, 0, 0], travel: 8 };
    yield {
      origin: [sample(), sample(), sample()],
      probe: probes[i % probes.length]!,
      path,
      limit: 4,
    };
  }
}
