import type { StructureGrid } from '../../../../compiler/structure/contract';
import { nativeVoxelAt } from '../../../../compiler/structure/spatial';
import { sha256ByteDigest } from '../../../../provenance/digest';
import { TRIANGLE_OWNERS, type GltfDocument, type TriangleOwners } from '../contract';

type Cell = readonly [number, number, number];
export type TrimTables = Partial<Record<'exterior' | 'interior', Uint8Array>>;

// A strip can sit on the outside of the wall or at one end of an opening.
// Prefer its authored base, then the nearest occupied adjoining cell.
function carrier(grid: StructureGrid, [x, y, z]: Cell): Cell {
  const [w, , d] = grid.size;
  let best: Cell | undefined;
  let distance = Infinity;
  for (let dy = -1; dy <= 1; dy++)
    for (let dz = -1; dz <= 1; dz++)
      for (let dx = -1; dx <= 1; dx++) {
        const r = dx * dx + dy * dy + dz * dz;
        if (r >= distance) continue;
        const p: Cell = [x + dx, y + dy, z + dz];
        if (nativeVoxelAt(grid, ...p) <= 0 || grid.leafCells?.[(p[1] * d + p[2]) * w + p[0]])
          continue;
        best = p;
        distance = r;
      }
  if (!best) throw new Error(grid.id + ' unsupported trim at ' + [x, y, z]);
  return best;
}

function word(out: number[], n: number) {
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error('invalid trim word');
  out.push(n & 255, n >>> 8);
}
function wide(out: number[], n: number) {
  word(out, n & 65535);
  word(out, Math.floor(n / 65536));
}

function carriers(grid: StructureGrid) {
  const sets = new Map<string, number>();
  const data: number[] = [];
  const [w, , d] = grid.size;
  function index(points: readonly Cell[]) {
    const cells = [
      ...new Map(
        points.map((point) => {
          const p = carrier(grid, point);
          return [p.join(), p] as const;
        }),
      ).values(),
    ].sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0] - b[0]);
    const key = cells.join();
    const id = sets.get(key);
    if (id) return id;
    if (!cells.length || cells.length > 255) throw new Error(grid.id + ' invalid trim support');
    data.push(cells.length);
    for (const [x, y, z] of cells) {
      wide(data, (x >> 4) + Math.ceil(w / 16) * ((z >> 4) + Math.ceil(d / 16) * (y >> 4)));
      word(data, (x & 15) + 16 * (z & 15) + 256 * (y & 15));
    }
    sets.set(key, sets.size + 1);
    return sets.size;
  }
  return { sets, data, index };
}

// Run lengths include unowned gaps (set zero), so the last run must end
// exactly at the delivered primitive's final index, even after meshopt.
export function packedTrim(
  doc: GltfDocument,
  role: keyof TrimTables,
  tables: TrimTables,
  grid: StructureGrid,
) {
  const { sets, data, index } = carriers(grid);
  const groups: number[] = [];
  let n = 0;
  for (const [mesh, m] of (doc.meshes ?? []).entries())
    for (const [primitive, p] of m.primitives.entries()) {
      const owners = p[TRIANGLE_OWNERS];
      if (!owners?.some((o) => o?.trim)) continue;
      const triangles = doc.accessors![p.indices!]!.count / 3;
      if (!Number.isInteger(triangles) || owners.length > triangles)
        throw new Error(grid.id + ' invalid trim range');
      const runs = encodeRuns(owners, triangles, index);
      word(groups, mesh);
      word(groups, primitive);
      wide(groups, runs.length / 4);
      for (const byte of runs) groups.push(byte);
      n++;
    }
  const head: number[] = [];
  wide(head, sets.size);
  wide(data, n);
  const bytes = Uint8Array.from([...head, ...data, ...groups]);
  const first = doc.meshes![0]!;
  first.extras = { ...first.extras, ashfoxTrim: sha256ByteDigest(bytes).slice(7) };
  tables[role] = bytes;
}

function encodeRuns(
  owners: TriangleOwners,
  triangles: number,
  index: (points: readonly Cell[]) => number,
) {
  const runs: number[] = [];
  let previous = 0,
    length = 0;
  function end() {
    if (!length) return;
    word(runs, length);
    word(runs, previous);
    length = 0;
  }
  // Meshopt leaves the owner stream sparse after the last labelled triangle.
  for (let t = 0; t < triangles; t++) {
    const owner = owners[t];
    const id = owner?.trim ? index(owner.trim) : 0;
    if (id !== previous || length === 65535) end();
    previous = id;
    length++;
  }
  end();
  return runs;
}
