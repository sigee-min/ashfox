import type { PartTravel } from '../../assets/contract';
import { add3, scale3 } from '../../../math/vec3';
import type { Vec3 } from '../../../model/identity';
import type { CompiledModel } from '../../../model/compiled';
import { measureModelPhysics, partBounds, type ModelAabb } from '../../../model/collider';
import { spatialModel } from '../meta/spatial';
import { rotatePt } from '../ops/transform';
import type { InteriorPropSpec, SubVoxelBoxIR, StructureOpeningMeta } from '../contract';
import { boxCellRange16, modelPivot, rotatedBoxBounds16, turnAngle } from './propFootprint';
import { packCellKey, OUTWARD } from '../spatial';
import type { StructuralOccupancy } from './shellTypes';

export function measureFurniture(model: CompiledModel) {
  const { parts, colliders, collisionBoxes } = measureModelPhysics(model);
  const paths = new Map<string, PartTravel>();
  const { states } = model;
  if (states?.parts.length) {
    const { body } = spatialModel(model.scene, colliders);
    for (const [i, part] of states.parts.entries()) {
      const frame = body.frames[part.joint];
      if (!frame) continue;
      const values = states.poses.map((p) => p.values[i]!);
      const lo = Math.min(0, ...values),
        hi = Math.max(0, ...values);
      if (lo < hi)
        paths.set(part.joint, {
          axis: frame.basis['xyz'.indexOf(part.motion.slice(-1))]!,
          pivot: scale3(frame.pos, 16),
          motion: part.motion.startsWith('hinge') ? 'hinge' : 'slide',
          lo,
          hi,
        });
    }
  }
  const furniture = parts
    .filter((p) => p.node.kind !== 'plane')
    .map(({ node, box }) => ({
      min: scale3(box.min, 16),
      max: scale3(box.max, 16),
      travel: paths.get(node.parentId!),
    }));
  return { parts, furniture, collisionBoxes };
}

// All distances below use sixteenths of a block, in the room frame.
const axes = [0, 1, 2] as const;
const epsilon = 1e-9;
type Rect = readonly [number, number, number, number];

// Every change of separating axis overlap is a vertex crossing a side line.
// Include both frames so even a corner of the obstacle entering a broad face counts.
function crossings(a: Rect, b: Rect, sign: number, angles: number[]) {
  const root = (x: number, y: number, v: number) => {
    const r = Math.hypot(x, y);
    if (r === 0 || Math.abs(v) > r) return;
    const phase = Math.atan2(y, x),
      delta = Math.acos(v / r);
    for (const t of [phase - delta, phase + delta]) {
      const angle = t + 2 * Math.PI * Math.ceil((angles[0]! - t) / (2 * Math.PI));
      if (angle < angles[1]!) angles.push(angle);
    }
  };
  for (const x of [a[0], a[2]])
    for (const y of [a[1], a[3]]) {
      root(x, -sign * y, b[0]);
      root(x, -sign * y, b[2]);
      root(y, sign * x, b[1]);
      root(y, sign * x, b[3]);
    }
}

function projects(a: Rect, b: Rect, c: number, s: number) {
  const x = (a[0] + a[2]) / 2,
    y = (a[1] + a[3]) / 2;
  const w = (a[2] - a[0]) / 2,
    h = (a[3] - a[1]) / 2;
  const dx = w * Math.abs(c) + h * Math.abs(s),
    dy = w * Math.abs(s) + h * Math.abs(c);
  const u = x * c - y * s,
    v = y * c + x * s;
  return (
    u + dx > b[0] + epsilon &&
    u - dx < b[2] - epsilon &&
    v + dy > b[1] + epsilon &&
    v - dy < b[3] - epsilon
  );
}

function hingeHits(a: Rect, b: Rect, lo: number, hi: number) {
  const angles = [lo, Math.min(hi, lo + 2 * Math.PI)];
  crossings(a, b, 1, angles);
  crossings(b, a, -1, angles);
  angles.sort((x, y) => x - y);
  for (let i = 1; i < angles.length; i++) {
    const t = (angles[i - 1]! + angles[i]!) / 2,
      c = Math.cos(t),
      s = Math.sin(t);
    if (projects(a, b, c, s) && projects(b, a, c, -s)) return true;
  }
  return false;
}

interface Sweep extends ModelAabb {
  hits: (box: ModelAabb) => boolean;
}
const overlaps = (a: ModelAabb, b: ModelAabb) =>
  axes.every((i) => a.min[i] < b.max[i] - epsilon && a.max[i] > b.min[i] + epsilon);
function sweep(box: ModelAabb, travel: PartTravel): Sweep {
  const { axis, pivot, lo, hi } = travel;
  const k = axis.findIndex(Boolean),
    i = (k + 1) % 3,
    j = (k + 2) % 3;
  // A quarter turn may reverse the signed local coordinate of the hinge or slide.
  const sign = axis[k]!;
  const from = sign > 0 ? lo : -hi,
    to = sign > 0 ? hi : -lo;
  if (travel.motion === 'slide') {
    return {
      min: add3(box.min, scale3(axis, sign * from)),
      max: add3(box.max, scale3(axis, sign * to)),
      hits: () => true,
    };
  }
  const rect = ({ min, max }: ModelAabb): Rect => [
    min[i]! - pivot[i]!,
    min[j]! - pivot[j]!,
    max[i]! - pivot[i]!,
    max[j]! - pivot[j]!,
  ];
  const a = rect(box);
  const radius = Math.hypot(
    Math.max(Math.abs(a[0]), Math.abs(a[2])),
    Math.max(Math.abs(a[1]), Math.abs(a[3])),
  );
  const min: [...Vec3] = [...box.min],
    max: [...Vec3] = [...box.max];
  for (const d of [i, j]) {
    min[d] = pivot[d]! - radius;
    max[d] = pivot[d]! + radius;
  }
  return {
    min,
    max,
    hits: (b) => hingeHits(a, rect(b), (from * Math.PI) / 180, (to * Math.PI) / 180),
  };
}

interface Body {
  id: string;
  parts: ModelAabb[];
  paths: Sweep[];
}

function body(spec: InteriorPropSpec, origin = modelPivot(spec.profile!, spec)): Body {
  const angle = turnAngle(spec);
  const point = (p: Vec3) => add3(origin, rotatePt(p, angle));
  const paths: Sweep[] = [];
  const parts = (spec.profile?.furniture ?? []).map(({ min, max, travel }) => {
    const box = partBounds([point(min), point(max)]);
    if (travel)
      paths.push(
        sweep(box, { ...travel, pivot: point(travel.pivot), axis: rotatePt(travel.axis, angle) }),
      );
    return box;
  });
  return { id: spec.id, parts, paths };
}

const shellPart = (box: SubVoxelBoxIR): ModelAabb => {
  const [x, z, u, v] = rotatedBoxBounds16(box);
  return { min: [x, box.from_16[1], z], max: [u, box.to_16[1], v] };
};

/** Reserve the reveal on the room side and the actual jamb, sill and header geometry. */
export function wallClearance(
  openings: readonly StructureOpeningMeta[],
  shell: readonly SubVoxelBoxIR[],
  moving: ReturnType<typeof openingSpace>,
) {
  const reserved = shell
    .filter((b) => b.semantic_tag === 'molding_window' || b.semantic_tag === 'molding_door')
    .map(shellPart);
  for (const { side, from, to } of openings) {
    const [x, z] = OUTWARD[side];
    reserved.push({
      min: [(from[0] - x) * 16, from[1] * 16, (from[2] - z) * 16],
      max: [(to[0] + 1 - x) * 16, (to[1] + 1) * 16, (to[2] + 1 - z) * 16],
    });
  }
  return (box: SubVoxelBoxIR) => {
    const part = shellPart(box);
    return !reserved.some((r) => overlaps(r, part)) && !moving?.blocked(box);
  };
}

const hits = (path: Sweep, box: ModelAabb) => overlaps(path, box) && path.hits(box);
const obstructs = (moving: Body, other: Body) =>
  moving.paths.some((path) => other.parts.some((b) => hits(path, b)));

type Obstacle = ModelAabb & { id: string };
function indexShell(boxes: readonly SubVoxelBoxIR[]) {
  const cells = new Map<number, Obstacle[]>();
  for (const box of boxes) {
    const obstacle = { id: box.id, ...shellPart(box) };
    const [x0, z0, x1, z1] = boxCellRange16(box);
    for (let x = x0; x <= x1; x++)
      for (let z = z0; z <= z1; z++) {
        const key = packCellKey(x, z);
        const row = cells.get(key);
        if (row) row.push(obstacle);
        else cells.set(key, [obstacle]);
      }
  }
  return cells;
}

function gridConflict(
  path: Sweep,
  structure: StructuralOccupancy,
  shell: ReturnType<typeof indexShell>,
) {
  const { bounds: b } = structure;
  const start = (i: number, n: number) => Math.max(n, Math.floor(path.min[i]! / 16));
  const end = (i: number, n: number) => Math.min(n, Math.ceil(path.max[i]! / 16) - 1);
  for (let x = start(0, b.x0 - 1); x <= end(0, b.x1 + 1); x++)
    for (let z = start(2, b.z0 - 1); z <= end(2, b.z1 + 1); z++) {
      const obstacle = shell.get(packCellKey(x, z))?.find((box) => hits(path, box));
      if (obstacle) return obstacle.id;
      for (let y = start(1, b.slabY); y <= end(1, b.ceilY); y++) {
        const offset: Vec3 = [16 * x, 16 * y, 16 * z];
        for (const { from, to } of structure.solidAt(x, y, z))
          if (hits(path, { min: add3(from, offset), max: add3(to, offset) }))
            return 'grid at (' + [x, y, z].join(',') + ')';
      }
    }
}

export const moves = (spec: InteriorPropSpec) => spec.profile?.furniture?.some((p) => p.travel);

function obstruction(
  candidate: Body,
  placed: ReadonlyMap<string, Body>,
  structure: StructuralOccupancy,
  shell: ReturnType<typeof indexShell>,
) {
  for (const path of candidate.paths) {
    const obstacle = gridConflict(path, structure, shell);
    if (obstacle) return obstacle;
  }
  for (const other of placed.values()) {
    if (other.id === candidate.id) continue;
    if (obstructs(candidate, other) || obstructs(other, candidate)) return other.id;
  }
}

export function openingSpace(
  structure: StructuralOccupancy,
  props: readonly InteriorPropSpec[],
  drapery: readonly SubVoxelBoxIR[],
) {
  if (!props.some(moves)) return undefined;
  // An automatic candidate must also leave room for fixed pieces later in the order.
  const placed = new Map<string, Body>();
  for (const p of props)
    if (p.at_explicit && p.facing_explicit && !p.group_id && !p.scatter) placed.set(p.id, body(p));
  const shell = indexShell([...structure.shellBoxes, ...structure.volumeBoxes, ...drapery]);
  return {
    conflict: (spec: InteriorPropSpec) => obstruction(body(spec), placed, structure, shell),
    reserve(spec: InteriorPropSpec, undo?: (() => void)[]) {
      const item = body(spec);
      placed.set(item.id, item);
      undo?.push(() => placed.delete(item.id));
    },
    scatter(spec: InteriorPropSpec, pivot: Vec3) {
      const item = body(spec, pivot);
      const obstacle = obstruction(item, placed, structure, shell);
      if (!obstacle) placed.set(item.id, item);
      return obstacle;
    },
    blocked(box: SubVoxelBoxIR) {
      const obstacle = shellPart(box);
      for (const other of placed.values())
        if (other.paths.some((p) => hits(p, obstacle))) return other.id;
    },
  };
}
