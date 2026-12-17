import { structureFrameOffset } from './frame';
import type { Vec3 } from '../../../model/identity';
import type { PlayableCollider, StructureGrid } from '../contract';
import { rotatedBoxBounds16 } from '../interior/zoneRect';
import { isInteriorVoxelDescriptor, type BlockDescriptor } from '../tiles/blocks';
import { tileSemantics } from '../tiles/tileSemantics';
import { cellCollisionBoxes, physicsStates } from './blockPhysics';
import {
  clearCellsToWorld,
  mergeCoplanarColliders,
  mergeInteriorColliders,
  type InteriorColliderInput,
} from './colliderMerge';

type ColliderMaterial = PlayableCollider['material'];

const isOccludedSolidVoxel = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x <= 0 || x + 1 >= w || y <= 0 || y + 1 >= h || z <= 0 || z + 1 >= d) return false;
  const solidAt = (nx: number, ny: number, nz: number): boolean => {
    const v = grid.voxels[(ny * d + nz) * w + nx]!;
    return v > 0 && mats[v] !== null;
  };
  return (
    solidAt(x - 1, y, z) &&
    solidAt(x + 1, y, z) &&
    solidAt(x, y - 1, z) &&
    solidAt(x, y + 1, z) &&
    solidAt(x, y, z - 1) &&
    solidAt(x, y, z + 1)
  );
};

const cellMatches = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  x: number,
  y: number,
  z: number,
  mat: ColliderMaterial,
): boolean => {
  const [w, _h, d] = grid.size;
  const i = (y * d + z) * w + x;
  return !visited[i] && grid.voxels[i]! > 0 && mats[grid.voxels[i]!] === mat;
};

const spanMatches = (
  grid: StructureGrid,
  mats: readonly (ColliderMaterial | null)[],
  visited: Uint8Array,
  bounds: readonly [number, number, number, number, number, number],
  mat: ColliderMaterial,
): boolean => {
  for (let y = bounds[1]; y < bounds[4]; y += 1) {
    for (let z = bounds[2]; z < bounds[5]; z += 1) {
      for (let x = bounds[0]; x < bounds[3]; x += 1) {
        if (!cellMatches(grid, mats, visited, x, y, z, mat)) return false;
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
      const slice: [number, number, number, number, number, number] = [
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
      ];
      slice[ax] = b[ax + 3]!;
      slice[ax + 3] = b[ax + 3]! + 1;
      if (!spanMatches(grid, mats, visited, slice, mat)) break;
      b[ax + 3]! += 1;
    }
  }
  return { x0: b[0], y0: b[1], z0: b[2], x1: b[3], y1: b[4], z1: b[5] };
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
  let bestVol = (best.x1 - best.x0) * (best.y1 - best.y0) * (best.z1 - best.z0);
  for (let i = 1; i < AXIS_PERMS.length; i += 1) {
    const cand = tryAxisOrder(grid, mats, visited, x0, y0, z0, mat, AXIS_PERMS[i]!);
    const vol = (cand.x1 - cand.x0) * (cand.y1 - cand.y0) * (cand.z1 - cand.z0);
    if (vol > bestVol) {
      best = cand;
      bestVol = vol;
    }
  }
  for (let y = best.y0; y < best.y1; y += 1) {
    for (let z = best.z0; z < best.z1; z += 1) {
      for (let x = best.x0; x < best.x1; x += 1) visited[(y * d + z) * w + x] = 1;
    }
  }
  return best;
};

const EPS = 1e-6;

/** One linear merge pass along `ax`: boxes sharing material and cross-section join end to end. */
const sweepAxis = (boxes: readonly PlayableCollider[], ax: 0 | 1 | 2): PlayableCollider[] => {
  const [o1, o2] = [(ax + 1) % 3, (ax + 2) % 3] as const;
  const keyOf = (b: PlayableCollider) =>
    `${b.material}|${b.from[o1]}|${b.to[o1]}|${b.from[o2]}|${b.to[o2]}`;
  const sorted = boxes
    .map((b) => ({ key: keyOf(b), b }))
    .sort((p, q) => (p.key < q.key ? -1 : p.key > q.key ? 1 : p.b.from[ax]! - q.b.from[ax]!));
  const out: PlayableCollider[] = [];
  let prevKey = '';
  for (const { key, b } of sorted) {
    const last = out[out.length - 1];
    if (last && key === prevKey && b.from[ax]! <= last.to[ax]! + EPS) {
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

const sweepMerge = (boxes: readonly PlayableCollider[]): readonly PlayableCollider[] => {
  let work = boxes;
  for (let pass = 0; pass < 2; pass += 1) {
    for (const ax of [0, 2, 1] as const) work = sweepAxis(work, ax);
  }
  return work;
};

/** Collision boxes of every non-cube colliding block, from the physics authority. */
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
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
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
  const [w, _h, d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const colliders: PlayableCollider[] = [];
  for (let idx = 0; idx < visited.length; idx += 1) {
    const v = visited[idx] ? 0 : grid.voxels[idx]!;
    const mat = v > 0 ? mats[v]! : null;
    if (!mat) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    if (!exact && isOccludedSolidVoxel(grid, mats, x, y, z)) continue;
    const box = expandColliderBox(grid, mats, visited, x, y, z, mat);
    colliders.push({
      from: [box.x0 - hw, box.y0 + originY, box.z0 - hd],
      to: [box.x1 - hw, box.y1 + originY, box.z1 - hd],
      material: mat,
    });
  }
  return colliders;
};

const mergeGridColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  staticShell: boolean,
): readonly PlayableCollider[] => {
  const [w, h, d] = grid.size;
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
  const originY = grid.originY ?? 0;
  const colliders = collectFullBlockColliders(grid, mats, visited, staticShell, originY);
  const shaped = shapedColliders(grid, palette, originY);
  const full = mergeCoplanarColliders(colliders);
  // A stair tread can share its entire face with a solid block of the same material.
  if (shaped.length === 0) return full;
  return sweepMerge(full.length === 0 ? shaped : [...full, ...shaped]);
};

const collectTreeHierarchyColliders = (grid: StructureGrid): PlayableCollider[] => {
  const hierarchy = grid.treeHierarchy;
  if (!hierarchy) return [];
  const out: PlayableCollider[] = [];
  for (const limb of hierarchy.limbs) {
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
    if (Number.isFinite(minX) && maxY > Math.max(0, minY)) {
      out.push({
        from: [minX, Math.max(0, minY), minZ],
        to: [maxX, maxY, maxZ],
        material: 'wood',
      });
    }
  }
  return out;
};

export const mergeColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly PlayableCollider[] => [
  ...mergeGridColliders(grid, descriptors, false),
  ...collectTreeHierarchyColliders(grid),
];

export const collectStaticBlockColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly Pick<PlayableCollider, 'from' | 'to'>[] => mergeGridColliders(grid, descriptors, true);

const fixed = new Set(['deck', 'platform', 'edge', 'rail', 'pillar', 'divider']);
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

/** The world has fixed architectural solids; mounted playable metadata owns interior props. */
export const collectStaticInteriorColliders = (
  grid: StructureGrid,
): readonly Pick<PlayableCollider, 'from' | 'to'>[] =>
  (grid.interiors ?? []).flatMap((room) =>
    room.ir.boxes
      .filter((box) => box.collides && box.fixture && fixed.has(box.fixture))
      .map((box) => interiorBoxBounds(grid, box)),
  );

export const collectInteriorColliders = (
  catalog: import('../../surface/surfaceLookup').SurfaceCatalog,
  grid: StructureGrid,
): readonly PlayableCollider[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const [, originY] = structureFrameOffset(grid);
  const raw: InteriorColliderInput[] = [];
  const clearCells: Vec3[] = [];
  const mounted: PlayableCollider[] = [];
  const world = ([x, y, z]: Vec3): Vec3 => [x - hw, y + originY, z - hd];
  const interiors = grid.interiors;
  if (!interiors) return [];
  interiors.forEach((room, roomIndex) => {
    clearCells.push(
      ...clearCellsToWorld(room.ir.clear_path_cells, hw, hd).map(
        (c) => [c[0], c[1] + originY, c[2]] as const,
      ),
    );
    for (const collider of room.custom_mounts.flatMap((m) => m.colliders)) {
      mounted.push({
        from: world(collider.from),
        to: world(collider.to),
        material: collider.material,
      });
    }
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
  });
  const merged = mergeInteriorColliders(raw, clearCells);
  return merged.concat(mounted);
};
