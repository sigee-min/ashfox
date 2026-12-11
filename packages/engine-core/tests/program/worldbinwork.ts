import { mock } from 'node:test';
import { WorldSpatialBins, type WorldXzBounds } from '../../src/compiler/world/spatialBins';

type BinVisitor = (x: number, z: number) => boolean | void;
type BinVisit = (
  bounds: WorldXzBounds,
  visitBin: BinVisitor,
  maxBins?: number,
) => boolean | undefined;

/** Counts every bin touched by WorldSpatialBins inserts, queries and lookups (index work). */
export const measureBinWork = (run: () => void): number => {
  const proto = WorldSpatialBins.prototype as unknown as { visit: BinVisit };
  let bins = 0;
  const original = proto.visit;
  const visitSpy = mock.method(
    proto,
    'visit',
    function (
      this: WorldSpatialBins<unknown>,
      bounds: WorldXzBounds,
      visitBin: BinVisitor,
      maxBins?: number,
    ) {
      return original.call(
        this,
        bounds,
        (x, z) => {
          bins += 1;
          return visitBin(x, z);
        },
        maxBins,
      );
    },
  );
  try {
    run();
  } finally {
    visitSpy.mock.restore();
  }
  return bins;
};
