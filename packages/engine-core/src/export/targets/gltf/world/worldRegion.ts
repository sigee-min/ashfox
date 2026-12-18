import type { WorldXzBounds } from '../../../../compiler/world/spatialBins';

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

export const architectureRegion = (
  originX: number,
  originZ: number,
  span: number,
  stepM: number,
): WorldXzBounds => chunkRegion(originX, originZ, span, stepM + 1);
