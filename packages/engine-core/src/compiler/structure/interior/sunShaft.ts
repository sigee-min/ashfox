import type { Vec3 } from '../../../model/identity';
import { type InteriorSunShaftConfig, type StyleDnaMood } from './contract';

type ShaftTuple = readonly [Vec3, number, number];
const SHAFT_MOODS: Readonly<Record<StyleDnaMood, ShaftTuple>> = {
  warm_hearth: [[0.35, -0.72, 0.6], 0.42, 5.5],
  zen_daylight: [[0.3, -0.75, 0.58], 0.48, 6.0],
  minimal_bright: [[0.32, -0.76, 0.56], 0.38, 5.5],
  cyber_neon: [[0.4, -0.68, 0.61], 0.28, 4.5],
  arcane_dusk: [[0.38, -0.65, 0.65], 0.35, 5.0],
  sunbaked_ochre: [[0.25, -0.78, 0.57], 0.55, 6.0],
};

/** Builds a closed InteriorSunShaftConfig calibrated to style mood. */
export const defaultSunShaftConfig = (
  mood: StyleDnaMood,
  overrides?: Partial<InteriorSunShaftConfig>,
): InteriorSunShaftConfig => {
  const p = SHAFT_MOODS[mood];
  return { sun_dir: p[0], mood, intensity: p[1], shaft_length_b: p[2], ...overrides };
};
