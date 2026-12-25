/**
 * The material of a paved cell in a mixed surface: one pure selector over the world seed, the
 * surface, the signed cell and how far across its street or plaza it lies. Patches are cells
 * around one jittered point per `patchBlocks` square of the whole world, so there is no seam.
 * `acrossOf` says which route paves a cell and how far across that route the cell lies.
 */
import { worldBlockHash } from '../../../math/blockHash';
import type { WorldSurfaceLayer } from '../../../project/world/intent';
import {
  crossOffsets,
  type Cell2,
  type PathRank,
  type PublicCell,
  type PublicEdge,
} from '../frontage';
import { floorDiv } from '../regions';

/** A number from 0 up to 1 shared by all cells of one patch. */
const patchValue = (salt: number, patch: number, x: number, z: number): number => {
  const home = { x: floorDiv(x, patch), z: floorDiv(z, patch) };
  let near = Infinity;
  let value = 0;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const px = home.x + dx;
      const pz = home.z + dz;
      const hash = worldBlockHash(px, 0, pz, salt);
      const atX = (px + (hash & 0xff) / 256) * patch;
      const atZ = (pz + ((hash >>> 8) & 0xff) / 256) * patch;
      const distance = (atX - x - 0.5) ** 2 + (atZ - z - 0.5) ** 2;
      if (distance >= near) continue;
      near = distance;
      value = worldBlockHash(px, 1, pz, salt) / 0x100000000;
    }
  }
  return value;
};

export interface SurfaceMix {
  readonly id: string;
  readonly patchBlocks: number;
  readonly layers: readonly Pick<WorldSurfaceLayer, 'weight' | 'edge'>[];
}

/** Index of the layer of a cell; `across` runs from 0 in the middle to 1 at the border. */
export const mixLayer = (
  seed: number,
  mix: SurfaceMix,
  x: number,
  z: number,
  across: number,
): number => {
  const salt = [...mix.id].reduce((sum, c) => (Math.imul(sum, 31) + c.charCodeAt(0)) | 0, seed);
  const total = (share: 'weight' | 'edge') =>
    mix.layers.reduce((sum, layer) => sum + layer[share], 0) || 1;
  const middle = total('weight');
  const border = total('edge');
  let left = patchValue(salt, mix.patchBlocks, x, z);
  // What rounding leaves over goes to the last layer that has a share here.
  let last = 0;
  for (const [index, layer] of mix.layers.entries()) {
    const share = (layer.weight / middle) * (1 - across) + (layer.edge / border) * across;
    if (share === 0) continue;
    left -= share;
    if (left < 0) return index;
    last = index;
  }
  return last;
};

export const cellKey = (x: number, z: number): string => `${x},${z}`;

const RANK: Readonly<Record<PathRank, number>> = { central: 0, local: 1, access: 2 };

/** How far a coordinate lies outside the span between two others. */
const beyond = (value: number, a: number, b: number): number =>
  Math.max(0, Math.min(a, b) - value, value - Math.max(a, b));

type PavedCell = Pick<PublicCell, 'x' | 'z' | 'surface' | 'routeIds'>;
type PavedEdge = Pick<PublicEdge, 'pathId' | 'rank' | 'width'> & {
  readonly centerline: readonly Cell2[];
};

/**
 * Of every public cell: the route that paves it (a plaza, else central, local, access, then path
 * ID) and how far across that route alone it lies, from 0 in the middle to 1. In a street it is
 * the distance of the cell centre from the middle of the cross section by half the width, with
 * square (mitred) turns; in a plaza it runs from its deepest ring to its border.
 */
export const acrossOf = (
  cells: readonly PavedCell[],
  edges: readonly PavedEdge[],
): ReadonlyMap<string, { readonly route: string; readonly share: number }> => {
  const ranks = new Map(edges.map((edge) => [edge.pathId, RANK[edge.rank]]));
  const order = (id: string) => ranks.get(id) ?? -1; // a plaza has no edge
  const across = new Map(
    cells.map(({ x, z, routeIds }) => {
      const sorted = [...routeIds].sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));
      return [cellKey(x, z), { route: sorted[0]!, share: 1 }];
    }),
  );
  for (const { pathId, width, centerline } of edges) {
    const { lo, hi } = crossOffsets(width);
    // The middle of an even street lies half a cell towards + from its centre line.
    const shift = (lo + hi) / 2;
    centerline.forEach((a, i) => {
      const b = centerline[i + 1] ?? a;
      for (let z = Math.min(a.z, b.z) + lo; z <= Math.max(a.z, b.z) + hi; z += 1) {
        for (let x = Math.min(a.x, b.x) + lo; x <= Math.max(a.x, b.x) + hi; x += 1) {
          const cell = across.get(cellKey(x, z));
          if (cell?.route !== pathId) continue;
          const off = Math.max(beyond(x - shift, a.x, b.x), beyond(z - shift, a.z, b.z));
          cell.share = Math.min(cell.share, off / (width / 2));
        }
      }
    });
  }
  const plaza = cells.filter((cell) => cell.surface === 'plaza');
  const left = new Set(plaza.map((cell) => cellKey(cell.x, cell.z)));
  const rings: PavedCell[][] = [];
  while (left.size > 0) {
    const ring = plaza.filter(
      ({ x, z }) =>
        left.has(cellKey(x, z)) &&
        [cellKey(x - 1, z), cellKey(x + 1, z), cellKey(x, z - 1), cellKey(x, z + 1)].some(
          (key) => !left.has(key),
        ),
    );
    for (const { x, z } of ring) left.delete(cellKey(x, z));
    rings.push(ring);
  }
  rings.forEach((ring, depth) => {
    const share = 1 - depth / Math.max(1, rings.length - 1);
    for (const { x, z } of ring) across.get(cellKey(x, z))!.share = share;
  });
  return across;
};
