import type { RegionalVoxelDirectory } from './regionalIndex';

function checkVoxel(valid: unknown): asserts valid {
  if (!valid) throw new Error('invalid brick record');
}
const voxelVector = (v: readonly number[]) => v.length === 3 && v.every((n) => (n | 0) === n);
const voxelIndex = (n: number, count: number) => Number.isInteger(n) && n >= 0 && n < count;

function checkVoxelTables(d: RegionalVoxelDirectory, layers: number) {
  for (const { block, layer, tint } of d.materials) {
    checkVoxel(typeof block === 'string' && block.length);
    checkVoxel(
      layer === null ? tint && /^#[0-9a-f]{6}$/.test(tint) : !tint && voxelIndex(layer, layers),
    );
  }
  for (const row of d.uv) checkVoxel(row.length === 6 && row.every(Number.isFinite));
  for (const value of d.transmissions)
    checkVoxel(Number.isFinite(value) && value >= 0 && value <= 1);
  for (const { material, flags, boxes } of d.collisions) {
    if (boxes !== undefined)
      checkVoxel(
        Array.isArray(boxes) &&
          boxes.length &&
          flags & 16 &&
          !(flags & 32) &&
          boxes.every(
            (b) =>
              b.length === 6 &&
              b.every(Number.isFinite) &&
              b[0] < b[3] &&
              b[1] < b[4] &&
              b[2] < b[5],
          ),
      );
    checkVoxel(voxelIndex(flags, 128));
    checkVoxel(typeof material === 'string' && material.length);
  }
}

interface VoxelDocument {
  accessors?: { count: number }[];
  meshes?: {
    extras?: { ashfoxTrim?: string };
    primitives: { indices?: number; mode?: number }[];
  }[];
}
interface VoxelTrim {
  cells: [number, number, number][];
}
function voxelTrimTable(data: DataView, d: RegionalVoxelDirectory) {
  const [w, h, depth] = d.size!;
  const sx = Math.ceil(w / 16),
    sz = Math.ceil(depth / 16);
  const sets = data.getUint32(0, true);
  checkVoxel(sets <= 65535);
  let at = 4;
  const rows: VoxelTrim[] = [];
  for (let i = 0; i < sets; i++) {
    const count = data.getUint8(at++);
    checkVoxel(count > 0);
    const cells: VoxelTrim['cells'] = [];
    const seen = new Set<number>();
    for (let j = 0; j < count; j++) {
      const b = data.getUint32(at, true),
        local = data.getUint16(at + 4, true);
      at += 6;
      const key = b * 4096 + local;
      checkVoxel(local < 4096 && !seen.has(key));
      seen.add(key);
      const x = (b % sx) * 16 + (local & 15);
      const y = Math.floor(b / (sx * sz)) * 16 + (local >> 8);
      const z = (Math.floor(b / sx) % sz) * 16 + ((local >> 4) & 15);
      checkVoxel(x < w && y < h && z < depth);
      cells.push([x, y, z]);
    }
    rows.push({ cells });
  }
  return { data, rows, at };
}
type VoxelTrimTable = ReturnType<typeof voxelTrimTable>;
type VoxelTrimTables = { exterior: VoxelTrimTable; interior?: VoxelTrimTable };
function voxelTrimDigest(doc: VoxelDocument) {
  const digest = doc.meshes?.[0]?.extras?.ashfoxTrim;
  checkVoxel(typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest));
  return digest;
}
// Runs cover the entire optimized primitive, including unowned gaps. Advance
// through the original slice without constructing a list of individual spans.
function voxelTrimRuns(
  { data, at, rows }: VoxelTrimTable,
  doc: VoxelDocument,
  visit?: (key: number, start: number, count: number, id: number) => void,
) {
  const groups = data.getUint32(at, true);
  at += 4;
  const used = new Set<number>();
  let previous = -1,
    total = 0;
  for (let i = 0; i < groups; i++) {
    const m = data.getUint16(at, true),
      p = data.getUint16(at + 2, true),
      n = data.getUint32(at + 4, true);
    at += 8;
    const key = m * 65536 + p;
    checkVoxel(key > previous);
    previous = key;
    const part = doc.meshes?.[m]?.primitives[p];
    checkVoxel(part?.indices !== undefined && (part.mode ?? 4) === 4);
    const start = total;
    let first = 0;
    for (let j = 0; j < n; j++) {
      const count = 3 * data.getUint16(at, true),
        id = data.getUint16(at + 2, true);
      at += 4;
      checkVoxel(count > 0 && id <= rows.length);
      if (id) {
        visit?.(key, first, count, id - 1);
        used.add(id);
        total += count;
      }
      first += count;
    }
    checkVoxel(total > start && first === doc.accessors?.[part.indices]?.count);
  }
  checkVoxel(at === data.byteLength && used.size === rows.length);
  return total;
}

interface VoxelTileBounds {
  x: number;
  z: number;
  side: number;
}
function regionalVoxelSection(bytes: Uint8Array, layers: number, terrain: boolean) {
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0, true);
  const directory: RegionalVoxelDirectory = JSON.parse(
    new TextDecoder('utf8', { fatal: true }).decode(bytes.subarray(4, length + 4)),
  );
  checkVoxelTables(directory, layers);
  if (!terrain) {
    checkVoxel(directory.size && voxelVector(directory.size) && directory.size.every((n) => n > 0));
    checkVoxel(directory.trim?.loss === 'detach');
  } else checkVoxel(directory.trim === undefined);
  let pos = 4 + length;
  const data = directory.lengths.map((n) => {
    checkVoxel(Number.isSafeInteger(n) && n > 0 && pos + n <= bytes.length);
    pos += n;
    return new DataView(bytes.buffer, bytes.byteOffset + pos - n, n);
  });
  checkVoxel(pos === bytes.length);
  const used = new Set<number>();
  const slice = (id: number) => {
    checkVoxel(voxelIndex(id, data.length));
    used.add(id);
    return data[id]!;
  };
  const links = directory.trim;
  const trim: VoxelTrimTables | undefined = links && {
    exterior: voxelTrimTable(slice(links.exterior), directory),
    interior:
      links.interior === undefined ? undefined : voxelTrimTable(slice(links.interior), directory),
  };
  const locations = new Set<string>();
  if (terrain)
    for (const m of directory.materials)
      checkVoxel(m.albedo?.length === 3 && m.albedo.every(Number.isFinite));
  const seen = new Set<number>();
  for (const { at, palette, grid, light } of directory.bricks) {
    if (!seen.has(light)) {
      const values = slice(light);
      if (terrain) {
        checkVoxel(values.byteLength === 2 || values.byteLength === 16384);
        for (let i = 0; i < values.byteLength; i += 2)
          checkVoxel(values.getUint16(i, true) <= 8191);
      } else checkVoxel(values.byteLength === 1 || values.byteLength === 4096);
      seen.add(light);
    }
    checkVoxel(voxelVector(at) && !locations.has(at.join()));
    locations.add(at.join());
    slice(palette);
    slice(grid);
  }
  return {
    directory,
    trim,
    slice,
    finish: () => checkVoxel(used.size === data.length),
  };
}

export { regionalVoxelSection, checkVoxel, voxelVector, voxelTrimRuns, voxelTrimDigest };
export type { VoxelTileBounds, VoxelTrim, VoxelTrimTables, VoxelDocument };
