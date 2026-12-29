import type { IntVec3 } from '../../project/structure/contract';
import { StructureInputError } from '../../project/structure/contract';

/** Plain data also crosses the tile worker boundary through structured cloning. */
export interface BrickField {
  readonly size: IntVec3;
  readonly fill: number;
  readonly pages: Map<number, Int32Array>;
  readonly stride: number;
  readonly layer: number;
}

export const brickField = (size: IntVec3, fill = 0): BrickField => {
  const stride = Math.ceil(size[0] / 16);
  return { size, fill, pages: new Map(), stride, layer: stride * Math.ceil(size[2] / 16) };
};

export class StructureBudget {
  private expanded = 0;
  private work = 0;
  private bytes = 0;
  constructor(
    private readonly owner: string,
    private readonly signal?: AbortSignal,
  ) {}
  check(name: string, value: number, max: number) {
    if (this.signal?.aborted || !Number.isSafeInteger(value) || value < 0 || value > max)
      throw new StructureInputError({
        code: 'structure.budget',
        file: this.owner,
        pointer: 'build',
        expected: name + ' <= ' + max,
        actual: this.owner + ' ' + (this.signal?.aborted ? 'cancelled' : name) + ' ' + value,
      });
  }
  expand(n: number) {
    this.check('expanded operations', (this.expanded += n), 1 << 20);
  }
  visit(n: number) {
    this.check('cell work', (this.work += n), 1 << 28);
  }
  /** Six oriented planes for each of the three mesh levels. Empty space contributes no visits. */
  admitMesh(field: BrickField) {
    for (const page of field.pages.values()) {
      let solids = 0;
      if (page.length === 1) solids = page[0]! > 0 ? 4096 : 0;
      else for (const value of page) if (value > 0) solids++;
      this.visit(solids * 18);
    }
    const [a, b, c] = [...field.size].sort((x, y) => y - x) as [number, number, number];
    // A slice holds its two masks, four RGB corners and a bitset plus row bounds.
    this.reserve(a * b * 104 + 4 * a * (2 + Math.ceil(b / 32)) + c * 4);
  }
  release(n: number) {
    this.bytes -= n;
  }
  reserve(n: number) {
    this.check('resident bytes', (this.bytes += n), 1 << 29);
  }
}

const pageKey = (f: BrickField, x: number, y: number, z: number) =>
  (y >> 4) * f.layer + (z >> 4) * f.stride + (x >> 4);
const offset = (x: number, y: number, z: number) => ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);

export function readCell(f: BrickField, i: number): number {
  const w = f.size[0],
    d = f.size[2],
    x = i % w,
    z = Math.floor(i / w) % d,
    y = Math.floor(i / (w * d));
  const page = f.pages.get(pageKey(f, x, y, z));
  return page ? page[page.length === 1 ? 0 : offset(x, y, z)]! : f.fill;
}

/** Each write is clipped at the owning brick. A uniform page needs only its value. */
function writeRun(
  f: BrickField,
  x: number,
  y: number,
  z: number,
  n: number,
  value: number,
  budget?: StructureBudget,
) {
  const key = pageKey(f, x, y, z);
  let page = f.pages.get(key);
  if (!page || page.length === 1) {
    const old = page?.[0] ?? f.fill;
    if (old === value) return;
    budget?.reserve(4096 * 4);
    const dense = new Int32Array(4096).fill(old);
    f.pages.set(key, dense);
    if (page) budget?.release(page.byteLength);
    page = dense;
  }
  const at = offset(x, y, z);
  page.fill(value, at, at + n);
}

export function writeCell(f: BrickField, i: number, value: number, budget?: StructureBudget) {
  const [w, , d] = f.size;
  writeRun(f, i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d, 1, value, budget);
}

/** Canonical Y/Z/X order independent of insertion order or worker count. */
export function brickOrigin(f: BrickField, key: number): IntVec3 {
  return [
    (key % f.stride) * 16,
    Math.floor(key / f.layer) * 16,
    Math.floor((key % f.layer) / f.stride) * 16,
  ];
}
export function* cellIndices(
  f: BrickField,
  minimum = 0,
  include?: (origin: IntVec3) => boolean,
): Generator<number> {
  const [, h, d] = f.size;
  const keys = [...f.pages.keys()]
    .filter((k) => !include || include(brickOrigin(f, k)))
    .sort((a, b) => a - b);
  for (let start = 0; start < keys.length;) {
    const layer = Math.floor(keys[start]! / f.layer);
    let end = start + 1;
    while (end < keys.length && keys[end]! < (layer + 1) * f.layer) end++;
    for (let y = layer * 16; y < Math.min(h, layer * 16 + 16); y++) {
      for (let row = start; row < end;) {
        const bz = Math.floor((keys[row]! % f.layer) / f.stride);
        let next = row + 1;
        while (next < end && keys[next]! < layer * f.layer + (bz + 1) * f.stride) next++;
        yield* rowIndices(f, keys, row, next, y, bz * 16, Math.min(d, bz * 16 + 16), minimum);
        row = next;
      }
    }
    start = end;
  }
}

function* rowIndices(
  f: BrickField,
  keys: number[],
  row: number,
  next: number,
  y: number,
  lo: number,
  hi: number,
  minimum: number,
) {
  const [w, , d] = f.size;
  for (let z = lo; z < hi; z++) {
    const base = (y * d + z) * w;
    for (let k = row; k < next; k++) {
      const key = keys[k]!,
        page = f.pages.get(key)!;
      const start = (key % f.stride) * 16;
      const off = offset(0, y, z);
      for (let x = 0; x < Math.min(16, w - start); x++)
        if (page[page.length === 1 ? 0 : off + x]! >= minimum) yield base + start + x;
    }
  }
}

/** Drain a box in source order before the next op can read or overwrite its bricks. */
export function fillBox(
  field: BrickField,
  lo: IntVec3,
  hi: IntVec3,
  value: number,
  budget?: StructureBudget,
) {
  const end = (i: number, axis: number) => Math.min((i | 15) + 1, hi[axis]! + 1);
  for (let y = lo[1]; y <= hi[1]; y = end(y, 1))
    for (let z = lo[2]; z <= hi[2]; z = end(z, 2))
      for (let x = lo[0]; x <= hi[0]; x = end(x, 0))
        fillBin(field, [x, y, z], [end(x, 0), end(y, 1), end(z, 2)], value, budget);
}

function fillBin(
  f: BrickField,
  [x, y, z]: IntVec3,
  [right, top, back]: IntVec3,
  value: number,
  budget?: StructureBudget,
) {
  const key = pageKey(f, x, y, z);
  const page = f.pages.get(key);
  if (!page && f.fill === value) return;
  if (right - x === 16 && top - y === 16 && back - z === 16) {
    if (value === f.fill) f.pages.delete(key);
    else if (page?.length === 1) {
      page[0] = value;
      return;
    } else {
      budget?.reserve(Int32Array.BYTES_PER_ELEMENT);
      f.pages.set(key, Int32Array.of(value));
    }
    if (page) budget?.release(page.byteLength);
    return;
  }
  for (let j = y; j < top; j++)
    for (let k = z; k < back; k++) writeRun(f, x, j, k, right - x, value, budget);
}

/** Occupied horizontal intervals of each 16-slice slab, shared by both meshers. */
export function planeRows(field: BrickField, axes: readonly number[]) {
  const slabs = new Map<number, Map<number, number[]>>();
  for (const key of field.pages.keys()) {
    const at = [
      key % field.stride,
      Math.floor(key / field.layer),
      Math.floor((key % field.layer) / field.stride),
    ];
    const s = at[axes[0]!]!,
      v = at[axes[2]!]!,
      u = at[axes[1]!]!;
    let rows = slabs.get(s);
    if (!rows) slabs.set(s, (rows = new Map()));
    let list = rows.get(v);
    if (!list) rows.set(v, (list = []));
    list.push(u * 16);
  }
  for (const rows of slabs.values()) for (const list of rows.values()) list.sort((a, b) => a - b);
  return (s: number, v: number) => slabs.get(s >> 4)?.get(v >> 4) ?? EMPTY;
}
const EMPTY: readonly number[] = [];

/** Vertical runs in ascending order. A zero minimum includes explicitly written air. */
export function solidColumns(f: BrickField, minimum = 1) {
  const area = f.size[0] * f.size[2];
  const columns = new Map<number, { low: number; high: number }[]>();
  for (const i of cellIndices(f, minimum)) {
    const col = i % area,
      y = Math.floor(i / area);
    let spans = columns.get(col);
    if (!spans) columns.set(col, (spans = []));
    const last = spans[spans.length - 1];
    if (last?.high === y) last.high++;
    else spans.push({ low: y, high: y + 1 });
  }
  return columns;
}
