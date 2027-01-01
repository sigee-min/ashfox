import {
  type Vec3,
  type SceneNode,
  type ProjectDocument,
  CUBE_FACE_DIRECTIONS,
} from '../../../../model';
import { dot3, sub3, add3, scale3, cross3, length3 } from '../../../../math/vec3';
import type { GltfPrimitiveData } from '../contract';
import { type Mat4, transformPointMat4, invertAffineMat4 } from '../../../../math/affine';
import { partBounds, type ModelAabb } from '../../../../model/collider';
import { type ModelBoundsAnalysis, lodGeometryOptions } from './modelLodShell';
import { createFaceOpacityCheck } from '../../../../textures/faceOpacity';
import type { GltfGeometryOptions } from '../mesh/binary';
import { primitiveDataForGltfNode } from '../mesh/transform';
import { compileOpaqueCubeFaceOcclusion } from '../../../occlusion/cube';
import * as rig from './lodRig';
import { neighbours, envelope, touches, axes } from './lodRegions';
import { type ProjectedFigure, contactShape, type ContactShape } from './lodContacts';
import { surfaceArea } from './lodSurfaces';

// Carry corner weights through cuts so the atlas and budget see identical polygons.

interface Corner {
  point: Vec3;
  weights: number[];
}
const splitPolygon = (polygon: Corner[], origin: Vec3, inward: Vec3) => {
  const inside: Corner[] = [],
    outside: Corner[] = [];
  const distance = (p: Corner) => {
    const d = dot3(sub3(p.point, origin), inward);
    return Math.abs(d) < 1e-10 ? 0 : d;
  };
  let prev = polygon[polygon.length - 1]!;
  let a = distance(prev);
  for (const next of polygon) {
    const b = distance(next);
    if (a * b < 0) {
      const t = a / (a - b);
      const cut = {
        point: add3(prev.point, scale3(sub3(next.point, prev.point), t)),
        weights: prev.weights.map((w, i) => w + t * (next.weights[i]! - w)),
      };
      inside.push(cut);
      outside.push(cut);
    }
    if (b >= 0) inside.push(next);
    if (b <= 0) outside.push(next);
    prev = next;
    a = b;
  }
  return { inside, outside };
};
const restFace = (prim: GltfPrimitiveData, world: Mat4, id: string, index: number) => {
  const points = Array.from({ length: prim.positions.length / 3 }, (_, i) =>
    transformPointMat4(world, [
      prim.positions[3 * i]!,
      prim.positions[3 * i + 1]!,
      prim.positions[3 * i + 2]!,
    ]),
  );
  const origin = points[0]!;
  const n = cross3(sub3(points[1]!, origin), sub3(points[2]!, origin));
  const normal = scale3(n, 1 / length3(n));
  const plane = [...normal, dot3(origin, normal)].map((x) => Math.round(x * 1e7)).join();
  return {
    id,
    index,
    points,
    normal,
    plane,
    area: surfaceArea(prim, world),
    ...partBounds(points),
  };
};
type RestFace = ReturnType<typeof restFace>;
const cutPolygon = (polygon: Corner[], cover: RestFace) => {
  let remainder = polygon;
  const pieces: Corner[][] = [];
  for (const [i, p] of cover.points.entries()) {
    const edge = sub3(cover.points[(i + 1) % cover.points.length]!, p);
    const { inside, outside } = splitPolygon(remainder, p, cross3(cover.normal, edge));
    if (inside.length < 3) return [polygon];
    if (outside.length >= 3) pieces.push(outside);
    remainder = inside;
  }
  return pieces;
};
const fragment = (prim: GltfPrimitiveData, polygon: Corner[]): GltfPrimitiveData => {
  const interpolate = (data: ArrayLike<number>, width: number) =>
    polygon.flatMap(({ weights }) =>
      Array.from({ length: width }, (_, j) =>
        weights.reduce((s, w, i) => s + w * (data[i * width + j]! - data[j]!), data[j]!),
      ),
    );
  return {
    ...prim,
    positions: interpolate(prim.positions, 3),
    normals: interpolate(prim.normals, 3),
    uvs: prim.uvs && interpolate(prim.uvs, 2),
    indices: polygon.slice(2).flatMap((_, i) => [0, i + 1, i + 2]),
  };
};
// Only a closed opaque solid on the same joint can hide a face throughout motion.
const buriedFace = (face: RestFace, bodies: RestFace[][]) =>
  bodies.some((body) =>
    body.every(
      (side) =>
        side.plane !== face.plane &&
        face.points.every((p) => dot3(sub3(p, side.points[0]!), side.normal) <= 1e-10),
    ),
  );
type RestPart = {
  node: SceneNode;
  faces: RestFace[];
  solid: RestFace[] | undefined;
};
const nearbyBodies = (parts: RestPart[]) => {
  const bodies = new Map<string, RestFace[][]>();
  const addBody = (i: number, j: number) => {
    const { node } = parts[i]!,
      other = parts[j]!;
    if (!other.solid || node.parentId !== other.node.parentId) return;
    const row = bodies.get(node.id) ?? [];
    row.push(other.solid);
    bodies.set(node.id, row);
  };
  for (const [i, j] of neighbours(
    parts.map((p) => envelope(p.faces)),
    0,
    touches,
  )) {
    addBody(i, j);
    addBody(j, i);
  }
  return bodies;
};
const clipFaces = (parts: RestPart[]) => {
  const bodies = nearbyBodies(parts);
  // Cut in stable area order. Smaller faces own overlaps, even on the same part.
  const faces = parts.flatMap((p) => p.faces).sort((a, b) => a.area - b.area);
  const covers = new Map<number, number[]>();
  for (const [i, j] of neighbours(faces, 0, (a, b) => a.plane === b.plane && touches(a, b))) {
    const index = Math.max(i, j);
    const row = covers.get(index) ?? [];
    row.push(Math.min(i, j));
    covers.set(index, row);
  }
  const cuts = new Map<string, Map<number, Corner[][]>>();
  for (const [index, face] of faces.entries()) {
    let pieces: Corner[][] | undefined = buriedFace(face, bodies.get(face.id) ?? [])
      ? []
      : undefined;
    for (const i of covers.get(index)?.sort((a, b) => a - b) ?? []) {
      const other = faces[i]!;
      const original = pieces ?? [
        face.points.map((point, i) => ({
          point,
          weights: face.points.map((_, j) => Number(i === j)),
        })),
      ];
      const next: Corner[][] = original.flatMap((p) => cutPolygon(p, other));
      if (next.length !== original.length || next.some((p, i) => p !== original[i])) pieces = next;
    }
    if (pieces) {
      const row = cuts.get(face.id) ?? new Map<number, Corner[][]>();
      row.set(face.index, pieces);
      cuts.set(face.id, row);
    }
  }
  return (id: string, prims: GltfPrimitiveData[]) => {
    const row = cuts.get(id);
    return row
      ? prims.flatMap((p, i) => row.get(i)?.map((poly) => fragment(p, poly)) ?? [p])
      : prims;
  };
};

const projectedGeometry = (
  worlds: ModelBoundsAnalysis['worlds'],
  project: ProjectedFigure['project'],
  parts: rig.Region[],
) => {
  const drivers = new Map(parts.map((p) => [p.node.id, p.driver]));
  return (node: SceneNode, prims: GltfPrimitiveData[]) => {
    const triangles = prims.reduce((n, p) => n + p.indices.length / 3, 0);
    if (!triangles) return { triangles, ends: [], shape: undefined };
    const joint = node.parentId!;
    const inverse = invertAffineMat4(worlds.get(joint)!);
    const world = worlds.get(node.id)!;
    const local = (p: Vec3) =>
      scale3(transformPointMat4(inverse, transformPointMat4(world, p)), 16);
    const points: Vec3[] = [];
    for (const { indices, positions } of prims)
      for (const i of new Set(Array.from(indices)))
        points.push([positions[i * 3]!, positions[i * 3 + 1]!, positions[i * 3 + 2]!]);
    const shape = contactShape(node.id, joint, drivers.get(node.id)!, points, local);
    return { triangles, ends: project(joint, points.map(local)).ends, shape };
  };
};
const prepareFigurePart = (
  doc: ProjectDocument,
  worlds: ModelBoundsAnalysis['worlds'],
  geometry: ReturnType<typeof projectedGeometry>,
  isOpaque: ReturnType<typeof createFaceOpacityCheck>,
) => {
  return (node: SceneNode, opts: GltfGeometryOptions) => {
    const prims = primitiveDataForGltfNode(doc, node, opts);
    const face = (p: GltfPrimitiveData, i: number) => restFace(p, worlds.get(node.id)!, node.id, i);
    const faces = prims.map(face);
    // An occluded cube still encloses its full volume on this joint.
    const hull = opts.cubeFaceOcclusion?.has(node.id)
      ? primitiveDataForGltfNode(doc, node, lodGeometryOptions()).map(face)
      : faces;
    const solid =
      hull.length === 6 &&
      (node.kind === 'cube' || node.kind === 'taper') &&
      CUBE_FACE_DIRECTIONS.every((d) => isOpaque(node.faces[d]))
        ? hull
        : undefined;
    // Repose a cut only when its referenced vertices or triangle count change.
    const measured = new Map<string, ReturnType<typeof geometry>>();
    const measure = (clip: ReturnType<typeof clipFaces>) => {
      const visible = clip(node.id, prims);
      const key =
        visible === prims ? 'full' : visible.map((p) => p.positions + ':' + p.indices).join('/');
      const shape = measured.get(key) ?? geometry(node, visible);
      measured.set(key, shape);
      return shape;
    };
    return { node, faces, solid, measure, prims };
  };
};
// Recheck visibility but repose only changed geometry. Welding preserves index counts.
export const figureMeasure = (
  doc: ProjectDocument,
  worlds: ModelBoundsAnalysis['worlds'],
  { project, capacity, parts }: ProjectedFigure,
) => {
  const geometry = projectedGeometry(worlds, project, parts);
  const isFaceOpaque = createFaceOpacityCheck(doc);
  const prepare = prepareFigurePart(doc, worlds, geometry, isFaceOpaque);
  const cache = new Map<string, Map<string, ReturnType<typeof prepare>>>();
  return (selected: Map<string, SceneNode>, source = false) => {
    const occ = compileOpaqueCubeFaceOcclusion(rig.retainedPartsDocument(doc, selected), {
      isFaceOpaque,
    });
    const opts = lodGeometryOptions(occ);
    const covered = new Uint8Array(capacity);
    const providers = new Map<string, number[]>();
    const shapesById = new Map<string, ContactShape>();
    let cost = 0;
    const prepared = [];
    for (const node of selected.values()) {
      // A later merge can refit an unchanged group into a fresh node.
      const fit =
        node !== doc.scene.nodes[node.id] && rig.isLodPart(node) && rig.canResize(node)
          ? node.bounds.from + '/' + node.bounds.to
          : '';
      const key = fit + ':' + [...(occ.get(node.id) ?? [])].join();
      const shapes = cache.get(node.id) ?? new Map<string, ReturnType<typeof prepare>>();
      const shape = shapes.get(key) ?? prepare(node, opts);
      shapes.set(key, shape);
      cache.set(node.id, shapes);
      prepared.push(shape);
    }
    const clip = clipFaces(source ? [] : prepared);
    for (const { node, measure } of prepared) {
      const shape = measure(clip);
      if (shape.shape) shapesById.set(node.id, shape.shape);
      cost += shape.triangles;
      providers.set(node.id, shape.ends);
      for (const end of shape.ends) covered[end] = 1;
    }
    return { selected, cost, covered, providers, shapesById, clip, prepared };
  };
};

interface Coverage<T> {
  providers: Map<T, number[]>;
  covered: Uint8Array;
}
// A single provider must survive. A null entry has more than one choice.
export const uncoveredEndpoints = <T>(
  required: Set<T>,
  { providers, covered }: Coverage<T>,
  skip?: T,
) => {
  const choices = new Map<number, T | null>();
  const missing = covered.slice();
  for (const id of required) for (const end of providers.get(id) ?? []) missing[end] = 0;
  for (const [id, ends] of providers) {
    if (id === skip || required.has(id)) continue;
    for (const end of ends) {
      if (!missing[end]) continue;
      choices.set(end, choices.has(end) ? null : id);
    }
  }
  return choices;
};
// Reserve sole providers, then most endpoints, breaking ties by outline area and ID.
export const reserveEndpoints = <T>(required: Set<T>, source: Coverage<T>, skip?: T) => {
  const choices = uncoveredEndpoints(required, source, skip);
  const { providers } = source;
  const keep = new Set(required);
  const reserve = (id: T) => {
    keep.add(id);
    for (const end of providers.get(id)!) choices.delete(end);
  };
  for (const id of choices.values()) if (id !== null) reserve(id);
  const alternatives = [];
  while (choices.size) {
    let best: T | undefined,
      score = 0;
    for (const [id, ends] of providers) {
      if (id === skip || keep.has(id)) continue;
      const gain = ends.reduce((n, e) => n + Number(choices.has(e)), 0);
      if (gain > score) {
        best = id;
        score = gain;
      }
    }
    reserve(best!);
    alternatives.push(best!);
  }
  return { keep, alternatives };
};
// The best remaining choice is scored again against the plan it would join.
export const spendOutline = <T, P extends { cost: number }>(
  plan: P,
  choices: { item: T; priority?: number; score: (plan: P) => number }[],
  budget: number,
  include: (plan: P, item: T) => P,
) => {
  const rank = (a: { priority: number; value: number }, b: { priority: number; value: number }) =>
    b.priority - a.priority || b.value - a.value;
  const queue = choices
    .map((c) => ({ ...c, priority: c.priority ?? 0, value: c.score(plan) }))
    .sort(rank);
  while (queue.length && plan.cost + 2 <= budget) {
    const best = queue.shift()!;
    best.value = best.score(plan);
    if (queue[0] && rank(best, queue[0]) > 0) {
      const at = queue.findIndex((c) => rank(best, c) < 0);
      queue.splice(at < 0 ? queue.length : at, 0, best);
      continue;
    }
    const next = include(plan, best.item);
    if (next.cost <= budget) plan = next;
  }
  return plan;
};

export interface Solid extends ModelAabb {
  parts: rig.Detail[];
  driver: string;
  /** Faces only cover each other within one emission frame. */
  frame: string;
  solid: boolean;
  fixed: boolean;
  cost: number;
}

// Sample half pixels at the middle switch and whole pixels for far outlines.
export interface Silhouette {
  scale: number;
  sides: readonly [0 | 1 | 2, 0 | 1 | 2];
  min: Vec3;
  width: number;
  outline: Uint8Array;
  empty: ReturnType<typeof summed>;
  openings: ReturnType<typeof summed>;
}
export type Silhouettes = ReadonlyMap<string, readonly Silhouette[]>;
export const cellRect = (
  { sides: [u, v], min, scale }: Pick<Silhouette, 'sides' | 'min' | 'scale'>,
  box: ModelAabb,
) => {
  const cell = (i: 0 | 1 | 2) => {
    const lo = Math.round((box.min[i] - min[i]) * scale);
    return [lo, Math.max(lo + 1, Math.round((box.max[i] - min[i]) * scale))] as const;
  };
  const [x0, x1] = cell(u),
    [y0, y1] = cell(v);
  return { x0, x1, y0, y1 };
};
export const paint = (
  view: Pick<Silhouette, 'sides' | 'min' | 'width' | 'scale'>,
  cells: Uint8Array,
  box: ModelAabb,
) => {
  paintRect(view.width, cells, cellRect(view, box));
};
export const paintRect = (
  width: number,
  cells: Uint8Array,
  { x0, x1, y0, y1 }: ReturnType<typeof cellRect>,
) => {
  for (let y = y0; y < y1; y++) cells.fill(1, y * width + x0, y * width + x1);
};
// Allow an eighth of an opening to close at each rim.
const spanGaps = (
  solid: Uint8Array,
  sides: Uint8Array,
  start: number,
  step: number,
  count: number,
) => {
  let last = count;
  for (let i = 0; i < count; i++) {
    if (!solid[start + i * step]) continue;
    const gap = i - last - 1;
    const rim = gap > 2 ? Math.ceil(gap / 8) : 0;
    if (gap > 1) for (let k = last + 1 + rim; k < i - rim; k++) sides[start + k * step]!++;
    last = i;
  }
};
// Summed cells answer every join, however many came before it.
const summed = (width: number, height: number, cell: (i: number) => boolean) => {
  const row = width + 1;
  const sum = new Uint32Array(row * (height + 1));
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      sum[(y + 1) * row + x + 1] =
        Number(cell(y * width + x)) +
        sum[y * row + x + 1]! +
        sum[(y + 1) * row + x]! -
        sum[y * row + x]!;
  return ({ x0, x1, y0, y1 }: ReturnType<typeof cellRect>) =>
    sum[y1 * row + x1]! - sum[y1 * row + x0]! - sum[y0 * row + x1]! + sum[y0 * row + x0]!;
};
export const silhouette = (
  scale: number,
  parts: (Solid | rig.Region)[],
  axis: number,
  bounds: ModelAabb,
): Silhouette => {
  const sides = [axes[(axis + 1) % 3]!, axes[(axis + 2) % 3]!] as const;
  const { x1, y1 } = cellRect({ sides, min: bounds.min, scale }, bounds);
  const [width, height] = [x1 + 1, y1 + 1];
  const view = { sides, min: bounds.min, width, scale, solid: new Uint8Array(width * height) };
  for (const p of parts) if (!('solid' in p) || p.solid) paint(view, view.solid, p);
  const closed = new Uint8Array(view.solid.length);
  for (let y = 0; y < height; y++) spanGaps(view.solid, closed, y * width, 1, width);
  for (let x = 0; x < width; x++) spanGaps(view.solid, closed, x, width, height);
  const empty = summed(width, height, (i) => !view.solid[i]);
  const openings = summed(width, height, (i) => closed[i] === 2);
  const outline = view.solid.slice();
  for (const p of parts) paint(view, outline, p);
  return { ...view, outline, empty, openings };
};
