import type { Vec3 } from '../../../model/identity';
import type { PlayableCollider, StructureGrid } from '../contract';
import { rotatedBoxBounds16 } from '../interior/zoneRect';
import type { BlockDescriptor } from '../tiles/blocks';
import { tileSemantics } from '../tiles/tileSemantics';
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

export const mergeColliders = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly PlayableCollider[] => {
  const [w, h, d] = grid.size;
  const hw = w / 2;
  const hd = d / 2;
  const mats: (ColliderMaterial | null)[] = descriptors.map((desc, idx) =>
    idx === 0 || desc.passable ? null : desc.material,
  );
  const visited = new Uint8Array(w * h * d);
  const colliders: PlayableCollider[] = [];
  for (let idx = 0; idx < visited.length; idx += 1) {
    if (visited[idx]) continue;
    const v = grid.voxels[idx]!;
    const mat = v > 0 ? mats[v]! : null;
    if (!mat) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    if (isOccludedSolidVoxel(grid, mats, x, y, z)) continue;
    const box = expandColliderBox(grid, mats, visited, x, y, z, mat);
    colliders.push({
      from: [box.x0 - hw, box.y0, box.z0 - hd],
      to: [box.x1 - hw, box.y1, box.z1 - hd],
      material: mat,
    });
  }
  return mergeCoplanarColliders(colliders);
};

const NON_COLLIDING_INTERIOR_TAGS =
  'drapery:,floor_,baseboard_,wainscot_,molding_,ceiling_,window_pane_,partition_door,story_'.split(
    ',',
  );

const isCollidingInteriorBox = (tag: string): boolean =>
  !NON_COLLIDING_INTERIOR_TAGS.some((p) => tag.startsWith(p));

export const collectInteriorColliders = (grid: StructureGrid): readonly PlayableCollider[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const raw: InteriorColliderInput[] = [];
  const clearCells: Vec3[] = [];
  (grid.interiors ?? []).forEach((room, roomIndex) => {
    clearCells.push(...clearCellsToWorld(room.ir.clear_path_cells, hw, hd));
    for (const box of room.ir.boxes) {
      if (!isCollidingInteriorBox(box.semantic_tag ?? '')) continue;
      const material: ColliderMaterial =
        box.layer === 'translucent' ? 'glass' : tileSemantics(box.tile_id).material;
      const [x0, z0, x1, z1] = rotatedBoxBounds16(box);
      raw.push({
        roomIndex,
        id: box.id,
        tag: box.semantic_tag ?? '',
        from: [x0 / 16 - hw, box.from_16[1] / 16, z0 / 16 - hd],
        to: [x1 / 16 - hw, box.to_16[1] / 16, z1 / 16 - hd],
        material,
      });
    }
  });
  return mergeInteriorColliders(raw, clearCells);
};
