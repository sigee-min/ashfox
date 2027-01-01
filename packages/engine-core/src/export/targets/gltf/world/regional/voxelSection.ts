import type { RegionalVoxelDirectory as Directory } from '../../../../../../../library/sdk/spec/regionalIndex';
import { sha256ByteDigest } from '../../../../../provenance/digest';

/** UV word of a side that overhangs: under an opaque cube it shows the bottom face instead. */
export const VOXEL_CAPPED = 2;

type Point = readonly [number, number, number];
type Face = readonly [number, number, number];
export interface CellBox {
  low: Point;
  high: Point;
  faces: readonly Face[];
  closed?: readonly Face[];
}
export interface CellState {
  collision: number;
  transmission: number;
  boxes: CellBox[];
}

/** The same installed cell encoding in terrain and structure bricks. */
export function installedState(collision: number, state: number, turn: number): CellState {
  return { boxes: [], collision, transmission: (state << 2) | (-turn & 3) };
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

/** The only owner of face slots. A crown face takes two adjacent ones, open then closed. */
function facePalette() {
  const rows: Face[] = [];
  const keys = new Map<string, number>();
  function slot(open: Face, closed?: Face) {
    const pair = closed ? [open, closed] : [open];
    const key = JSON.stringify(pair);
    let at = keys.get(key);
    if (at === undefined) {
      keys.set(key, (at = rows.length));
      rows.push(...pair);
    }
    return at;
  }
  return { rows, slot };
}

export interface Grid {
  at: Point;
  cells: CellState[];
}

function fractionsOf(grids: Iterable<Grid>) {
  const values = new Set<number>();
  const seen = new WeakSet<CellState>();
  function add(state: CellState) {
    if (seen.has(state)) return;
    seen.add(state);
    for (const { low, high } of state.boxes) for (const n of [...low, ...high]) values.add(n);
  }
  for (const grid of grids) grid.cells.forEach(add);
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

function encodeGrid(grid: Grid, fractions: number[], place: string, lead: CellState[]) {
  const faces = facePalette();
  const slots = new Map<CellBox, number[]>();
  const states = dictionary<CellState>();
  const indices = new Map<CellState, number>();
  const bytes = new Uint8Array(512 + 4096 * 2);
  const view = new DataView(bytes.buffer);
  const stateId = (state: CellState) => {
    let id = indices.get(state);
    if (id === undefined) {
      state.boxes.sort(compareBox);
      id = states.intern(state) + 1;
      indices.set(state, id);
      for (const box of state.boxes)
        slots.set(
          box,
          box.faces.map((face, side) => faces.slot(face, box.closed?.[side])),
        );
    }
    return id;
  };
  lead.forEach(stateId);
  grid.cells.forEach((state, i) => {
    bytes[i >> 3] = bytes[i >> 3]! | (1 << (i & 7));
    view.setUint16(512 + i * 2, stateId(state), true);
  });
  const count = states.rows.reduce((n, s) => n + s.boxes.length, 0);
  if (
    fractions.length > 63 ||
    faces.rows.length > 2048 ||
    states.rows.some((s) => s.boxes.length > 64)
  )
    throw new Error(
      `${place} brick ${grid.at} exceeds voxel capacity (${fractions.length} fractions, ${faces.rows.length} faces, ${Math.max(...states.rows.map((s) => s.boxes.length))} boxes per state)`,
    );
  const solid =
    bytes.subarray(0, 512).every((b) => b === 255) &&
    states.rows.every(
      ({ boxes }) =>
        boxes.length === 1 &&
        boxes[0]!.faces.every(([, , rule]) => rule === 0) &&
        boxes[0]!.low.every((v) => v === 0) &&
        boxes[0]!.high.every((v) => v === 1),
    );
  const palette = encodePalette(fractions, faces.rows, slots, states.rows, count);
  return { palette, bytes, solid };
}

function encodePalette(
  fractions: number[],
  faces: readonly Face[],
  slots: ReadonlyMap<CellBox, readonly number[]>,
  states: CellState[],
  count: number,
) {
  const palette = new Uint8Array(
    5 + 4 * fractions.length + 12 * faces.length + 9 * states.length + 18 * count,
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
  word(faces.length);
  faces.forEach((row) => row.forEach(wide));
  word(states.length);
  for (const { collision, transmission, boxes } of states) {
    wide(collision);
    wide(transmission);
    palette[p++] = boxes.length;
    for (const box of boxes) {
      const { low, high } = box;
      for (const n of [...low, ...high])
        palette[p++] = n === 0 ? 0 : n === 1 ? 64 : fractions.indexOf(n) + 1;
      slots.get(box)!.forEach(word);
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
  function cellsAt(x: number, y: number, z: number) {
    if ((x | 0) !== x || (y | 0) !== y || (z | 0) !== z)
      throw new RangeError(`${place} cell exceeds signed coordinates`);
    const at: Point = [x >> 4, y >> 4, z >> 4];
    const key = at.join();
    let grid = grids.get(key);
    if (!grid) {
      grid = { at, cells: [] };
      grids.set(key, grid);
    }
    return grid.cells;
  }
  const index = (x: number, y: number, z: number) => (x & 15) + 16 * (z & 15) + 256 * (y & 15);
  function column(
    x: number,
    z: number,
    y: number,
    end: number,
    stack: CellState[],
    stateAt: (y: number) => CellState,
  ) {
    if (!Number.isSafeInteger(end) || end > 2147483648 || end <= y)
      throw new RangeError(`${place} invalid column bounds`);
    const start = y;
    while (y < end) {
      const cells = cellsAt(x, y, z);
      const stop = Math.min(end, y + 16 - (y & 15));
      for (let i = index(x, y, z); y < stop; y++, i += 256) {
        if (cells[i]) throw new Error(`${place} occupied voxel at ${x},${y},${z}`);
        cells[i] = stack[y - start] ??= stateAt(y);
      }
    }
  }
  function finish(
    lightPage: (at: Point) => Uint8Array,
    {
      lead = [],
      ...metadata
    }: Pick<Directory, 'blocks' | 'originY' | 'size' | 'placements' | 'supportLoss'> & {
      /** States the first palette opens with, whether or not a cell holds them. */
      lead?: CellState[];
    },
    pages: () => Iterable<Grid> = () => grids.values(),
  ) {
    // All ground leaves share the world tick lattice, even across unloaded borders.
    const fractions = metadata.placements ? [0.5] : fractionsOf(pages());
    // Transforms and trim already occupy the prefix. Keep dictionaries next
    // so a remote leaf needs only one contiguous palette read.
    const shared = new Set(slices.keys());
    const bricks = Array.from(pages(), (grid) => {
      // The first brick takes them all.
      const { palette, bytes, solid } = encodeGrid(grid, fractions, place, lead.splice(0));
      const id = slice(palette);
      shared.add(id);
      return {
        at: grid.at,
        solid,
        palette: id,
        grid: slice(bytes),
        light: slice(lightPage(grid.at)),
      };
    });
    const order = [...shared, ...Array.from(slices.keys()).filter((i) => !shared.has(i))];
    const remap = new Uint32Array(order.length);
    order.forEach((id, i) => {
      remap[id] = i;
    });
    for (const row of bricks) {
      row.palette = remap[row.palette]!;
      row.grid = remap[row.grid]!;
      row.light = remap[row.light]!;
    }
    const directory: Directory = {
      ...metadata,
      materials: materials.rows,
      uv: [
        [1, 0, 0, 1, 0, 0],
        [0, 1, -1, 0, 0, 0],
      ],
      collisions: collisions.rows,
      transmissions: transmissions.rows,
      bricks,
      packs: [],
    };
    return { directory, slices: order.map((id) => slices[id]!) };
  }
  return {
    column,
    slice,
    finish,
    material: materials.intern,
    collision: collisions.intern,
    transmission: transmissions.intern,
  };
}
