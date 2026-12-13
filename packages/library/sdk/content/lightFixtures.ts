/** Ranking weight per fixture: lamps that light streets win slots over colour and interiors. */
export const FIXTURE_PRIORITY = {
  street_lamp: 4,
  hearth: 4,
  beacon: 4,
  neon: 2.5,
  door_lantern: 1,
  accent: 1.5,
  interior: 1,
  cave: 1,
} as const;
