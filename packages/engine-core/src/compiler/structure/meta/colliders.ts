import { rotatedBoxBounds16 } from '../interior/propFootprint';
import type { Vec3 } from '../../../model/identity';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type { PlayableCollider, StructureGrid } from '../contract';
import { structureFrameOffset } from '../spatial';
import { isInteriorVoxelDescriptor, tileSemantics, type BlockDescriptor } from '../tiles';
import {
  ColliderBoundsIndex,
  mergeIndexedColliders,
  unionColliderBounds,
  type ColliderBounds,
} from './colliderMerge';
import { cellCollisionBoxes, physicsStates } from './physics';

// --- Interior & grid collider collection and merging ---

type ColliderMaterial = PlayableCollider['material'];

interface InteriorColliderInput {
  readonly roomIndex: number;
  readonly id: string;
  readonly tag: string;
  readonly from: Vec3;
  readonly to: Vec3;
  readonly material: ColliderMaterial;
}

interface MergeCluster {
  readonly from: Vec3;
  readonly to: Vec3;
  readonly sumVol: number;
  readonly domVol: number;
  readonly material: ColliderMaterial;
}

const STRICT_MAX_WASTE = 1.45;
const FURNITURE_MAX_WASTE = 3.6;
const INTERIOR_GAP_PAD = 0.04;
const TRUSS_GAP_PAD = 0.12;
const COMPACT_PROP_MAX_XZ = 1.25;
const SLAB_PROP_MIN_XZ = 0.8;
const MERGE_EPS = 1e-5;
const SWEEP_EPS = 1e-6;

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
  if (item.id.startsWith('alc_') || item.id.startsWith('vol_') || item.id.startsWith('pt_'))
    return `${item.roomIndex}:vol:${item.id.split('_').slice(0, 3).join('_')}`;
  return `${item.roomIndex}:${item.tag || item.id}`;
};

const overlapsCell = (from: Vec3, to: Vec3, cell: Vec3): boolean =>
  from[0] < cell[0] + 1 - MERGE_EPS &&
  to[0] > cell[0] + MERGE_EPS &&
  from[1] < cell[1] + 2 - MERGE_EPS &&
  to[1] > cell[1] + MERGE_EPS &&
  from[2] < cell[2] + 1 - MERGE_EPS &&
  to[2] > cell[2] + MERGE_EPS;

const walkwayCellBounds = (cell: Vec3): ColliderBounds => ({
  from: cell,
  to: [cell[0] + 1, cell[1] + 2, cell[2] + 1],
});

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

const interiorWaste = (
  a: MergeCluster,
  b: MergeCluster,
  walkCells: WalkwayIndex,
  maxWaste: number,
  requireSameMaterial: boolean,
): number | undefined => {
  if ((requireSameMaterial && a.material !== b.material) || !boxesClose(a, b, INTERIOR_GAP_PAD))
    return undefined;
  const union = unionColliderBounds(a, b);
  const waste = boxVolume(union.from, union.to) / (a.sumVol + b.sumVol);
  if (waste > maxWaste + 1e-6) return undefined;
  const blocks = walkCells.some(
    union,
    (cell) => !overlapsCell(a.from, a.to, cell) && !overlapsCell(b.from, b.to, cell),
  );
  return blocks ? undefined : waste;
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
      const dom = a.domVol >= b.domVol ? a : b;
      return {
        ...unionColliderBounds(a, b),
        sumVol: a.sumVol + b.sumVol,
        domVol: dom.domVol,
        material: dom.material,
      };
    },
  });

const canCollapseCompactComponent = (
  comp: readonly MergeCluster[],
  walkCells: WalkwayIndex,
): MergeCluster | null => {
  if (comp.length <= 1) return null;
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
  const [dx, dz] = [max[0] - min[0], max[2] - min[2]];
  if (Math.max(dx, dz) > COMPACT_PROP_MAX_XZ && Math.min(dx, dz) > SLAB_PROP_MIN_XZ) return null;
  const index = new ColliderBoundsIndex(comp);
  const blocks = walkCells.some(
    { from: min, to: max },
    (cell, bounds) =>
      !index.some(bounds, 0, (id) => overlapsCell(comp[id]!.from, comp[id]!.to, cell)),
  );
  return blocks ? null : { from: min, to: max, sumVol, domVol: sumVol, material };
};

const splitConnectedComponents = (
  clusters: readonly MergeCluster[],
  gapPad: number,
): MergeCluster[][] => {
  const index = new ColliderBoundsIndex(clusters);
  const unseen = new Set(clusters.keys());
  const comps: MergeCluster[][] = [];
  for (const first of unseen) {
    const comp: MergeCluster[] = [];
    const queue = [first];
    unseen.delete(first);
    index.set(first, undefined);
    for (let q = 0; q < queue.length; q += 1) {
      const cluster = clusters[queue[q]!]!;
      comp.push(cluster);
      for (const id of index.neighbors(cluster, gapPad).sort((a, b) => a - b)) {
        if (!boxesClose(cluster, clusters[id]!, gapPad)) continue;
        unseen.delete(id);
        index.set(id, undefined);
        queue.push(id);
      }
    }
    comps.push(comp);
  }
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
  if (!isFurniture && !isTruss)
    return strict.map(({ from, to, material }) => ({ from, to, material }));
  const finalClusters = splitConnectedComponents(
    strict,
    isTruss ? TRUSS_GAP_PAD : INTERIOR_GAP_PAD,
  ).flatMap((comp) => {
    const collapsed = isFurniture ? canCollapseCompactComponent(comp, walkCells) : null;
    return collapsed
      ? [collapsed]
      : mergeClusterList(comp, walkCells, isTruss ? 8.0 : FURNITURE_MAX_WASTE, false);
  });
  return finalClusters.map(({ from, to, material }) => ({ from, to, material }));
};

const canCoplanarMerge = (a: PlayableCollider, b: PlayableCollider): boolean => {
  if (a.material !== b.material) return false;
  for (const ax of [0, 1, 2] as const) {
    const [o1, o2] = [((ax + 1) % 3) as 0 | 1 | 2, ((ax + 2) % 3) as 0 | 1 | 2];
    const sameOther =
      Math.abs(a.from[o1] - b.from[o1]) < MERGE_EPS &&
      Math.abs(a.to[o1] - b.to[o1]) < MERGE_EPS &&
      Math.abs(a.from[o2] - b.from[o2]) < MERGE_EPS &&
      Math.abs(a.to[o2] - b.to[o2]) < MERGE_EPS;
    if (sameOther && a.from[ax] <= b.to[ax] + MERGE_EPS && a.to[ax] >= b.from[ax] - MERGE_EPS)
      return true;
  }
  return false;
};

const mergeCoplanarColliders = (
  colliders: readonly PlayableCollider[],
): readonly PlayableCollider[] =>
  mergeIndexedColliders(colliders, {
    pad: MERGE_EPS,
    tieOrder: 1,
    score: (a, b) => (canCoplanarMerge(a, b) ? 0 : undefined),
    merge: (a, b) => ({ ...unionColliderBounds(a, b), material: a.material }),
  });

const isOccludedSolidVoxel = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x <= 0 || x + 1 >= w || y <= 0 || y + 1 >= h || z <= 0 || z + 1 >= d) return false;
  const solid = (nx: number, ny: number, nz: number) => {
    const v = grid.voxels[(ny * d + nz) * w + nx]!;
    return v > 0 && mats[v] !== null;
  };
  return (
    solid(x - 1, y, z) &&
    solid(x + 1, y, z) &&
    solid(x, y - 1, z) &&
    solid(x, y + 1, z) &&
    solid(x, y, z - 1) &&
    solid(x, y, z + 1)
  );
};

const spanMatches = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  b: readonly [number, number, number, number, number, number],
  mat: ColliderMaterial,
): boolean => {
  const [w, , d] = grid.size;
  for (let y = b[1]; y < b[4]; y += 1) {
    for (let z = b[2]; z < b[5]; z += 1) {
      for (let x = b[0]; x < b[3]; x += 1) {
        const i = (y * d + z) * w + x;
        if (visited[i] || grid.voxels[i]! <= 0 || mats[grid.voxels[i]!] !== mat) return false;
      }
    }
  }
  return true;
};

const AXIS_PERMS: readonly (readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2])[] = [
  [0, 2, 1],
  [0, 1, 2],
  [2, 0, 1],
  [2, 1, 0],
  [1, 0, 2],
  [1, 2, 0],
];

const tryAxisOrder = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  x0: number,
  y0: number,
  z0: number,
  mat: ColliderMaterial,
  perm: readonly [0 | 1 | 2, 0 | 1 | 2, 0 | 1 | 2],
) => {
  const b: [number, number, number, number, number, number] = [x0, y0, z0, x0 + 1, y0 + 1, z0 + 1];
  for (const ax of perm) {
    const limit = grid.size[ax]!;
    while (b[ax + 3]! < limit) {
      const slice: [number, number, number, number, number, number] = [...b];
      slice[ax] = b[ax + 3]!;
      slice[ax + 3] = b[ax + 3]! + 1;
      if (!spanMatches(grid, mats, visited, slice, mat)) break;
      b[ax + 3]! += 1;
    }
  }
  return b;
};

const expandColliderBox = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  x0: number,
  y0: number,
  z0: number,
  mat: ColliderMaterial,
) => {
  const [w, , d] = grid.size;
  let best = tryAxisOrder(grid, mats, visited, x0, y0, z0, mat, AXIS_PERMS[0]!);
  let bestVol = (best[3] - best[0]) * (best[4] - best[1]) * (best[5] - best[2]);
  for (let i = 1; i < AXIS_PERMS.length; i += 1) {
    const cand = tryAxisOrder(grid, mats, visited, x0, y0, z0, mat, AXIS_PERMS[i]!);
    const vol = (cand[3] - cand[0]) * (cand[4] - cand[1]) * (cand[5] - cand[2]);
    if (vol > bestVol) {
      best = cand;
      bestVol = vol;
    }
  }
  for (let y = best[1]; y < best[4]; y += 1)
    for (let z = best[2]; z < best[5]; z += 1)
      for (let x = best[0]; x < best[3]; x += 1) visited[(y * d + z) * w + x] = 1;
  return best;
};

const sweepAxis = (boxes: readonly PlayableCollider[], ax: 0 | 1 | 2): PlayableCollider[] => {
  const [o1, o2] = [(ax + 1) % 3, (ax + 2) % 3] as const;
  const sorted = boxes
    .map((b) => ({ key: `${b.material}|${b.from[o1]}|${b.to[o1]}|${b.from[o2]}|${b.to[o2]}`, b }))
    .sort((p, q) => (p.key < q.key ? -1 : p.key > q.key ? 1 : p.b.from[ax]! - q.b.from[ax]!));
  const out: PlayableCollider[] = [];
  let prevKey = '';
  for (const { key, b } of sorted) {
    const last = out[out.length - 1];
    if (last && key === prevKey && b.from[ax]! <= last.to[ax]! + SWEEP_EPS) {
      const to: [number, number, number] = [last.to[0], last.to[1], last.to[2]];
      to[ax] = Math.max(to[ax]!, b.to[ax]!);
      out[out.length - 1] = { from: last.from, to, material: last.material };
      continue;
    }
    out.push(b);
    prevKey = key;
  }
  return out;
};

const shapedColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  originY: number,
): PlayableCollider[] => {
  const [w, h, d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const states = physicsStates(grid.states);
  const out: PlayableCollider[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const v = grid.voxels[idx]!;
    if (v <= 0 || descriptors[v]!.shape === 'full') continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    for (const box of cellCollisionBoxes(grid, descriptors, states, x, y, z)) {
      out.push({
        from: [
          x + box.from[0] / 16 - hw,
          y + box.from[1] / 16 + originY,
          z + box.from[2] / 16 - hd,
        ],
        to: [x + box.to[0] / 16 - hw, y + box.to[1] / 16 + originY, z + box.to[2] / 16 - hd],
        material: descriptors[v]!.material,
      });
    }
  }
  return out;
};

const collectFullBlockColliders = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  exact: boolean,
  originY: number,
): PlayableCollider[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const colliders: PlayableCollider[] = [];
  for (let idx = 0; idx < visited.length; idx += 1) {
    const v = visited[idx] ? 0 : grid.voxels[idx]!;
    const mat = v > 0 ? mats[v]! : null;
    if (!mat) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    if (!exact && isOccludedSolidVoxel(grid, mats, x, y, z)) continue;
    const b = expandColliderBox(grid, mats, visited, x, y, z, mat);
    colliders.push({
      from: [b[0] - hw, b[1] + originY, b[2] - hd],
      to: [b[3] - hw, b[4] + originY, b[5] - hd],
      material: mat,
    });
  }
  return colliders;
};

export const mergeGridColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  staticShell: boolean,
): readonly PlayableCollider[] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const palette = staticShell
    ? descriptors.map((desc): BlockDescriptor => ({
        ...desc,
        material: 'stone',
        passable: desc.passable || isInteriorVoxelDescriptor(desc),
      }))
    : descriptors;
  const mats: (ColliderMaterial | null)[] = palette.map((desc, idx) =>
    idx === 0 || desc.passable || desc.shape !== 'full' ? null : desc.material,
  );
  const visited = new Uint8Array(w * h * d);
  const colliders = collectFullBlockColliders(grid, mats, visited, staticShell, originY);
  const shaped = shapedColliders(grid, palette, originY);
  const full = mergeCoplanarColliders(colliders);
  if (shaped.length === 0) return full;
  let work: readonly PlayableCollider[] = full.length === 0 ? shaped : [...full, ...shaped];
  for (let pass = 0; pass < 2; pass += 1)
    for (const ax of [0, 2, 1] as const) work = sweepAxis(work, ax);
  return work;
};

export const collectTreeHierarchyColliders = (grid: StructureGrid): PlayableCollider[] => {
  const out: PlayableCollider[] = [];
  for (const limb of grid.treeHierarchy?.limbs ?? []) {
    if (limb.kind !== 'trunk') continue;
    let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
    let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
    for (const s of limb.samples) {
      minX = Math.min(minX, s.pos[0] - s.radius);
      maxX = Math.max(maxX, s.pos[0] + s.radius);
      minY = Math.min(minY, s.pos[1]);
      maxY = Math.max(maxY, s.pos[1]);
      minZ = Math.min(minZ, s.pos[2] - s.radius);
      maxZ = Math.max(maxZ, s.pos[2] + s.radius);
    }
    if (Number.isFinite(minX) && maxY > Math.max(0, minY))
      out.push({ from: [minX, Math.max(0, minY), minZ], to: [maxX, maxY, maxZ], material: 'wood' });
  }
  return out;
};

export const collectStaticBlockColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly Pick<PlayableCollider, 'from' | 'to'>[] => mergeGridColliders(grid, descriptors, true);

const FIXED_INTERIOR_FIXTURES = new Set(['deck', 'platform', 'edge', 'rail', 'pillar', 'divider']);
const interiorBoxBounds = (
  grid: StructureGrid,
  box: NonNullable<StructureGrid['interiors']>[number]['ir']['boxes'][number],
): Pick<PlayableCollider, 'from' | 'to'> => {
  const [w, , d] = grid.size;
  const originY = grid.originY ?? 0;
  const [x0, z0, x1, z1] = rotatedBoxBounds16(box);
  return {
    from: [x0 / 16 - w / 2, box.from_16[1] / 16 + originY, z0 / 16 - d / 2],
    to: [x1 / 16 - w / 2, box.to_16[1] / 16 + originY, z1 / 16 - d / 2],
  };
};

export const collectStaticInteriorColliders = (
  grid: StructureGrid,
): readonly Pick<PlayableCollider, 'from' | 'to'>[] =>
  (grid.interiors ?? []).flatMap((room) =>
    room.ir.boxes
      .filter((box) => box.collides && box.fixture && FIXED_INTERIOR_FIXTURES.has(box.fixture))
      .map((box) => interiorBoxBounds(grid, box)),
  );

const collectRoomInteriorBoxes = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  room: NonNullable<StructureGrid['interiors']>[number],
  roomIndex: number,
  raw: InteriorColliderInput[],
): void => {
  for (const box of room.ir.boxes) {
    if (!box.collides) continue;
    const material: ColliderMaterial =
      box.layer === 'translucent' ? 'glass' : tileSemantics(catalog, box.tile_id).material;
    raw.push({
      roomIndex,
      id: box.id,
      tag: box.semantic_tag ?? '',
      ...interiorBoxBounds(grid, box),
      material,
    });
  }
};

export const collectInteriorColliders = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
): readonly PlayableCollider[] => {
  const interiors = grid.interiors;
  if (!interiors) return [];
  const [hw, hd] = [grid.size[0] / 2, grid.size[2] / 2];
  const [, originY] = structureFrameOffset(grid);
  const raw: InteriorColliderInput[] = [];
  const clearCells: Vec3[] = [];
  const mounted: PlayableCollider[] = [];
  interiors.forEach((room, roomIndex) => {
    for (const [cx, cy, cz] of room.ir.clear_path_cells)
      clearCells.push([cx - hw, cy + originY, cz - hd]);
    for (const c of room.custom_mounts.flatMap((m) => m.colliders)) {
      mounted.push({
        from: [c.from[0] - hw, c.from[1] + originY, c.from[2] - hd],
        to: [c.to[0] - hw, c.to[1] + originY, c.to[2] - hd],
        material: c.material,
      });
    }
    collectRoomInteriorBoxes(catalog, grid, room, roomIndex, raw);
  });
  const groups = new Map<string, InteriorColliderInput[]>();
  for (const item of raw) {
    const key = interiorGroupKey(item);
    const list = groups.get(key) ?? [];
    list.push(item);
    groups.set(key, list);
  }
  const walkCells = new WalkwayIndex(clearCells);
  return [...groups]
    .flatMap(([key, list]) => mergeGroupClusters(key, list, walkCells))
    .concat(mounted);
};
