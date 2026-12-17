import type { createDressingClearance } from './clearance';
import type { Xz } from './contract';

/**
 * The one fixture-spacing authority for settlement pole fixtures. `placeProp` enforces the
 * separation table on every final pose, so no dressing pass keeps a spacing rule of its own.
 */

type FixtureClass = NonNullable<Clearance['fixtures'][string]['pole']>;
/** Minimum metres between two pole fixtures, by class pair (symmetric). */
const MIN_SEPARATION_M: Readonly<Record<FixtureClass, Readonly<Record<FixtureClass, number>>>> = {
  emitter: { emitter: 4.5, signal: 3 },
  signal: { emitter: 3, signal: 2 },
};

/** The widest entry of the table, which bounds every spacing query. */
const MAX_SEPARATION_M = Math.max(
  ...Object.values(MIN_SEPARATION_M).flatMap((row) => Object.values(row)),
);

/** A spot a street lamp already lights; a new lamp there would only double it. */
const LAMP_COVERAGE_M = 8;

type Clearance = ReturnType<typeof createDressingClearance>['clearance'];

const fixturesNear = (clearance: Clearance, at: Xz, reach: number) =>
  clearance
    .blockers({ position: [at[0], 0, at[1]], facingDeg: 0, footprint: [reach * 2, reach * 2] })
    .flatMap(({ prop }) => {
      const cls = clearance.fixtures[prop.asset]?.pole;
      if (cls === undefined) return [];
      return [{ cls, dist: Math.hypot(prop.position[0] - at[0], prop.position[2] - at[1]) }];
    });

/** Whether a pole fixture of `asset` at `at` stands closer to another one than the table allows. */
export const crowdsFixture = (clearance: Clearance, asset: string, at: Xz): boolean => {
  const cls = clearance.fixtures[asset]?.pole;
  if (cls === undefined) return false;
  const row = MIN_SEPARATION_M[cls];
  return fixturesNear(clearance, at, MAX_SEPARATION_M).some((f) => f.dist < row[f.cls]);
};

/** Whether a street lamp already lights `at`. */
export const isLampCovered = (clearance: Clearance, at: Xz): boolean =>
  fixturesNear(clearance, at, LAMP_COVERAGE_M).some(
    (f) => f.cls === 'emitter' && f.dist < LAMP_COVERAGE_M,
  );
