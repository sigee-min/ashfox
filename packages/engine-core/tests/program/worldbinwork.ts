import { mock } from 'node:test';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';

type BinVisit = (bounds: WorldXzBounds, visitBin: (x: number, z: number) => void) => void;

/** Counts every bin touched by WorldSpatialBins inserts, queries and lookups (index work). */
export const measureBinWork = (run: () => void): number => {
  const proto = WorldSpatialBins.prototype as unknown as { visit: BinVisit };
  let bins = 0;
  const original = proto.visit;
  const visitSpy = mock.method(
    proto,
    'visit',
    function (
      this: { span: number },
      bounds: WorldXzBounds,
      visitBin: (x: number, z: number) => void,
    ) {
      const xs = Math.floor(bounds.maxX / this.span) - Math.floor(bounds.minX / this.span) + 1;
      const zs = Math.floor(bounds.maxZ / this.span) - Math.floor(bounds.minZ / this.span) + 1;
      bins += xs * zs;
      original.call(this, bounds, visitBin);
    },
  );
  try {
    run();
  } finally {
    visitSpy.mock.restore();
  }
  return bins;
};
