/**
 * The material of a paved cell in a mixed surface: one pure selector over the world seed, the
 * surface, the signed cell and whether it lies at a border. Patches are cells around one jittered
 * point per `patchBlocks` square of the whole world, so there is no seam. `routeOf` says which
 * route paves a cell.
 */
import { worldBlockHash } from '../../../math/blockHash';
import type { WorldSurfaceLayer } from '../../../project/world/intent';
import type { PathRank, PublicCell, PublicEdge } from '../frontage';
import { floorDiv } from '../regions';

/** A number from 0 up to 1 shared by all cells of one patch. */
export const patchValue = (salt: number, patch: number, x: number, z: number): number => {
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
  // Coarse exterior tiles collapse a patch to its heaviest layer. No
  // sample can choose another layer in the absence of an edge blend.
  if (across === 0) {
    let only = -1;
    for (let i = 0; i < mix.layers.length; i++) {
      if (!mix.layers[i]!.weight) continue;
      if (only !== -1) {
        only = -1;
        break;
      }
      only = i;
    }
    if (only !== -1) return only;
  }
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

type PavedCell = Pick<PublicCell, 'x' | 'z' | 'routeIds'>;

/** Of every public cell: the route that paves it, a plaza, else central, local, access, by ID. */
export const routeOf = (
  cells: readonly PavedCell[],
  edges: readonly Pick<PublicEdge, 'pathId' | 'rank'>[],
): ReadonlyMap<string, string> => {
  const ranks = new Map(edges.map((edge) => [edge.pathId, RANK[edge.rank]]));
  const order = (id: string) => ranks.get(id) ?? -1; // a plaza has no edge
  return new Map(
    cells.map(({ x, z, routeIds }) => {
      const sorted = [...routeIds].sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));
      return [cellKey(x, z), sorted[0]!];
    }),
  );
};
