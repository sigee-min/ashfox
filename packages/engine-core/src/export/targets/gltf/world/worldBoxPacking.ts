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
  const max: Triple = [min[0] + 1, min[1] + 1, min[2] + 1];
  const edge: Triple = [min[0], min[1], min[2]];
  for (let o = 0; o < 3; o += 1) {
    const axis = order[o]!;
    edge[0] = min[0];
    edge[1] = min[1];
    edge[2] = min[2];
    const limit = grid.size[axis];
    while (max[axis] < limit) {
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
  const cells = source.cells.slice();
  const grid: Occupancy = { ...source, cells };
  const [a, b, c] = order;
  const sa = grid.size[a];
  const sb = grid.size[b];
  const sc = grid.size[c];
  const sta = grid.stride[a];
  const stb = grid.stride[b];
  const stc = grid.stride[c];
  const out: WorldBoxCollider[] = [];
  const min: Triple = [0, 0, 0];
  for (let ic = 0; ic < sc; ic += 1) {
    const baseC = ic * stc;
    min[c] = ic;
    for (let ib = 0; ib < sb; ib += 1) {
      const baseCB = baseC + ib * stb;
      min[b] = ib;
      for (let ia = 0; ia < sa; ia += 1) {
        if (!cells[baseCB + ia * sta]) continue;
        min[a] = ia;
        const max = growBox(grid, min, order);
        writeBox(grid, min, max, 0);
        out.push({
          kind,
          min: [coordinates[0]![min[0]]!, coordinates[1]![min[1]]!, coordinates[2]![min[2]]!],
          max: [coordinates[0]![max[0]]!, coordinates[1]![max[1]]!, coordinates[2]![max[2]]!],
        });
      }
    }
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
