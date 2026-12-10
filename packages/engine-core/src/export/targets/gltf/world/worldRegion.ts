import type { WorldXzBounds } from '../../../../compiler/world/spatialBins';

export const squareBounds = (x: number, z: number, half: number): WorldXzBounds => ({
  minX: x - half,
  maxX: x + half,
  minZ: z - half,
  maxZ: z + half,
});

export const chunkRegion = (
  originX: number,
  originZ: number,
  span: number,
  pad: number,
): WorldXzBounds => ({
  minX: originX - pad,
  maxX: originX + span + pad,
  minZ: originZ - pad,
  maxZ: originZ + span + pad,
});

/** Inclusive region test keeps geometry on the edge of a chunk's halo. */
export const intersectsWorldRegion = (a: WorldXzBounds, b: WorldXzBounds): boolean =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;

export const architectureRegion = (
  originX: number,
  originZ: number,
  span: number,
  stepM: number,
): WorldXzBounds => chunkRegion(originX, originZ, span, stepM + 1);

export const fortVoxelFootprint = (
  [x, z]: readonly [number, number],
  half: number,
  isGate: boolean,
): readonly [x: number, z: number, half: number] => [
  Math.round(x),
  Math.round(z),
  Math.max(isGate ? 3 : 2, Math.round(half)),
];
