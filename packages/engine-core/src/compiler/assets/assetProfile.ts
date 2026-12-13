import { compareText } from '@ashfox/internal-contracts';
import type { HooksDocument } from '../../hooks/contract';
import { deepFreeze } from '../../immutable';
import { add3 } from '../../math/vec3';
import { measureModelParts, type MeasuredPart } from '../../model/collider';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import { canonicalRotatePoint } from '../../model/transform';
import type { WorkspaceEntrySelector } from '../../project/workspace';
import type { AssetTraits } from '../../project/program/syntax/schemas';
import type { StructureBakedMesh } from '../structure/contract';

import type { Aabb, AssetProfile, CellMask, SupportRect } from './contract';
type Triple = [number, number, number];
interface Measurements {
  readonly min: Triple;
  readonly max: Triple;
  readonly ranges: Map<string, CellMask[number]>;
  readonly surfaces: Map<string, SupportRect>;
}

const epsilon = 1e-8;
const minimumWidth = 0.2;
const sortedUnique = <T extends string>(items: readonly T[]) =>
  [...new Set(items)].sort(compareText);

export const assetProfileId = ({ packageName, entryName }: WorkspaceEntrySelector) =>
  `${packageName}:${entryName}`;

const turn = (a: Vec3, b: Vec3, c: Vec3) =>
  (b[0] - a[0]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[0] - a[0]);

const halfHull = (sorted: readonly Vec3[]) => {
  const edge: Vec3[] = [];
  for (const p of sorted) {
    while (edge.length >= 2 && turn(edge[edge.length - 2]!, edge[edge.length - 1]!, p) <= 0)
      edge.pop();
    edge.push(p);
  }
  edge.pop();
  return edge;
};

// Parts are convex but their transformed vertices need not be in boundary order.
// Clip each hull edge to the metre strip, retaining partial cells on either side.
const stripSpan = (hull: readonly Vec3[], z: number) => {
  let left = Infinity,
    right = -Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i]!,
      b = hull[(i + 1) % hull.length]!;
    if (a[2] >= z && a[2] <= z + 1) {
      left = Math.min(left, a[0]);
      right = Math.max(right, a[0]);
    }
    for (const boundary of [z, z + 1]) {
      if ((a[2] - boundary) * (b[2] - boundary) >= 0) continue;
      const x = a[0] + ((boundary - a[2]) * (b[0] - a[0])) / (b[2] - a[2]);
      left = Math.min(left, x);
      right = Math.max(right, x);
    }
  }
  return [Math.floor(left + epsilon), Math.ceil(right - epsilon) || 0] as const;
};

// A convex projection containing all four corners fills its bounds.
const fillsBounds = (points: readonly Vec3[], min: Vec3, max: Vec3) =>
  [min[0], max[0]].every((x) =>
    [min[2], max[2]].every((z) => points.some((p) => p[0] === x && p[2] === z)),
  );

const recordStrips = (out: Measurements, points: readonly Vec3[], start: number, end: number) => {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  const hull = halfHull(sorted).concat(halfHull(sorted.reverse()));
  let run: CellMask[number] | undefined;
  for (let z = start; z < end; z++) {
    const [x, right] = stripSpan(hull, z);
    if (x >= right) continue;
    if (run && run[0] === x && run[2] === right && run[3] === z) {
      run = [x, run[1], right, z + 1];
    } else {
      if (run) out.ranges.set(run.join(','), run);
      run = [x, z, right, z + 1];
    }
  }
  if (run) out.ranges.set(run.join(','), run);
};

const recordRange = (out: Measurements, points: readonly Vec3[], min: Vec3, max: Vec3) => {
  const start = Math.floor(min[2] + epsilon),
    end = Math.ceil(max[2] - epsilon);
  const first = Math.floor(min[0] + epsilon),
    last = Math.ceil(max[0] - epsilon) || 0;
  if (start >= end || first >= last) return;
  if (end - start === 1 || last - first === 1 || fillsBounds(points, min, max)) {
    const range = [first, start, last, end || 0] as const;
    out.ranges.set(range.join(','), range);
    return;
  }
  recordStrips(out, points, start, end);
};

// Inscribe an axis-aligned rectangle in the convex horizontal face. A rotated
// or polygonal top cannot support the empty corners of its bounding box.
const recordTop = (out: Measurements, points: readonly Vec3[], y: number) => {
  const top = points.filter((p) => Math.abs(p[1] - y) < epsilon);
  if (top.length < 3) return;
  let x = 0,
    z = 0;
  for (const p of top) {
    x += p[0];
    z += p[2];
  }
  x /= top.length;
  z /= top.length;
  top.sort((a, b) => Math.atan2(a[2] - z, a[0] - x) - Math.atan2(b[2] - z, b[0] - x));
  let w = 0,
    d = 0;
  for (const p of top) {
    w = Math.max(w, Math.abs(p[0] - x));
    d = Math.max(d, Math.abs(p[2] - z));
  }
  let scale = 1;
  for (let i = 0; i < top.length; i++) {
    const a = top[i]!,
      b = top[(i + 1) % top.length]!;
    const dx = b[0] - a[0],
      dz = b[2] - a[2];
    const span = Math.abs(dx) * d + Math.abs(dz) * w;
    if (span > epsilon) scale = Math.min(scale, Math.abs(dx * (z - a[2]) - dz * (x - a[0])) / span);
  }
  w *= scale;
  d *= scale;
  if (2 * Math.min(w, d) + epsilon < minimumWidth) return;
  const rect = { minX: x - w, maxX: x + w, minZ: z - d, maxZ: z + d, y };
  out.surfaces.set([y, rect.minX, rect.minZ, rect.maxX, rect.maxZ].join(','), rect);
};

const recordGeometry = (out: Measurements, points: readonly Vec3[], up: boolean) => {
  const min: Triple = [Infinity, Infinity, Infinity],
    max: Triple = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i]!, p[i]!);
      max[i] = Math.max(max[i]!, p[i]!);
    }
  }
  for (let i = 0; i < 3; i++) {
    out.min[i] = Math.min(out.min[i]!, min[i]!);
    out.max[i] = Math.max(out.max[i]!, max[i]!);
  }
  recordRange(out, points, min, max);
  if (up && Math.min(max[0] - min[0], max[2] - min[2]) + epsilon >= minimumWidth)
    recordTop(out, points, max[1]);
};

type Geometry =
  | { readonly kind: 'model'; readonly parts: readonly MeasuredPart[] }
  | {
      readonly kind: 'structure';
      readonly mesh: StructureBakedMesh;
      readonly models: Readonly<Record<string, CompiledModel>>;
    };

const recordStructure = (
  out: Measurements,
  { mesh, models }: Extract<Geometry, { kind: 'structure' }>,
) => {
  for (const { positions: p, normals } of mesh.batches) {
    for (let i = 0; i < p.length; i += 12) {
      const points: Vec3[] = [];
      for (let j = i; j < i + 12; j += 3) points.push([p[j]!, p[j + 1]!, p[j + 2]!]);
      recordGeometry(out, points, normals[i + 1]! > 0);
    }
  }
  const cache = new Map<string, readonly MeasuredPart[]>();
  for (const { assetKey, rotation, translation } of mesh.instances) {
    const parts = cache.get(assetKey) ?? measureModelParts(models[assetKey]!.scene);
    cache.set(assetKey, parts);
    for (const part of parts) {
      const points = part.vertices.map((p) =>
        add3(canonicalRotatePoint(p, [0, rotation, 0]), translation),
      );
      recordGeometry(out, points, true);
    }
  }
};

const ordered = <T>(map: ReadonlyMap<string, T>) =>
  [...map.keys()].sort(compareText).map((key) => map.get(key)!);

export const buildAssetProfile = (
  id: string,
  traits: AssetTraits,
  geometry: Geometry,
  hooks: HooksDocument | undefined,
): AssetProfile => {
  const out: Measurements = {
    min: [Infinity, Infinity, Infinity],
    max: [-Infinity, -Infinity, -Infinity],
    ranges: new Map(),
    surfaces: new Map(),
  };
  if (geometry.kind === 'model') {
    for (const part of geometry.parts) recordGeometry(out, part.vertices, true);
  } else recordStructure(out, geometry);
  const bounds: Aabb =
    out.min[0] === Infinity ? { min: [0, 0, 0], max: [0, 0, 0] } : { min: out.min, max: out.max };
  return deepFreeze({
    id,
    ...traits,
    tags: sortedUnique(traits.tags),
    access: sortedUnique(traits.access),
    activities: sortedUnique(traits.activities),
    bounds,
    footprint: ordered(out.ranges),
    supportSurfaces: ordered(out.surfaces),
    sockets: [...(hooks?.anchors ?? [])].sort((a, b) => compareText(a.id, b.id)),
  });
};
