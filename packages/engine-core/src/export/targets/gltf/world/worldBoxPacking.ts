import type { WorldBoxCollider } from '../../../../compiler/world/contract';

type Axis = 0 | 1 | 2;
type Triple = [number, number, number];
type Axes = readonly [Axis, Axis, Axis];
const AXES: Axes = [0, 1, 2];
const ORDERS: readonly Axes[] = [
  [0, 2, 1],
  [2, 0, 1],
  [0, 1, 2],
  [1, 0, 2],
  [2, 1, 0],
  [1, 2, 0],
];
const MAX_CELLS = 1_000_000;

const triple = (value: (axis: Axis) => number): Triple => [value(0), value(1), value(2)];

interface Occupancy {
  readonly cells: Uint8Array;
  readonly stride: Triple;
  readonly size: Triple;
}

const rowStart = (grid: Occupancy, x: number, y: number, z: number): number =>
  x + y * grid.stride[1] + z * grid.stride[2];

const writeBox = (grid: Occupancy, min: Triple, max: Triple, value: number): void => {
  for (let z = min[2]; z < max[2]; z += 1) {
    for (let y = min[1]; y < max[1]; y += 1) {
      const row = rowStart(grid, min[0], y, z);
      grid.cells.fill(value, row, row + max[0] - min[0]);
    }
  }
};

const solid = (grid: Occupancy, min: Triple, max: Triple): boolean => {
  for (let z = min[2]; z < max[2]; z += 1) {
    for (let y = min[1]; y < max[1]; y += 1) {
      const row = rowStart(grid, min[0], y, z);
      for (let x = 0; x < max[0] - min[0]; x += 1) {
        if (!grid.cells[row + x]) return false;
      }
    }
  }
  return true;
};

const growBox = (grid: Occupancy, min: Triple, order: Axes): Triple => {
  const max = triple((axis) => min[axis] + 1);
  for (const axis of order) {
    const edge = [...min] as Triple;
    while (max[axis] < grid.size[axis]) {
      edge[axis] = max[axis];
      max[axis] += 1;
      if (solid(grid, edge, max)) continue;
      max[axis] -= 1;
      break;
    }
  }
  return max;
};

const pack = (
  source: Occupancy,
  coordinates: readonly (readonly number[])[],
  order: Axes,
  kind: WorldBoxCollider['kind'],
): WorldBoxCollider[] => {
  const grid = { ...source, cells: source.cells.slice() };
  const [a, b, c] = order;
  const out: WorldBoxCollider[] = [];
  for (let i = 0; i < grid.cells.length; i += 1) {
    const min: Triple = [0, 0, 0];
    min[a] = i % grid.size[a];
    min[b] = Math.floor(i / grid.size[a]) % grid.size[b];
    min[c] = Math.floor(i / (grid.size[a] * grid.size[b]));
    if (!grid.cells[rowStart(grid, ...min)]) continue;
    const max = growBox(grid, min, order);
    writeBox(grid, min, max, 0);
    out.push({
      kind,
      min: triple((axis) => coordinates[axis]![min[axis]]!),
      max: triple((axis) => coordinates[axis]![max[axis]]!),
    });
  }
  return out;
};

const mergeRuns = (group: WorldBoxCollider[], axis: Axis): WorldBoxCollider[] => {
  const packed: WorldBoxCollider[] = [];
  group.sort((a, b) => a.min[axis] - b.min[axis]);
  for (const box of group) {
    const prev = packed[packed.length - 1];
    if (!prev || box.min[axis] > prev.max[axis]) {
      packed.push(box);
      continue;
    }
    const max = triple((other) =>
      other === axis ? Math.max(prev.max[axis], box.max[axis]) : prev.max[other],
    );
    packed[packed.length - 1] = { ...prev, max };
  }
  return packed;
};

const sweep = (boxes: readonly WorldBoxCollider[], axis: Axis): readonly WorldBoxCollider[] => {
  const groups = new Map<string, WorldBoxCollider[]>();
  for (const box of boxes) {
    const key = AXES.filter((other) => other !== axis)
      .map((other) => `${box.min[other]},${box.max[other]}`)
      .join(',');
    const group = groups.get(key);
    if (group) group.push(box);
    else groups.set(key, [box]);
  }
  return [...groups.values()].flatMap((group) => mergeRuns(group, axis));
};

const sweepToFixedPoint = (boxes: readonly WorldBoxCollider[]): readonly WorldBoxCollider[] => {
  let result = boxes;
  for (;;) {
    const packed = AXES.reduce(sweep, result);
    if (packed.length === result.length) return packed;
    result = packed;
  }
};

const packKind = (boxes: readonly WorldBoxCollider[]): readonly WorldBoxCollider[] => {
  if (boxes.length < 2) return boxes;
  const coordinates = AXES.map((axis) =>
    [...new Set(boxes.flatMap((box) => [box.min[axis], box.max[axis]]))].sort((a, b) => a - b),
  );
  const size = triple((axis) => coordinates[axis]!.length - 1);
  const cellCount = size[0] * size[1] * size[2];
  if (cellCount === 0) return boxes;
  if (cellCount > MAX_CELLS) return sweepToFixedPoint(boxes);
  const indices = coordinates.map((values) => new Map(values.map((value, i) => [value, i])));
  const grid: Occupancy = {
    cells: new Uint8Array(cellCount),
    size,
    stride: [1, size[0], size[0] * size[1]],
  };
  for (const box of boxes) {
    const min = triple((axis) => indices[axis]!.get(box.min[axis])!);
    const max = triple((axis) => indices[axis]!.get(box.max[axis])!);
    writeBox(grid, min, max, 1);
  }
  let best = boxes;
  for (const order of ORDERS) {
    const packed = pack(grid, coordinates, order, boxes[0]!.kind);
    if (packed.length < best.length) best = packed;
  }
  return best;
};

/** Repack the exact solid union using input face coordinates, so openings stay empty. */
export const packWorldBoxes = (boxes: readonly WorldBoxCollider[]): readonly WorldBoxCollider[] => {
  const groups = new Map<WorldBoxCollider['kind'], WorldBoxCollider[]>();
  for (const box of boxes) {
    const group = groups.get(box.kind);
    if (group) group.push(box);
    else groups.set(box.kind, [box]);
  }
  return [...groups.values()].flatMap(packKind);
};
