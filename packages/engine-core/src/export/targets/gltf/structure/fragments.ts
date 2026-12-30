import { cellIndices, readCell, brickOrigin } from '../../../../compiler/structure/bricks';
import type { RegionalFragments } from '../../../../../../library/sdk/spec/regionalIndex';
import type { StructureBakedBatch, StructureGrid } from '../../../../compiler/structure/contract';
import { structureFrameOffset } from '../../../../compiler/structure/spatial';
import type { MaterialPolicy } from '../../../../model/materialPolicy';

export interface FaceGroup {
  readonly material: string;
  readonly policy: MaterialPolicy;
  readonly batch: StructureBakedBatch;
  readonly uvs: Float64Array;
  readonly tile: number;
  readonly own: readonly number[];
}

/** The openings of one room that show the same thing while its inside does not stand. */
export interface Backing {
  readonly room: string;
  readonly positions: number[];
  readonly normals: number[];
  readonly indices: number[];
}

type Role = keyof RegionalFragments;
type Point = [number, number, number];
export interface Bin {
  id: string;
  role: Role;
  min: Point;
  max: Point;
  materials: Map<string, FaceGroup[]>;
  backings: Backing[];
}
const axes = [0, 1, 2] as const;
function include(bin: Bin, point: Point) {
  for (const a of axes) {
    bin.min[a] = Math.min(bin.min[a], 16 * Math.floor(point[a] / 16));
    bin.max[a] = Math.max(bin.max[a], 16 * Math.ceil(point[a] / 16));
  }
}
function corner(p: readonly number[], offset: number, origin: readonly number[]): Point {
  return [p[offset]! - origin[0]!, p[offset + 1]! - origin[1]!, p[offset + 2]! - origin[2]!];
}
export function editableState(grid: StructureGrid, i: number) {
  const v = readCell(grid.voxels, i);
  if (v <= 0 || grid.customTags.has(i)) return;
  const shape = grid.states[v]!.descriptor.shape;
  if (shape !== 'door' && shape !== 'trapdoor') return v;
}

export function installedPoint(grid: StructureGrid, position: readonly number[]): Point {
  return [
    position[0]! + grid.size[0] / 2 - 0.5,
    position[1]! - (grid.originY ?? 0),
    position[2]! + grid.size[2] / 2 - 0.5,
  ];
}

function brickKey(grid: StructureGrid, x: number, y: number, z: number) {
  return (x >> 4) + (z >> 4) * grid.voxels.stride + (y >> 4) * grid.voxels.layer;
}

/** Only native cells and installed models can own a page. Keep wire order Y/Z/X. */
export function occupiedBricks(
  grid: StructureGrid,
  installed: readonly { position: readonly number[] }[],
) {
  const keys = new Set<number>();
  const [w, , d] = grid.size;
  for (const i of cellIndices(grid.voxels, 1)) {
    const row = Math.floor(i / w);
    const key = brickKey(grid, i % w, Math.floor(row / d), row % d);
    if (!keys.has(key) && editableState(grid, i)) keys.add(key);
  }
  for (const { position } of installed) keys.add(brickKey(grid, ...installedPoint(grid, position)));
  return new Map(
    [...keys]
      .sort((a, b) => a - b)
      .map((key) => [key, brickOrigin(grid.voxels, key).map((n) => n >> 4) as Point]),
  );
}

function ownerAddress(
  grid: StructureGrid,
  bricks: ReturnType<typeof occupiedBricks>,
  point: Point,
  support?: readonly number[],
) {
  const at = axes.map((a) => Math.min(grid.size[a] - 1, Math.max(0, point[a]))) as Point;
  const local = bricks.get(brickKey(grid, ...at));
  if (local) return local;
  // Overhanging trim stays with its carrier. An unlabelled decal or opening
  // keeps its full bounds and belongs to the closest occupied brick.
  if (support) {
    const carrier = bricks.get(brickKey(grid, support[0]!, support[1]!, support[2]!));
    if (!carrier) throw new Error(grid.id + ' missing trim brick at ' + support);
    return carrier;
  }
  let best: Point | undefined,
    distance = Infinity;
  for (const brick of bricks.values()) {
    let sum = 0;
    for (const a of axes) {
      const offset = point[a] - 16 * brick[a];
      sum += Math.max(0, -offset, offset - 16) ** 2;
    }
    if (sum < distance) {
      best = brick;
      distance = sum;
    }
  }
  if (!best) throw new Error(grid.id + ' missing structure brick at ' + point);
  return best;
}
function addGroup(bin: Bin, group: FaceGroup) {
  const groups = bin.materials.get(group.material);
  if (groups) groups.push(group);
  else bin.materials.set(group.material, [group]);
}
function split(
  role: Role,
  group: FaceGroup,
  origin: readonly number[],
  bounds: { min: Point; max: Point },
  owner: (role: Role, point: Point, key?: string, support?: readonly number[]) => Bin,
) {
  const lists = new Map<Bin, number[]>();
  for (const q of group.own) {
    const label = group.batch.owners?.[q];
    const key =
      typeof label === 'string'
        ? label
        : typeof label === 'object' && 'fixture' in label
          ? label.fixture
          : undefined;
    const p = corner(group.batch.positions, q * 12, origin);
    const opposite = corner(group.batch.positions, q * 12 + 6, origin);
    for (const a of axes) p[a] = (p[a] + opposite[a]) / 2 - group.batch.normals[q * 12 + a]! / 32;
    const bin = owner(
      role,
      p,
      key,
      typeof label === 'object' && 'trim' in label ? label.trim[0] : undefined,
    );
    for (let k = q * 12; k < q * 12 + 12; k += 3) {
      include(bin, corner(group.batch.positions, k, origin));
      if (role === 'exterior')
        for (const a of axes) {
          const value = group.batch.positions[k + a]!;
          bounds.min[a] = Math.min(bounds.min[a], value);
          bounds.max[a] = Math.max(bounds.max[a], value);
        }
    }
    let list = lists.get(bin);
    if (!list) lists.set(bin, (list = []));
    list.push(q);
  }
  for (const [bin, own] of lists) addGroup(bin, { ...group, own });
}
/** A quad is never split. Discover its one owner. */
export function partitionFaces(
  grid: StructureGrid,
  bricks: ReturnType<typeof occupiedBricks>,
  roles: Record<'exterior' | 'interior', FaceGroup[]>,
  backings: readonly Backing[],
) {
  const origin = structureFrameOffset(grid);
  const bins = new Map<string, Bin>();
  const owners = new Map<string, Bin>();
  function owner(role: Role, point: Point, key?: string, support?: readonly number[]) {
    const known = key && owners.get(key);
    if (known) return known;
    const at = role === 'distant' ? [0, 0, 0] : ownerAddress(grid, bricks, point, support);
    const id = [role, ...at].join('/');
    let bin = bins.get(id);
    if (!bin) {
      bin = {
        role,
        id,
        min: at.map((n) => n * 16) as Point,
        max: at.map((n) => n * 16 + 16) as Point,
        materials: new Map(),
        backings: [],
      };
      bins.set(id, bin);
    }
    if (key) owners.set(key, bin);
    return bin;
  }
  const min: Point = [Infinity, Infinity, Infinity];
  const max: Point = [-Infinity, -Infinity, -Infinity];
  for (const role of ['exterior', 'interior'] as const)
    for (const group of roles[role]) split(role, group, origin, { min, max }, owner);
  for (const backing of backings) {
    const bin = owner('exterior', corner(backing.positions, 0, origin));
    for (let k = 0; k < backing.positions.length; k += 3)
      include(bin, corner(backing.positions, k, origin));
    bin.backings.push(backing);
  }
  // Share the exterior at rest, with its original atlas.
  const distant = owner('distant', [0, 0, 0]);
  for (const group of roles.exterior) addGroup(distant, group);
  distant.backings = [...backings];
  for (const bin of bins.values()) {
    if (bin.role !== 'exterior') continue;
    include(distant, bin.min);
    include(distant, bin.max);
  }
  return { bins: [...bins.values()], min, max };
}
