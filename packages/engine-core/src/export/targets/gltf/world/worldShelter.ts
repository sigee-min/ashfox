/** Sub-voxel kinds that roof a cell (thin verticals, floor coverings, and lights do not). */
const SHELTER_SUB_VOXELS: ReadonlySet<string> = new Set(['slab', 'stair', 'trapdoor', 'wall']);

interface ShelterColumns {
  readonly stride: number;
  readonly height: number;
  /** Highest sheltering sub-voxel `ly` per padded `(pz * stride + px)` column, `-1` if none. */
  readonly shelterRoofs: Int32Array;
}

/**
 * Records a sheltering sub-voxel's column roof, including halo cells whose geometry the
 * neighbor chunk owns, so sky exposure at chunk borders matches the neighbor's core.
 */
export const noteSubVoxelShelter = (
  vol: ShelterColumns,
  entry: { readonly x: number; readonly y: number; readonly z: number; readonly kind: string },
): void => {
  if (!SHELTER_SUB_VOXELS.has(entry.kind) || entry.y < 0 || entry.y >= vol.height) return;
  const [px, pz] = [entry.x + 1, entry.z + 1];
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride) return;
  const col = pz * vol.stride + px;
  if (entry.y > vol.shelterRoofs[col]!) vol.shelterRoofs[col] = entry.y;
};
