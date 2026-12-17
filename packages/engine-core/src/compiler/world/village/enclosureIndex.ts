import type { WorldAmbienceEnclosure } from '../../../../../../packages/library/sdk/spec/ambience';
import {
  WorldReachTieredBins,
  type BinEntry,
  type WorldSpatialBins,
  type WorldXzBounds,
} from '../spatialBins';

export interface EnclosureIndex extends Pick<
  WorldSpatialBins<WorldAmbienceEnclosure>,
  'at' | 'query'
> {
  readonly size: number;
}

const ENCLOSURE_BIN_M = 16;

export const indexEnclosures = (enclosures: readonly WorldAmbienceEnclosure[]): EnclosureIndex => {
  // A cave may dwarf the world. Store its minimum corner once, regardless of its area.
  const bins = new WorldReachTieredBins<BinEntry<WorldAmbienceEnclosure>>(ENCLOSURE_BIN_M);
  enclosures.forEach((value, order) => {
    const { min, max } = value;
    const reach = Math.max(max[0] - min[0], max[2] - min[2]);
    bins.add(min[0], min[2], reach, { order, value });
  });
  const spans = bins.spansFrom(0);
  const candidates = ({ minX, maxX, minZ, maxZ }: WorldXzBounds) =>
    spans
      .flatMap((span) => bins.queryTier(span, { minX: minX - span, maxX, minZ: minZ - span, maxZ }))
      .sort((a, b) => a.order - b.order);
  return {
    size: enclosures.length,
    at: (x, z) => candidates({ minX: x, maxX: x, minZ: z, maxZ: z }),
    query: (bounds) => candidates(bounds).map(({ value }) => value),
  };
};
