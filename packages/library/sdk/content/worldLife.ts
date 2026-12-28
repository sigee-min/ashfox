import { worldLightFixtures } from './lightRegistry';

const motions = {
  resident: ['idle', 'walk', 'sit', 'work'],
  flight: ['glide', 'flap'],
  animal: ['idle', 'walk', 'feed'],
  vehicle: [],
} as const;

/** Snapshot the pack's registered fixtures when opening a regional world. */
export const worldContent = () => ({
  motions,
  fixtures: new Set(worldLightFixtures.entries().map(([id]) => id)),
});
