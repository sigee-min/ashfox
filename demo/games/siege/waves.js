/**
 * Thornhold Defence waves (kit WAVES, contract §7.5): four rushes from the warren exit,
 * sappers trailing the goblin charge so they reach the palisade while it is busy.
 */

const wave = (goblins, sappers) => ({
  mix: 'trail',
  fixed: [
    { unit: 'goblin', count: goblins },
    { unit: 'sapper', count: sappers },
  ],
});

export const WAVES = {
  gates: { warren: 'layout.exit' },
  spawnEvery: 1.1,
  cadence: [0.7, 1.3],
  jitter: [5, 2.5],
  yaw: 0,
  sets: { siege: [wave(10, 0), wave(14, 2), wave(18, 3), wave(22, 4)] },
};
