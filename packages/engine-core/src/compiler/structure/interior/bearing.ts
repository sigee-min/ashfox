/**
 * Neutral load rules of a structure that declares rooms: every block reaches the ground through
 * bearing or attachment faces within the reach of its material, stairs keep their headroom, no
 * block juts into a room at waist height, and a source that needs exhaust has a way out.
 */
import { classifyRoomCell, voxelAt } from '../spatial';
import type { IntVec3 } from '../../../project/structure/contract';
import type { GridState, StructureGrid } from '../contract';
import type { StructureCatalog } from '../tiles';

export interface StructureFault {
  readonly code: string;
  readonly cell: IntVec3;
  readonly message: string;
}

const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;

const fault = (code: string, cell: IntVec3, message: string): StructureFault => ({
  code,
  cell,
  message: `${message} at (${cell.join(',')})`,
});

const blockAt = (grid: StructureGrid, x: number, y: number, z: number): GridState | undefined => {
  const value = voxelAt(grid, x, y, z);
  return value > 0 ? grid.states[value] : undefined;
};

const isFull = (block: GridState | undefined): boolean => block?.descriptor.shape === 'full';

const stepKeys = (grid: StructureGrid): ReadonlySet<string> =>
  new Set((grid.stairs ?? []).flatMap((stair) => stair.stepCells.map((cell) => cell.join(','))));

const blockedStair = (grid: StructureGrid): StructureFault | undefined => {
  const steps = stepKeys(grid);
  for (const stair of grid.stairs ?? []) {
    for (const [x, y, z] of stair.stepCells) {
      for (const head of [y + 1, y + 2]) {
        if (isFull(blockAt(grid, x, head, z)) && !steps.has(`${x},${head},${z}`))
          return fault('structure.stair-blocked', [x, head, z], `Stair ${stair.id} is blocked`);
      }
    }
  }
  return undefined;
};

/** A full block one block above a room floor that only a wall holds juts out of that wall. */
const wallIntrusion = (grid: StructureGrid): StructureFault | undefined => {
  const steps = stepKeys(grid);
  for (const room of grid.rooms) {
    const y = room.from[1] + 2;
    const inside = (x: number, z: number) => classifyRoomCell(room, x, y, z) === 'interior';
    for (let x = room.from[0] + 1; x < room.to[0]; x += 1) {
      for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
        if (!inside(x, z) || steps.has(`${x},${y},${z}`)) continue;
        if (!isFull(blockAt(grid, x, y, z)) || blockAt(grid, x, y - 1, z)) continue;
        const held = SIDES.filter(([dx, dz]) => blockAt(grid, x + dx, y, z + dz));
        if (held.length && held.every(([dx, dz]) => !inside(x + dx, z + dz)))
          return fault('structure.wall-intrusion', [x, y, z], `A block juts into ${room.name}`);
      }
    }
  }
  return undefined;
};

/** A cell a load is passed on to and the reach that step spends. */
type LoadStep = readonly [x: number, y: number, z: number, cost: number];

/** Stair and slab forms also bear along edges; hanging forms and posts hang for free. */
const loadSteps = (grid: StructureGrid, [x, y, z]: IntVec3): readonly LoadStep[] => {
  const source = blockAt(grid, x, y, z);
  const under = blockAt(grid, x, y - 1, z);
  const hangs = under?.descriptor.hanging || under?.descriptor.shape === 'post';
  const edges = SIDES.flatMap(([dx, dz]) =>
    [1, -1]
      .filter((dy) => {
        const edge = blockAt(grid, x + dx, y + dy, z + dz);
        return edge && (!isFull(source) || !isFull(edge));
      })
      .map((dy): LoadStep => [x + dx, y + dy, z + dz, dy > 0 ? 0 : 1]),
  );
  const sides = SIDES.map(([dx, dz]): LoadStep => [x + dx, y, z + dz, 1]);
  return [[x, y + 1, z, 0], [x, y - 1, z, hangs ? 0 : 1], ...sides, ...edges];
};

const cellOf = ([w, , d]: IntVec3, key: number): IntVec3 => [
  key % w,
  Math.floor(key / (w * d)),
  Math.floor(key / w) % d,
];

/**
 * Cheapest support first: resting costs nothing, each sideways or downward attachment costs one
 * block of reach, and a block stands only within the reach of its material.
 */
const unsupported = (
  grid: StructureGrid,
  catalog: Pick<StructureCatalog, 'supportReach'>,
): StructureFault | undefined => {
  const [w, h, d] = grid.size;
  const cost = new Map<number, number>();
  const queues: IntVec3[][] = [[]];
  const reach = grid.states.map((state, i) => (i ? catalog.supportReach(state) : 0));
  const visit = (x: number, y: number, z: number, spent: number): void => {
    const value = voxelAt(grid, x, y, z);
    if (value <= 0 || spent > reach[value]!) return;
    const key = (y * d + z) * w + x;
    if ((cost.get(key) ?? Infinity) <= spent) return;
    cost.set(key, spent);
    (queues[spent] ??= []).push([x, y, z]);
  };
  const floor = Math.min(h, Math.max(0, -(grid.originY ?? 0)) + 1) * d * w;
  for (let key = 0; key < floor; key += 1) visit(...cellOf(grid.size, key), 0);
  for (let spent = 0; spent < queues.length; spent += 1) {
    for (const cell of (queues[spent] ??= [])) {
      for (const [x, y, z, step] of loadSteps(grid, cell)) visit(x, y, z, spent + step);
    }
  }
  for (let key = floor; key < h * d * w; key += 1) {
    const cell = cellOf(grid.size, key);
    const block = blockAt(grid, ...cell);
    if (block && !cost.has(key))
      return fault('structure.unsupported', cell, `Nothing carries ${block.block}`);
  }
  return undefined;
};

/** Open air straight up, or a chimney stack beside the source that is whole up to its top. */
const hasExhaust = (grid: StructureGrid, [sx, sy, sz]: IntVec3): boolean => {
  const filled = (x: number, y: number, z: number) => voxelAt(grid, x, y, z) > 0;
  let open = true;
  for (let y = sy + 1; y < grid.size[1]; y += 1) open &&= !filled(sx, y, sz);
  if (open) return true;
  return (grid.chimneyTops ?? []).some(([cx, top, cz]) =>
    [-1, 0, 1].some((dx) =>
      [-1, 0, 1].some((dz) => {
        if (Math.abs(sx + dx - cx) > 1 || Math.abs(sz + dz - cz) > 1) return false;
        let whole = true;
        for (let y = sy; y <= top; y += 1) whole &&= filled(sx + dx, y, sz + dz);
        return whole;
      }),
    ),
  );
};

const blockedExhaust = (grid: StructureGrid): StructureFault | undefined => {
  for (const interior of grid.interiors ?? []) {
    for (const mount of interior.custom_mounts) {
      const spec = interior.input.props?.find((prop) => prop.id === mount.id);
      if (!spec?.profile?.exhaust) continue;
      const cell = mount.at_16.map((v) => Math.floor(v / 16)) as never as IntVec3;
      if (!hasExhaust(grid, cell))
        return fault('structure.blocked-exhaust', cell, `${mount.id} has no exhaust to the sky`);
    }
  }
  return undefined;
};

export const structureFault = (
  grid: StructureGrid,
  catalog: Pick<StructureCatalog, 'supportReach'>,
): StructureFault | undefined =>
  blockedStair(grid) ?? wallIntrusion(grid) ?? unsupported(grid, catalog) ?? blockedExhaust(grid);
