import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import type { PlayableCollider } from '../contract';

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

const unionBounds = (
  a: MergeCluster,
  b: MergeCluster,
): { readonly from: Vec3; readonly to: Vec3 } => ({
  from: [
    Math.min(a.from[0], b.from[0]),
    Math.min(a.from[1], b.from[1]),
    Math.min(a.from[2], b.from[2]),
  ],
  to: [Math.max(a.to[0], b.to[0]), Math.max(a.to[1], b.to[1]), Math.max(a.to[2], b.to[2])],
});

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

const blocksNewWalkwayCell = (
  union: { readonly from: Vec3; readonly to: Vec3 },
  a: MergeCluster,
  b: MergeCluster,
  walkCells: readonly Vec3[],
): boolean => {
  for (const cell of walkCells) {
    if (
      overlapsCell(union.from, union.to, cell) &&
      !overlapsCell(a.from, a.to, cell) &&
      !overlapsCell(b.from, b.to, cell)
    ) {
      return true;
    }
  }
  return false;
};

interface MergePairCandidate {
  readonly i: number;
  readonly j: number;
  readonly union: { readonly from: Vec3; readonly to: Vec3 };
  readonly waste: number;
}

const findBestClusterPair = (
  clusters: readonly MergeCluster[],
  walkCells: readonly Vec3[],
  maxWaste: number,
  requireSameMaterial: boolean,
): MergePairCandidate | null => {
  let best: MergePairCandidate | null = null;
  let bestWaste = maxWaste + 1e-6;
  for (let i = 0; i < clusters.length; i += 1) {
    const a = clusters[i]!;
    for (let j = i + 1; j < clusters.length; j += 1) {
      const b = clusters[j]!;
      if ((requireSameMaterial && a.material !== b.material) || !boxesClose(a, b, INTERIOR_GAP_PAD))
        continue;
      const u = unionBounds(a, b);
      const waste = boxVolume(u.from, u.to) / (a.sumVol + b.sumVol);
      if (waste > bestWaste || blocksNewWalkwayCell(u, a, b, walkCells)) continue;
      bestWaste = waste;
      best = { i, j, union: u, waste };
    }
  }
  return best;
};

const mergeClusterList = (
  clusters: MergeCluster[],
  walkCells: readonly Vec3[],
  maxWaste: number,
  requireSameMaterial: boolean,
): MergeCluster[] => {
  while (clusters.length > 1) {
    const best = findBestClusterPair(clusters, walkCells, maxWaste, requireSameMaterial);
    if (!best) break;
    const a = clusters[best.i]!;
    const b = clusters[best.j]!;
    const domA = a.domVol >= b.domVol;
    clusters[best.i] = {
      from: best.union.from,
      to: best.union.to,
      sumVol: a.sumVol + b.sumVol,
      domVol: domA ? a.domVol : b.domVol,
      material: domA ? a.material : b.material,
    };
    clusters.splice(best.j, 1);
  }
  return clusters;
};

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
  walkCells: readonly Vec3[],
): MergeCluster | null => {
  if (comp.length <= 1) return null;
  const u = componentBounds(comp);
  const dx = u.to[0] - u.from[0];
  const dz = u.to[2] - u.from[2];
  if (Math.max(dx, dz) > COMPACT_PROP_MAX_XZ && Math.min(dx, dz) > SLAB_PROP_MIN_XZ) {
    return null;
  }
  for (const cell of walkCells) {
    if (overlapsCell(u.from, u.to, cell) && !comp.some((c) => overlapsCell(c.from, c.to, cell))) {
      return null;
    }
  }
  return { from: u.from, to: u.to, sumVol: u.sumVol, domVol: u.sumVol, material: u.material };
};

const splitConnectedComponents = (
  clusters: readonly MergeCluster[],
  gapPad: number,
): MergeCluster[][] => {
  const seen = new Uint8Array(clusters.length);
  const comps: MergeCluster[][] = [];
  for (let i = 0; i < clusters.length; i += 1) {
    if (seen[i]) continue;
    seen[i] = 1;
    const comp: MergeCluster[] = [clusters[i]!];
    for (let q = 0; q < comp.length; q += 1) {
      const cur = comp[q]!;
      for (let j = 0; j < clusters.length; j += 1) {
        if (!seen[j] && boxesClose(cur, clusters[j]!, gapPad)) {
          seen[j] = 1;
          comp.push(clusters[j]!);
        }
      }
    }
    comps.push(comp);
  }
  return comps;
};

const mergeGroupClusters = (
  key: string,
  items: readonly InteriorColliderInput[],
  walkCells: readonly Vec3[],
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
  const out: PlayableCollider[] = [];
  for (const [key, list] of groups) {
    out.push(...mergeGroupClusters(key, list, clearCellsWorld));
  }
  return out;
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
): readonly PlayableCollider[] => {
  const work = [...colliders];
  let merged = true;
  while (merged && work.length > 1) {
    merged = false;
    for (let i = 0; i < work.length && !merged; i += 1) {
      for (let j = i + 1; j < work.length; j += 1) {
        const a = work[i]!;
        const b = work[j]!;
        if (!canCoplanarMerge(a, b)) continue;
        work[i] = {
          from: [
            Math.min(a.from[0], b.from[0]),
            Math.min(a.from[1], b.from[1]),
            Math.min(a.from[2], b.from[2]),
          ],
          to: [Math.max(a.to[0], b.to[0]), Math.max(a.to[1], b.to[1]), Math.max(a.to[2], b.to[2])],
          material: a.material,
        };
        work.splice(j, 1);
        merged = true;
        break;
      }
    }
  }
  return work;
};

/** Convert grid-space clear path cells to centered world-space origins. */
export const clearCellsToWorld = (cells: readonly IntVec3[], hw: number, hd: number): Vec3[] =>
  cells.map(([x, y, z]) => [x - hw, y, z - hd]);
