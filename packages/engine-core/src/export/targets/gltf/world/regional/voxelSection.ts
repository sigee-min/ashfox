import type { RegionalVoxelDirectory as Directory } from '../../../../../../../library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';

type Point = readonly [number, number, number];
type Face = readonly [number, number, number];
export interface CellBox {
  low: Point;
  high: Point;
  faces: readonly Face[];
}
export interface CellState {
  collision: number;
  transmission: number;
  boxes: CellBox[];
}

function dictionary<T>() {
  const rows: T[] = [];
  const keys = new Map<string, number>();
  function intern(row: T) {
    const key = JSON.stringify(row);
    const known = keys.get(key);
    if (known !== undefined) return known;
    const at = rows.push(row) - 1;
    keys.set(key, at);
    return at;
  }
  return { rows, intern };
}

interface Grid {
  at: Point;
  cells: CellState[];
}

function fractionsOf(grid: Grid, grids: Map<string, Grid>) {
  const values = new Set<number>();
  const seen = new Set<CellState>();
  function add(state: CellState | undefined) {
    if (!state || seen.has(state)) return;
    seen.add(state);
    for (const { low, high } of state.boxes) for (const n of [...low, ...high]) values.add(n);
  }
  grid.cells.forEach(add);
  for (const axis of [0, 1, 2] as const) {
    const stride = [1, 256, 16][axis]!;
    for (const delta of [-1, 1]) {
      const at = [...grid.at];
      at[axis] = grid.at[axis] + delta;
      const other = grids.get(at.join());
      if (!other) continue;
      other.cells.forEach((cell, i) => {
        if (((i / stride) & 15) === (delta === 1 ? 0 : 15)) add(cell);
      });
    }
  }
  values.delete(0);
  values.delete(1);
  return [...values].sort((a, b) => a - b);
}

function compareBox(a: CellBox, b: CellBox) {
  for (const side of ['low', 'high'] as const)
    for (const i of [0, 1, 2] as const) {
      const d = a[side][i] - b[side][i];
      if (d) return d;
    }
  return 0;
}

function encodeGrid(grid: Grid, fractions: number[], place: string) {
  const faces = dictionary<Face>();
  const states = dictionary<CellState>();
  const indices = new Map<CellState, number>();
  const bytes = new Uint8Array(512 + 4096 * 2);
  const view = new DataView(bytes.buffer);
  grid.cells.forEach((state, i) => {
    let id = indices.get(state);
    if (id === undefined) {
      state.boxes.sort(compareBox);
      id = states.intern(state) + 1;
      indices.set(state, id);
      for (const box of state.boxes) box.faces.forEach(faces.intern);
    }
    bytes[i >> 3] = bytes[i >> 3]! | (1 << (i & 7));
    view.setUint16(512 + i * 2, id, true);
  });
  const count = states.rows.reduce((n, s) => n + s.boxes.length, 0);
  if (
    fractions.length > 63 ||
    faces.rows.length > 2048 ||
    states.rows.some((s) => !s.boxes.length || s.boxes.length > 64)
  )
    throw new Error(
      `${place} brick ${grid.at} exceeds voxel capacity (${fractions.length} fractions, ${faces.rows.length} faces, ${Math.max(...states.rows.map((s) => s.boxes.length))} boxes per state)`,
    );
  return { palette: encodePalette(fractions, faces, states.rows, count), bytes };
}

function encodePalette(
  fractions: number[],
  faces: ReturnType<typeof dictionary<Face>>,
  states: CellState[],
  count: number,
) {
  const palette = new Uint8Array(
    5 + 4 * fractions.length + 12 * faces.rows.length + 9 * states.length + 18 * count,
  );
  const data = new DataView(palette.buffer);
  let p = 0;
  const word = (n: number) => {
    data.setUint16(p, n, true);
    p += 2;
  };
  const wide = (n: number) => {
    data.setUint32(p, n, true);
    p += 4;
  };
  palette[p++] = fractions.length;
  for (const n of fractions) {
    data.setFloat32(p, n, true);
    p += 4;
  }
  word(faces.rows.length);
  faces.rows.forEach((row) => row.forEach(wide));
  word(states.length);
  for (const { collision, transmission, boxes } of states) {
    wide(collision);
    wide(transmission);
    palette[p++] = boxes.length;
    for (const { low, high, faces: rows } of boxes) {
      for (const n of [...low, ...high])
        palette[p++] = n === 0 ? 0 : n === 1 ? 64 : fractions.indexOf(n) + 1;
      for (const row of rows) word(faces.intern(row));
    }
  }
  return palette;
}

/** References are slice indices. Each slice belongs to this section and is stored only once. */
export function voxelSection(place: string) {
  const grids = new Map<string, Grid>();
  const materials = dictionary<Directory['materials'][number]>();
  const collisions = dictionary<Directory['collisions'][number]>();
  const transmissions = dictionary<number>();
  const slices: Uint8Array[] = [];
  const refs = new Map<string, number>();
  function slice(bytes: Uint8Array) {
    const hash = sha256ByteDigest(bytes);
    const known = refs.get(hash);
    if (known !== undefined) return known;
    const at = slices.push(bytes) - 1;
    refs.set(hash, at);
    return at;
  }
  function set(x: number, y: number, z: number, state: CellState) {
    const at: Point = [x >> 4, y >> 4, z >> 4];
    const key = at.join();
    let grid = grids.get(key);
    if (!grid) {
      grid = { at, cells: [] };
      grids.set(key, grid);
    }
    grid.cells[(x & 15) + 16 * (z & 15) + 256 * (y & 15)] = state;
  }
  function finish(
    metadata: Pick<Directory, 'anchors' | 'originY' | 'size' | 'placements' | 'supportLoss'>,
  ) {
    const bricks = Array.from(grids.values(), (grid) => {
      // Ground and its unloaded neighbours share the world tick lattice.
      const fractions = metadata.placements ? [0.5] : fractionsOf(grid, grids);
      const { palette, bytes } = encodeGrid(grid, fractions, place);
      return { at: grid.at, palette: slice(palette), grid: slice(bytes) };
    });
    const directory = new TextEncoder().encode(
      JSON.stringify({
        ...metadata,
        materials: materials.rows,
        uv: [
          [1, 0, 0, 1],
          [0, 1, -1, 0],
        ],
        collisions: collisions.rows,
        transmissions: transmissions.rows,
        bricks,
        lengths: slices.map((s) => s.length),
      } satisfies Directory),
    );
    const output = new Uint8Array(
      4 + directory.length + slices.reduce((sum, s) => sum + s.length, 0),
    );
    new DataView(output.buffer).setUint32(0, directory.length, true);
    let p = 4;
    for (const s of [directory, ...slices]) {
      output.set(s, p);
      p += s.length;
    }
    return output;
  }
  return {
    set,
    slice,
    finish,
    material: materials.intern,
    collision: collisions.intern,
    transmission: transmissions.intern,
  };
}
