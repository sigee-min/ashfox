import { mock } from 'node:test';
import {
  WorldBoundsIndex,
  type BoundedEntry,
  WorldSpatialBins,
  type WorldXzBounds,
} from '../../src/compiler/world/spatialBins';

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

// Record insertion order independently of binning. Run the same production
// narrow phase against every feature, including those outside the query.
export const exhaustiveBounds = <T>(run: () => T): T => {
  const values = new WeakMap<WorldBoundsIndex<unknown>, BoundedEntry<unknown>[]>();
  const proto = WorldBoundsIndex.prototype;
  const insert = mock.method(
    proto,
    'add',
    function (this: WorldBoundsIndex<unknown>, bounds: WorldXzBounds, value: unknown) {
      const entries = values.get(this) ?? [];
      entries.push({ bounds, value, order: entries.length });
      values.set(this, entries);
    },
  );
  const query = mock.method(proto, 'query', function (this: WorldBoundsIndex<unknown>) {
    return values.get(this) ?? [];
  });
  const some = mock.method(
    proto,
    'some',
    function (
      this: WorldBoundsIndex<unknown>,
      _bounds: WorldXzBounds,
      accept: (value: unknown) => boolean,
    ) {
      return values.get(this)?.some((entry) => accept(entry.value)) ?? false;
    },
  );
  try {
    return run();
  } finally {
    some.mock.restore();
    query.mock.restore();
    insert.mock.restore();
  }
};

// Count reads of stored bounds at the broad phase, before overlap rejection.
export const measureCandidateVisits = <T>(build: () => T, probe: (index: T) => void): number => {
  let visits = 0;
  const proto = WorldSpatialBins.prototype;
  const add = proto.add;
  const spy = mock.method(
    proto,
    'add',
    function (
      this: WorldSpatialBins<unknown>,
      bounds: WorldXzBounds,
      entry: BoundedEntry<unknown>,
    ) {
      const original = entry.bounds;
      add.call(this, bounds, {
        ...entry,
        get bounds() {
          visits++;
          return original;
        },
      });
    },
  );
  let index: T;
  try {
    index = build();
  } finally {
    spy.mock.restore();
  }
  visits = 0;
  probe(index);
  return visits;
};
