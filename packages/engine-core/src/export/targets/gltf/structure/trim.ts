import type { RegionalTrim } from '../../../../../../library/sdk/spec/regionalIndex';
import type { StructureGrid } from '../../../../compiler/structure/contract';
import { nativeVoxelAt } from '../../../../compiler/structure/spatial';
import { sha256Digest } from '../../../../provenance/digest';
import { TRIANGLE_OWNERS, type GltfDocument } from '../contract';

type Cell = RegionalTrim['cells'][number];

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

export function packedTrim(
  doc: GltfDocument,
  role: RegionalTrim['role'],
  rows: RegionalTrim[],
  grid: StructureGrid,
) {
  for (const [mesh, m] of (doc.meshes ?? []).entries())
    for (const [primitive, p] of m.primitives.entries()) {
      const first = rows.length;
      const limit = doc.accessors?.[p.indices!]!.count ?? 0;
      let previous = '';
      p[TRIANGLE_OWNERS]?.forEach((owner, t) => {
        if (!owner?.trim) return;
        const start = t * 3;
        if (!owner.trim.length || start + 3 > limit)
          throw new Error(grid.id + ' invalid trim range');
        const cells = [
          ...new Map(
            owner.trim.map((point) => {
              const cell = carrier(grid, point);
              return [cell.join(), cell];
            }),
          ).values(),
        ];
        const key = cells.join();
        const last = rows.at(-1);
        if (last && previous === key && last.start + last.count === start) last.count += 3;
        else
          rows.push({
            role,
            mesh,
            primitive,
            start,
            count: 3,
            cells,
            loss: 'detach',
          });
        previous = key;
      });
      if (rows.length !== first)
        p.extras = {
          ashfoxTrim: sha256Digest(
            JSON.stringify(rows.slice(first).map((r) => [r.start, r.count, r.cells])),
          ).slice(7),
        };
    }
}
