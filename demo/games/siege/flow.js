/**
 * Thornhold Defence flow (kit FLOW, contract §7.7): start_menu → muster → wave n →
 * intermission → … → victory | defeat. Defeat comes from the player's death or from eight
 * goblins raiding the hold (the melee brain reports each raider once).
 */

const BATTLE_OFF = ['loop', 'battle', 'distant_battle', 0];

export const FLOW = {
  initial: 'start_menu',
  first: 'muster',
  startN: 0,
  total: 4,
  phases: {
    muster: {
      duration: 8,
      objective: 'objMuster',
      enter: [
        ['toast', 'toastMuster', {}, 3200],
        ['sound', 'rally_horn', 'layout.gate', { gain: 0.7 }],
        ['interest', 'muster', 'layout.gate', 0.6, 4],
      ],
      next: 'wave+1',
    },
    wave: {
      until: 'waves.cleared',
      objective: 'objWave',
      enter: [
        ['waves', 'siege'],
        ['toast', { ifLast: 'toastFinalWave', else: 'toastWave' }],
        ['sound', 'rally_horn', 'layout.exit', { gain: 0.5, rate: 0.8 }],
        ['loop', 'battle', 'distant_battle', 0.22],
        ['interest', 'wave', 'layout.exit', 0.8, 4],
      ],
      next: { ifLast: 'victory', else: 'intermission' },
    },
    intermission: {
      duration: 6,
      objective: 'objIntermission',
      enter: [BATTLE_OFF, ['toast', 'toastCleared', {}, 3000], ['heal', 'player', 0.25]],
      next: 'wave+1',
    },
    victory: {
      objective: 'objVictory',
      enter: [
        BATTLE_OFF,
        ['toast', 'toastVictory', {}, 4000],
        ['sound', 'rally_horn', 'layout.gate', { gain: 0.8, rate: 1.1 }],
        ['interest', 'victory', 'player', 1, 6],
      ],
    },
    defeat: {
      objective: 'objDefeat',
      enter: [['toast', { raid: 'toastRaided', else: 'toastFallen' }, {}, 4000]],
    },
  },
  lose: [
    { rule: 'playerDead', reason: 'fallen' },
    {
      rule: 'reach',
      zone: 'layout.raid',
      count: 8,
      despawn: false,
      poll: false,
      warn: 'toastRaid',
      reason: 'raid',
    },
  ],
  end: { victoryDelay: 2.5, defeatDelay: 3 },
};
