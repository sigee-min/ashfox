/** Sub-voxel kinds that roof a cell (thin verticals, floor coverings, and lights do not). */
const SHELTER_SUB_VOXELS: ReadonlySet<string> = new Set(['slab', 'stair', 'trapdoor', 'wall']);

interface ShelterEntry {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly kind: string;
}

interface ShelterVolume {
  readonly stride: number;
  readonly height: number;
  readonly subVoxels: readonly ShelterEntry[];
  /** Final sub-voxel kind per padded halo cell `(pz * stride + px) * height + ly`. */
  readonly haloSubKinds: ReadonlyMap<number, string>;
}

/**
 * Records the final sub-voxel kind of a halo cell, whose geometry the neighbor chunk owns.
 * A later entry replaces an earlier one at the same cell, matching core `subMap` occupancy,
 * so sky exposure at chunk borders matches the neighbor's core.
 */
export const noteHaloSubVoxel = <K extends string>(
  vol: { readonly stride: number; readonly height: number; readonly haloSubKinds: Map<number, K> },
  entry: ShelterEntry & { readonly kind: K },
): void => {
  const [px, pz] = [entry.x + 1, entry.z + 1];
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride) return;
  if (entry.y < 0 || entry.y >= vol.height) return;
  vol.haloSubKinds.set((pz * vol.stride + px) * vol.height + entry.y, entry.kind);
};

/** Highest sheltering sub-voxel `ly` per padded column from final occupancy, `-1` if none. */
export const bakeShelterRoofs = (vol: ShelterVolume): Int32Array => {
  const roofs = new Int32Array(vol.stride * vol.stride).fill(-1);
  const raise = (col: number, ly: number): void => {
    if (ly > roofs[col]!) roofs[col] = ly;
  };
  for (const sv of vol.subVoxels) {
    if (SHELTER_SUB_VOXELS.has(sv.kind)) raise((sv.z + 1) * vol.stride + sv.x + 1, sv.y);
  }
  for (const [idx, kind] of vol.haloSubKinds) {
    if (SHELTER_SUB_VOXELS.has(kind)) raise(Math.floor(idx / vol.height), idx % vol.height);
  }
  return roofs;
};
