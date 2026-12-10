import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import type { PlayableCollider } from '../contract';
import {
  ColliderBoundsIndex,
  unionColliderBounds,
  type ColliderBounds,
} from './colliderBoundsIndex';
import { mergeIndexedColliders } from './indexedColliderMerge';

export interface InteriorColliderInput {
  readonly roomIndex: number;
  readonly id: string;
  readonly tag: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly material: PlayableCollider['material'];
}

interface MergeCluster {
  from: Vec3;
  to: Vec3;
  sumVol: number;
  domVol: number;
  material: PlayableCollider['material'];
}

const STRICT_MAX_WASTE = 1.45;
const FURNITURE_MAX_WASTE = 3.6;
const INTERIOR_GAP_PAD = 0.04;
const TRUSS_GAP_PAD = 0.12;
const COMPACT_PROP_MAX_XZ = 1.25;
const SLAB_PROP_MIN_XZ = 0.8;
const EPS = 1e-5;

const boxVolume = (from: Vec3, to: Vec3): number =>
  Math.max(1e-6, to[0] - from[0]) *
  Math.max(1e-6, to[1] - from[1]) *
  Math.max(1e-6, to[2] - from[2]);

const boxesClose = (a: MergeCluster, b: MergeCluster, pad: number): boolean =>
  a.from[0] <= b.to[0] + pad &&
  a.to[0] >= b.from[0] - pad &&
  a.from[1] <= b.to[1] + pad &&
  a.to[1] >= b.from[1] - pad &&
  a.from[2] <= b.to[2] + pad &&
  a.to[2] >= b.from[2] - pad;

const interiorGroupKey = (item: InteriorColliderInput): string => {
  if (item.id.includes(':')) return `${item.roomIndex}:prop:${item.id.split(':')[0]}`;
  if (item.id.startsWith('tr_'))
    return `${item.roomIndex}:truss:${item.id.replace(/_[lrt]\d*$|_[tb]$/, '')}`;
  if (item.id.startsWith('alc_') || item.id.startsWith('vol_') || item.id.startsWith('pt_')) {
    return `${item.roomIndex}:vol:${item.id.split('_').slice(0, 3).join('_')}`;
  }
  return `${item.roomIndex}:${item.tag || item.id}`;
};

const overlapsCell = (from: Vec3, to: Vec3, cell: Vec3): boolean =>
  from[0] < cell[0] + 1 - EPS &&
  to[0] > cell[0] + EPS &&
  from[1] < cell[1] + 2 - EPS &&
  to[1] > cell[1] + EPS &&
  from[2] < cell[2] + 1 - EPS &&
  to[2] > cell[2] + EPS;

class WalkwayIndex {
  private index: ColliderBoundsIndex | undefined;

  constructor(private readonly cells: readonly Vec3[]) {}

  some(
    bounds: ColliderBounds,
    matches: (cell: Vec3, cellBounds: ColliderBounds) => boolean,
  ): boolean {
    this.index ??= new ColliderBoundsIndex(this.cells.map(walkwayCellBounds));
    return this.index.some(bounds, 0, (id) => {
      const cell = this.cells[id]!;
      return overlapsCell(bounds.from, bounds.to, cell) && matches(cell, walkwayCellBounds(cell));
    });
  }
}

const walkwayCellBounds = (cell: Vec3): ColliderBounds => ({
  from: cell,
  to: [cell[0] + 1, cell[1] + 2, cell[2] + 1],
});

const interiorWaste = (
  a: MergeCluster,
  b: MergeCluster,
  walkCells: WalkwayIndex,
  maxWaste: number,
  requireSameMaterial: boolean,
): number | undefined => {
  if ((requireSameMaterial && a.material !== b.material) || !boxesClose(a, b, INTERIOR_GAP_PAD)) {
    return undefined;
  }
  const union = unionColliderBounds(a, b);
  const waste = boxVolume(union.from, union.to) / (a.sumVol + b.sumVol);
  if (waste > maxWaste + 1e-6) return undefined;
  const blocksWalkway = walkCells.some(
    union,
    (cell) => !overlapsCell(a.from, a.to, cell) && !overlapsCell(b.from, b.to, cell),
  );
  return blocksWalkway ? undefined : waste;
};

const mergeClusterList = (
  clusters: readonly MergeCluster[],
  walkCells: WalkwayIndex,
  maxWaste: number,
  requireSameMaterial: boolean,
): MergeCluster[] =>
  mergeIndexedColliders(clusters, {
    pad: INTERIOR_GAP_PAD,
    tieOrder: -1,
    score: (a, b) => interiorWaste(a, b, walkCells, maxWaste, requireSameMaterial),
    merge: (a, b) => {
      const dominant = a.domVol >= b.domVol ? a : b;
      return {
        ...unionColliderBounds(a, b),
        sumVol: a.sumVol + b.sumVol,
        domVol: dominant.domVol,
        material: dominant.material,
      };
    },
  });

const componentBounds = (
  comp: readonly MergeCluster[],
): {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly sumVol: number;
  readonly material: PlayableCollider['material'];
} => {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let sumVol = 0;
  let bestDom = -1;
  let material = comp[0]!.material;
  for (const c of comp) {
    sumVol += c.sumVol;
    if (c.domVol > bestDom) {
      bestDom = c.domVol;
      material = c.material;
    }
    for (let i = 0; i < 3; i += 1) {
      min[i] = Math.min(min[i]!, c.from[i]!);
      max[i] = Math.max(max[i]!, c.to[i]!);
    }
  }
  return { from: min, to: max, sumVol, material };
};

const canCollapseCompactComponent = (
  comp: readonly MergeCluster[],
  walkCells: WalkwayIndex,
): MergeCluster | null => {
  if (comp.length <= 1) return null;
  const u = componentBounds(comp);
  const dx = u.to[0] - u.from[0];
  const dz = u.to[2] - u.from[2];
  if (Math.max(dx, dz) > COMPACT_PROP_MAX_XZ && Math.min(dx, dz) > SLAB_PROP_MIN_XZ) {
    return null;
  }
  const index = new ColliderBoundsIndex(comp);
  const blocksWalkway = walkCells.some(
    u,
    (cell, bounds) =>
      !index.some(bounds, 0, (id) => overlapsCell(comp[id]!.from, comp[id]!.to, cell)),
  );
  if (blocksWalkway) return null;
  return { from: u.from, to: u.to, sumVol: u.sumVol, domVol: u.sumVol, material: u.material };
};

const collectComponent = (
  first: number,
  clusters: readonly MergeCluster[],
  unseen: Set<number>,
  index: ColliderBoundsIndex,
  gapPad: number,
): MergeCluster[] => {
  const comp: MergeCluster[] = [];
  const queue = [first];
  unseen.delete(first);
  index.set(first, undefined);
  for (let q = 0; q < queue.length; q += 1) {
    const cluster = clusters[queue[q]!]!;
    comp.push(cluster);
    // The original breadth-first discovery order controls material and waste ties.
    const neighbors = index.neighbors(cluster, gapPad).sort((a, b) => a - b);
    for (const id of neighbors) {
      if (!boxesClose(cluster, clusters[id]!, gapPad)) continue;
      unseen.delete(id);
      index.set(id, undefined);
      queue.push(id);
    }
  }
  return comp;
};

const splitConnectedComponents = (
  clusters: readonly MergeCluster[],
  gapPad: number,
): MergeCluster[][] => {
  const index = new ColliderBoundsIndex(clusters);
  const unseen = new Set(clusters.keys());
  const comps: MergeCluster[][] = [];
  for (const id of unseen) comps.push(collectComponent(id, clusters, unseen, index, gapPad));
  return comps;
};

const mergeGroupClusters = (
  key: string,
  items: readonly InteriorColliderInput[],
  walkCells: WalkwayIndex,
): PlayableCollider[] => {
  const initial: MergeCluster[] = items.map((item) => {
    const v = boxVolume(item.from, item.to);
    return { from: item.from, to: item.to, sumVol: v, domVol: v, material: item.material };
  });
  const strict = mergeClusterList(initial, walkCells, STRICT_MAX_WASTE, true);
  const isTruss = key.includes(':truss:');
  const isFurniture = key.includes(':prop:');
  if (!isFurniture && !isTruss) {
    return strict.map((c) => ({ from: c.from, to: c.to, material: c.material }));
  }
  const gapPad = isTruss ? TRUSS_GAP_PAD : INTERIOR_GAP_PAD;
  const finalClusters = splitConnectedComponents(strict, gapPad).flatMap((comp) => {
    const collapsed = isFurniture ? canCollapseCompactComponent(comp, walkCells) : null;
    if (collapsed) return [collapsed];
    return mergeClusterList(comp, walkCells, isTruss ? 8.0 : FURNITURE_MAX_WASTE, false);
  });
  return finalClusters.map((c) => ({ from: c.from, to: c.to, material: c.material }));
};

/** Group interior boxes by semantic/prop prefix and merge touching parts with bounded volume waste. */
export const mergeInteriorColliders = (
  items: readonly InteriorColliderInput[],
  clearCellsWorld: readonly Vec3[],
): readonly PlayableCollider[] => {
  const groups = new Map<string, InteriorColliderInput[]>();
  for (const item of items) {
    const key = interiorGroupKey(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const walkCells = new WalkwayIndex(clearCellsWorld);
  return [...groups].flatMap(([key, list]) => mergeGroupClusters(key, list, walkCells));
};

const canCoplanarMerge = (a: PlayableCollider, b: PlayableCollider): boolean => {
  if (a.material !== b.material) return false;
  for (const ax of [0, 1, 2] as const) {
    const o1 = ((ax + 1) % 3) as 0 | 1 | 2;
    const o2 = ((ax + 2) % 3) as 0 | 1 | 2;
    const sameOther =
      Math.abs(a.from[o1] - b.from[o1]) < EPS &&
      Math.abs(a.to[o1] - b.to[o1]) < EPS &&
      Math.abs(a.from[o2] - b.from[o2]) < EPS &&
      Math.abs(a.to[o2] - b.to[o2]) < EPS;
    if (!sameOther) continue;
    if (a.from[ax] <= b.to[ax] + EPS && a.to[ax] >= b.from[ax] - EPS) return true;
  }
  return false;
};

/** Exact coplanar adjacent-box post-merge pass preserving 100% identical geometry. */
export const mergeCoplanarColliders = (
  colliders: readonly PlayableCollider[],
): readonly PlayableCollider[] =>
  mergeIndexedColliders(colliders, {
    pad: EPS,
    tieOrder: 1,
    score: (a, b) => (canCoplanarMerge(a, b) ? 0 : undefined),
    merge: (a, b) => ({ ...unionColliderBounds(a, b), material: a.material }),
  });

/** Convert grid-space clear path cells to centered world-space origins. */
export const clearCellsToWorld = (cells: readonly IntVec3[], hw: number, hd: number): Vec3[] =>
  cells.map(([x, y, z]) => [x - hw, y, z - hd]);
