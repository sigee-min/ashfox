/** Initial [fixture ID, ranking weight, halo eligibility] entries for the public world light registry. */
export const WORLD_LIGHT_SEED: readonly (readonly [id: string, weight: number, halo: boolean])[] = [
  ['street_lamp', 4, true],
  ['hearth', 4, true],
  ['beacon', 4, false],
  ['neon', 2.5, false],
  ['door_lantern', 1, true],
  ['accent', 1.5, false],
  ['interior', 1, true],
  ['cave', 1, false],
];
