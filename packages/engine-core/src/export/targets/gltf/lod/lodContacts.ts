import { type WorldPose, IDENTITY_WORLD } from '../../../../animation/worldPose';
import type { Vec3 } from '../../../../model';
import { partBounds } from '../../../../model/collider';
import { scale3, add3, sub3 } from '../../../../math/vec3';
import { worldAabbFromBasis } from '../../../../math/obb';
import { obbsTouchWithin } from '../../../../audit/model/shearedBox';
import type { Region } from './lodRig';
import { axes, neighbours, components, envelope, touches } from './lodRegions';

export interface Projection {
  samples: { poses: ReadonlyMap<string, WorldPose> }[];
  capacity: number;
  project: (joint: string, vertices: Vec3[], tier?: 1 | 2) => { ends: number[]; score: number };
}
export interface ProjectedFigure extends Projection {
  parts: Region[];
}

export interface ContactShape {
  id: string;
  joint: string;
  driver: string;
  center: Vec3;
  ax: Vec3;
  ay: Vec3;
  az: Vec3;
}
// Fit only referenced vertices so a one-sided panel loses its discarded depth.
export const contactShape = (
  id: string,
  joint: string,
  driver: string,
  points: Vec3[],
  local: (p: Vec3) => Vec3,
): ContactShape => {
  const { min, max } = partBounds(points);
  const center = local(scale3(add3(min, max), 0.5));
  const start = local(min);
  const edge = (i: number) => {
    const p: [number, number, number] = [...min];
    p[i] = max[i]!;
    return scale3(sub3(local(p), start), 0.5);
  };
  return { id, joint, driver, center, ax: edge(0), ay: edge(1), az: edge(2) };
};
type Links = Map<string, string[]>;
// A basis vector is a half edge. Keep flush contacts through inverse-bind rounding.
const half: Vec3 = [1 + 1e-7, 1 + 1e-7, 1 + 1e-7];
// Reuse scratch vectors per part. Links and samples retain no scratch boxes.
export const contactBox = (shape: ContactShape) => {
  const copy = (v: Vec3): [number, number, number] => [...v];
  const obb = {
    center: copy(shape.center),
    ax: copy(shape.ax),
    ay: copy(shape.ay),
    az: copy(shape.az),
    half,
    ...worldAabbFromBasis(shape.center, shape.ax, shape.ay, shape.az, half),
  };
  return { shape, id: shape.id, joint: shape.joint, obb, min: obb.aabbMin, max: obb.aabbMax };
};
const poseContact = (box: ReturnType<typeof contactBox>, pose: WorldPose) => {
  const { shape, obb } = box;
  const { linear, pos } = pose;
  for (const i of axes) {
    const x = linear[i],
      y = linear[i + 3]!,
      z = linear[i + 6]!;
    const project = (v: Vec3) => x * v[0] + y * v[1] + z * v[2];
    obb.center[i] = pos[i] + project(shape.center);
    obb.ax[i] = project(shape.ax);
    obb.ay[i] = project(shape.ay);
    obb.az[i] = project(shape.az);
  }
  const bounds = worldAabbFromBasis(obb.center, obb.ax, obb.ay, obb.az, half);
  box.min = obb.aabbMin = bounds.aabbMin;
  box.max = obb.aabbMax = bounds.aabbMax;
};
// Unchanged refits share a shape. Sampled pair tests are independent of the forest.
const sampledContacts = (samples: Projection['samples']) => {
  const pairs = new WeakMap<ContactShape, WeakMap<ContactShape, Int8Array>>();
  return (
    index: number,
    left: ReturnType<typeof contactBox>,
    right: ReturnType<typeof contactBox>,
  ) => {
    const a = left.shape,
      b = right.shape;
    let row = pairs.get(a);
    if (!row) pairs.set(a, (row = new WeakMap()));
    let hits = row.get(b);
    if (!hits) row.set(b, (hits = new Int8Array(samples.length)));
    if (!hits[index]) hits[index] = obbsTouchWithin(left.obb, right.obb, 0) ? 1 : -1;
    return hits[index] === 1;
  };
};
const jointRuns = (boxes: ReturnType<typeof contactBox>[], sorted: number[]) => {
  const size = boxes.length;
  // Skip same-joint runs in crossing order. Their rigid contacts are already resolved.
  const nextJoint = new Int32Array(size);
  for (let k = size - 1; k >= 0; k--)
    nextJoint[k] =
      k + 1 < size && boxes[sorted[k]!]!.joint === boxes[sorted[k + 1]!]!.joint
        ? nextJoint[k + 1]!
        : k + 1;
  return nextJoint;
};
const crossingEdges = (
  boxes: ReturnType<typeof contactBox>[],
  roots: number[],
  sorted: number[],
  poses: ReadonlyMap<string, WorldPose>,
  index: number,
  touchesAt: ReturnType<typeof sampledContacts>,
) => {
  const size = boxes.length;
  for (const box of boxes) poseContact(box, poses.get(box.joint) ?? IDENTITY_WORLD);
  sorted.sort((i, j) => boxes[i]!.min[0] - boxes[j]!.min[0]);
  const nextJoint = jointRuns(boxes, sorted);
  const pairs: number[] = [];
  const deferred: number[] = [];
  const parent = roots.slice();
  const root = (i: number) => {
    while (parent[i] !== i) i = parent[i]!;
    return i;
  };
  const connectPair = (i: number, j: number) => {
    const u = root(i),
      v = root(j);
    if (u === v || !touchesAt(index, boxes[i]!, boxes[j]!)) return;
    parent[v] = u;
    pairs.push(Math.min(i, j) * size + Math.max(i, j));
  };
  for (let k = 0; k < size; k++) {
    const i = sorted[k]!,
      a = boxes[i]!;
    for (let l = nextJoint[k]!; l < size; l++) {
      const j = sorted[l]!,
        b = boxes[j]!;
      if (a.max[0] < b.min[0]) break;
      if (a.joint === b.joint) {
        l = nextJoint[l]! - 1;
        continue;
      }
      if (a.max[1] < b.min[1] || a.min[1] > b.max[1] || a.max[2] < b.min[2] || a.min[2] > b.max[2])
        continue;
      if (a.shape.driver === b.shape.driver) connectPair(i, j);
      else deferred.push(i * size + j);
    }
  }
  // Finish each chain first so touching boots cannot bypass a missing shin.
  for (const pair of deferred) connectPair(Math.floor(pair / size), pair % size);
  return pairs.sort((a, b) => a - b);
};

// Cache joint-local contacts and key each pose by its cross-frame edges.
const contactGraph = (
  shapes: ContactShape[],
  samples: Projection['samples'],
  touchesAt: ReturnType<typeof sampledContacts>,
) => {
  const rigid: Links = new Map(shapes.map((s) => [s.id, []]));
  const link = (links: Links, a: string, b: string) => {
    links.get(a)!.push(b);
    links.get(b)!.push(a);
  };
  const local = shapes.map(contactBox);
  for (const [i, j] of neighbours(
    local,
    0,
    (a, b) => a.joint === b.joint && obbsTouchWithin(a.obb, b.obb, 0),
  ))
    link(rigid, local[i]!.id, local[j]!.id);
  const size = shapes.length;
  const labels = components(rigid, new Set(rigid.keys()));
  const ids = new Map(shapes.map((s, i) => [s.id, i]));
  const roots = shapes.map((s) => ids.get(labels.get(s.id) ?? s.id)!);
  const sorted = shapes.map((_, i) => i);
  const edges = (index: number) =>
    crossingEdges(local, roots, sorted, samples[index]!.poses, index, touchesAt);
  const adjacency = (pairs: number[], internal: boolean) => {
    const links: Links = new Map();
    for (const [id, neighbors] of rigid) links.set(id, neighbors.slice());
    for (const pair of pairs) {
      const a = shapes[Math.floor(pair / size)]!,
        b = shapes[pair % size]!;
      if (!internal || a.driver === b.driver) link(links, a.id, b.id);
    }
    return links;
  };
  return { rigid, edges, adjacency };
};
// Grow from all already connected retained parts before buying a new link.
const connect = (links: Links, keep: Set<string>, root: string, remaining: Set<string>) => {
  const prev = new Map<string, string>();
  const queue = [root];
  const seen = new Set(queue);
  for (const id of queue) {
    for (const next of links.get(id) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      prev.set(next, id);
      queue.push(next);
      if (!remaining.delete(next)) continue;
      for (let p = id; p !== root; p = prev.get(p)!) keep.add(p);
      if (!remaining.size) return;
    }
  }
};
const joinComponents = (links: Links, labels: Map<string, string>, keep: Set<string>) => {
  const reduced = components(links, keep);
  const bySource = new Map<string, Set<string>>();
  for (const id of reduced.values()) {
    const label = labels.get(id)!;
    const roots = bySource.get(label) ?? new Set<string>();
    roots.add(id);
    bySource.set(label, roots);
  }
  for (const roots of bySource.values()) {
    if (roots.size === 1) continue;
    const root = roots.values().next().value!;
    roots.delete(root);
    connect(links, keep, root, roots);
  }
};
interface ContactSample {
  constraints: {
    internal: boolean;
    links: Links;
    labels: Map<string, string>;
  }[];
  poses: number[];
}
const matchesPose = (
  kept: ReadonlySet<string>,
  { poses, constraints }: ContactSample,
  changed: ReturnType<typeof contactGraph>,
) => {
  const checks = constraints.map(({ internal, labels }) => {
    const roots = new Map<string, string>();
    for (const id of kept) if (!roots.has(labels.get(id)!)) roots.set(labels.get(id)!, id);
    return (pairs: number[]) => {
      const reduced = components(changed.adjacency(pairs, internal), kept);
      for (const id of kept) if (roots.get(labels.get(id)!) !== reduced.get(id)) return false;
      return true;
    };
  });
  const seen = new Set<string>();
  for (const pose of poses) {
    const pairs = changed.edges(pose);
    const key = pairs.join();
    if (seen.has(key)) continue;
    seen.add(key);
    if (!checks.every((check) => check(pairs))) return false;
  }
  return true;
};

export const figureContacts = (
  shapes: Map<string, ContactShape>,
  samples: Projection['samples'],
) => {
  const source = [...shapes.values()];
  const all = new Set(shapes.keys());
  const touchesAt = sampledContacts(samples);
  const original = contactGraph(source, samples, touchesAt);
  const graphs = new Map<string, ContactSample>();
  const modes = new Set(source.map((p) => p.driver)).size > 1 ? [true, false] : [false];
  for (const index of samples.keys()) {
    const pairs = original.edges(index);
    const key = pairs.join();
    const graph = graphs.get(key);
    if (graph) graph.poses.push(index);
    else {
      const constraints = modes.map((internal) => {
        const links = original.adjacency(pairs, internal);
        return { internal, links, labels: components(links, all) };
      });
      graphs.set(key, { constraints, poses: [index] });
    }
  }
  const reserve = (keep: Set<string>) => {
    let size;
    do {
      size = keep.size;
      for (const { constraints } of graphs.values())
        for (const { links, labels } of constraints) joinComponents(links, labels, keep);
    } while (size !== keep.size);
    return keep;
  };
  const matches = (selected: Map<string, ContactShape>) => {
    const kept = new Set(selected.keys());
    const changed = contactGraph([...selected.values()], samples, touchesAt);
    for (const sample of graphs.values()) if (!matchesPose(kept, sample, changed)) return false;
    return true;
  };
  return { reserve, matches, rigid: original.rigid, graphs, samples };
};

const rootOf = (parent: number[], i: number) => {
  while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
  return i;
};
type Contact = ReturnType<typeof contactBox>;
type Agreed = ReadonlyMap<string, string>;
// A pair of boxes is one number, so that a pose with many contacts stays small.
const pairOf = (boxes: readonly Contact[], i: number, j: number) => i * boxes.length + j;
const endsOf = (boxes: readonly Contact[], pair: number) =>
  [Math.floor(pair / boxes.length), pair % boxes.length] as const;
// Keep every cross-joint contact that might bypass an omitted group.
const crossingPairs = (boxes: readonly Contact[], joints: readonly number[][]) => {
  const pairs: number[] = [];
  const posed = joints.map((ids) => ({ ids, bounds: envelope(ids.map((i) => boxes[i]!)) }));
  const compare = (a: (typeof posed)[number], b: (typeof posed)[number]) => {
    if (!touches(a.bounds, b.bounds)) return;
    const near = b.ids.filter((j) => touches(a.bounds, boxes[j]!));
    for (const i of a.ids.filter((i) => touches(boxes[i]!, b.bounds)))
      for (const j of near)
        if (obbsTouchWithin(boxes[i]!.obb, boxes[j]!.obb, 0)) pairs.push(pairOf(boxes, i, j));
  };
  for (const [k, a] of posed.entries()) for (const b of posed.slice(k + 1)) compare(a, b);
  return pairs;
};
// A group has a source label only when all its parts agree on one.
const agreedLabels = (groups: ReadonlyMap<string, Region[]>, labels: Agreed): Agreed =>
  new Map(
    [...groups].flatMap(([key, group]) => {
      const [label, ...others] = new Set(group.map((p) => labels.get(p.node.id)!));
      return others.length ? [] : [[key, label!] as const];
    }),
  );
const widestContacts = (
  groups: ReadonlyMap<string, Region[]>,
  boxes: readonly Contact[],
  { graphs, samples }: ReturnType<typeof figureContacts>,
) => {
  const joints = new Map<string, number[]>();
  for (const [i, { joint }] of boxes.entries())
    joints.set(joint, [...(joints.get(joint) ?? []), i]);
  const inside = (pair: number) => {
    const [i, j] = endsOf(boxes, pair);
    return boxes[i]!.shape.driver === boxes[j]!.shape.driver;
  };
  return [...graphs.values()].flatMap(({ poses, constraints }) => {
    const distinct = new Map<string, number[]>();
    for (const pose of poses) {
      for (const box of boxes)
        poseContact(box, samples[pose]!.poses.get(box.joint) ?? IDENTITY_WORLD);
      const pairs = crossingPairs(boxes, [...joints.values()]);
      distinct.set(pairs.join(), pairs);
    }
    return constraints.flatMap(({ internal, labels }) => {
      const agreed = agreedLabels(groups, labels);
      return Array.from(distinct.values(), (pairs) => ({
        agreed,
        pairs: internal ? pairs.filter(inside) : pairs,
      }));
    });
  });
};
const joinBoxes = (
  boxes: readonly Contact[],
  parent: number[],
  pairs: readonly number[],
  without: string,
) => {
  for (const pair of pairs) {
    const [i, j] = endsOf(boxes, pair);
    if (boxes[i]!.id !== without && boxes[j]!.id !== without)
      parent[rootOf(parent, i)] = rootOf(parent, j);
  }
  return parent;
};
// Whether two wanted boxes of one source label stand in different parts.
const labelSplits = (
  boxes: readonly Contact[],
  parent: number[],
  agreed: Agreed,
  wanted: ReadonlySet<string>,
) => {
  const roots = new Map<string, number>();
  return boxes.some(({ id }, i) => {
    const label = wanted.has(id) ? agreed.get(id) : undefined;
    if (label === undefined) return false;
    const root = rootOf(parent, i);
    if (!roots.has(label)) roots.set(label, root);
    return roots.get(label) !== root;
  });
};
// Test links with the widest possible boxes of every other group.
export const linkingGroups = (
  groups: ReadonlyMap<string, Region[]>,
  widest: ReadonlyMap<string, ContactShape[]>,
  figure: ReturnType<typeof figureContacts>,
  needed: ReadonlySet<string>,
) => {
  const boxes = [...widest].flatMap(([key, shapes]) =>
    shapes.map((shape) => contactBox({ ...shape, id: key })),
  );
  const rigid = Array.from(
    neighbours(boxes, 0, (a, b) => a.joint === b.joint && obbsTouchWithin(a.obb, b.obb, 0)),
    ([i, j]) => pairOf(boxes, i, j),
  );
  const contacts = widestContacts(groups, boxes, figure);
  const wanted = new Set(needed);
  const essential = (without: string) => {
    const still = joinBoxes(boxes, [...boxes.keys()], rigid, without);
    return contacts.some(({ agreed, pairs }) =>
      labelSplits(boxes, joinBoxes(boxes, still.slice(), pairs, without), agreed, wanted),
    );
  };
  let found;
  do {
    found = wanted.size;
    for (const key of widest.keys()) if (!wanted.has(key) && essential(key)) wanted.add(key);
  } while (found !== wanted.size);
  return wanted;
};
