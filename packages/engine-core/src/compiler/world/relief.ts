import type { WorldRegionSpec } from '../../project/world/contract';

const HIGH_RELIEF_ELEVATION = 76;

export const hasHighReliefRegion = (regions: readonly WorldRegionSpec[]): boolean =>
  regions.some((region) => region.elevation >= HIGH_RELIEF_ELEVATION);
