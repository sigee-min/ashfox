import type { FIXTURE_PRIORITY } from '../content/lightFixtures';

/**
 * What a night light is, so a runtime with a limited light pool can rank it: street lamps,
 * hearths and beacons light the open world; neon signs and small accents add colour; interior
 * and cave lights matter mostly from inside.
 */
export type WorldLightFixture = keyof typeof FIXTURE_PRIORITY;

/** World-space box a viewer stands inside to be in the room or cave stretch a light serves. */
export interface WorldLightEnclosure {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}
