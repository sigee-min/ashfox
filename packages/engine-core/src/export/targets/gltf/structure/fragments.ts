import type {
  RegionalFragments,
  RegionalLeaf,
} from '../../../../../../library/sdk/spec/regionalIndex';
import type { StructureGrid } from '../../../../compiler/structure/contract';
import { structureFrameOffset } from '../../../../compiler/structure/spatial';
import { resolveStructureLayerMaterial } from '../../../../compiler/structure';
import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import type { TextureAsset } from '../../../../model/texture';
import { buildTreeLeafBlockMaterial } from '../material/material';

export const lookOf = (batch: StructureBakedBatch, texture: TextureAsset) => {
  const policy = resolveStructureLayerMaterial(batch.layer, texture);
  const foliage = Boolean(batch.isFoliage);
  const masked = policy.alphaMode === 'MASK' ? policy.alphaCutoff : undefined;
  const look = {
    glows: !foliage && policy.emissiveFactor !== undefined,
    cutoff: foliage ? buildTreeLeafBlockMaterial(0).alphaCutoff : masked,
    foliage,
  };
  return { policy, look };
};

export type FaceGroup = ReturnType<typeof lookOf> & {
  readonly batch: StructureBakedBatch;
  readonly uvs: Float64Array;
  readonly tile: number;
  readonly own: readonly number[];
};

/** The openings of one room that show the same thing while its inside does not stand. */
export interface Backing {
  readonly room: string;
  readonly positions: number[];
  readonly normals: number[];
  readonly indices: number[];
}

type Role = keyof RegionalFragments;
type Point = [number, number, number];
interface Bin {
  id: string;
  role: Role;
  min: Point;
  max: Point;
  groups: FaceGroup[];
  backings: Backing[];
}
const axes = [0, 1, 2] as const;
function include(bin: Bin, point: Point, radius = 0) {
  for (const a of axes) {
    bin.min[a] = Math.min(bin.min[a], 16 * Math.floor((point[a] - radius) / 16));
    bin.max[a] = Math.max(bin.max[a], 16 * Math.ceil((point[a] + radius) / 16));
  }
}
function corner(p: readonly number[], offset: number, origin: readonly number[]): Point {
  return [p[offset]! - origin[0]!, p[offset + 1]! - origin[1]!, p[offset + 2]! - origin[2]!];
}
function ownerAddress(grid: StructureGrid, point: Point) {
  return axes.map((a) =>
    Math.floor(Math.min(grid.size[a] - 1, Math.max(0, point[a])) / 16),
  ) as Point;
}
function extend(
  bin: Bin,
  group: FaceGroup,
  q: number,
  origin: readonly number[],
  leaf?: RegionalLeaf,
) {
  const pivot = leaf?.pivot.map((v) => v / 16) as Point | undefined;
  let radius = 0;
  for (let k = q * 12; k < q * 12 + 12; k += 3) {
    const p = corner(group.batch.positions, k, origin);
    include(bin, p);
    if (pivot)
      radius = Math.max(radius, Math.hypot(p[0] - pivot[0], p[1] - pivot[1], p[2] - pivot[2]));
  }
  if (pivot) include(bin, pivot, radius + (leaf?.motion === 'slide' ? 1 : 0));
}

function split(
  role: Role,
  group: FaceGroup,
  origin: readonly number[],
  leaves: ReadonlyMap<string, RegionalLeaf>,
  owner: (role: Role, point: Point, key?: string) => Bin,
) {
  const lists = new Map<Bin, number[]>();
  for (const q of group.own) {
    const label = group.batch.owners?.[q];
    const leaf = typeof label === 'object' && 'leaf' in label ? leaves.get(label.leaf) : undefined;
    const key =
      typeof label === 'string'
        ? label
        : typeof label === 'object' && 'fixture' in label
          ? label.fixture
          : undefined;
    const p = corner(group.batch.positions, q * 12, origin);
    const opposite = corner(group.batch.positions, q * 12 + 6, origin);
    for (const a of axes) p[a] = (p[a] + opposite[a]) / 2 - group.batch.normals[q * 12 + a]! / 32;
    const bin = owner(role, p, leaf ? 'leaf/' + leaf.id : key && 'light/' + key);
    extend(bin, group, q, origin, leaf);
    let list = lists.get(bin);
    if (!list) lists.set(bin, (list = []));
    list.push(q);
  }
  for (const [bin, own] of lists) bin.groups.push({ ...group, own });
}
/** A quad is never split. Discover its one owner through the entire swept box. */
export function partitionFaces(
  grid: StructureGrid,
  roles: Record<'exterior' | 'interior', FaceGroup[]>,
  backings: readonly Backing[],
) {
  const origin = structureFrameOffset(grid);
  const bins = new Map<string, Bin>();
  const owners = new Map<string, Bin>();
  const leaves = new Map(grid.leaves?.map((leaf) => [leaf.id, leaf]));
  function owner(role: Role, point: Point, key?: string) {
    const known = key && owners.get(key);
    if (known) return known;
    const at = role === 'distant' ? [0, 0, 0] : ownerAddress(grid, point);
    const id = [role, ...at].join('/');
    let bin = bins.get(id);
    if (!bin) {
      bin = {
        role,
        id,
        min: at.map((n) => n * 16) as Point,
        max: at.map((n) => n * 16 + 16) as Point,
        groups: [],
        backings: [],
      };
      bins.set(id, bin);
    }
    if (key) owners.set(key, bin);
    return bin;
  }
  for (const role of ['exterior', 'interior'] as const)
    for (const group of roles[role]) split(role, group, origin, leaves, owner);
  for (const backing of backings) {
    const bin = owner('exterior', corner(backing.positions, 0, origin));
    for (let k = 0; k < backing.positions.length; k += 3)
      include(bin, corner(backing.positions, k, origin));
    bin.backings.push(backing);
  }
  // Share the exterior at rest, with its original atlas and the full swept envelope.
  const distant = owner('distant', [0, 0, 0]);
  distant.groups = roles.exterior;
  distant.backings = [...backings];
  for (const bin of bins.values()) {
    if (bin.role !== 'exterior') continue;
    include(distant, bin.min);
    include(distant, bin.max);
  }
  return {
    bins: [...bins.values()],
    leaves: grid.leaves?.map((leaf) => {
      const bin = owners.get('leaf/' + leaf.id);
      if (bin?.role !== leaf.role) throw new Error(grid.id + ' missing leaf owner ' + leaf.id);
      return { ...leaf, fragment: bin.id };
    }),
  };
}
