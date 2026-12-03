/**
 * Thornhold: Sellswords campaign (kit FLOW, contract §13.5): five nights. Each day the
 * Captain hires at the Sellsword Board and posts companies on the palisade, then rings the
 * alarm bell; dusk sounds the drums, the night assault runs until the host is broken, and
 * dawn pays the bounty, charges the upkeep and promotes the survivors.
 */

const DRUMS_OFF = ['stopLoop', 'drums'];

export const FLOW = {
  initial: 'start_menu',
  first: 'day',
  startN: 1,
  total: 5,
  phases: {
    day: {
      tod: 0.42,
      music: 'day_theme',
      until: 'intent:bell',
      objective: 'objDay',
      ui: ['board', 'deploy'],
      enter: [
        DRUMS_OFF,
        ['shop', 'roll'],
        ['toast', { ifLast: 'toastLastDay', else: 'toastDay' }, {}, 4200],
        ['interest', 'board', 'layout.board', 0.5, 4],
      ],
      next: 'dusk',
    },
    dusk: {
      duration: 6,
      tod: [0.42, 0.82],
      objective: 'objDusk',
      enter: [
        ['sound', 'bell_toll', 'layout.bell', { gain: 0.9 }],
        ['loop', 'drums', 'war_drums', 0.3],
        ['toast', 'toastDusk', {}, 3200],
        ['interest', 'bell', 'layout.bell', 0.7, 3],
      ],
      next: 'night',
    },
    night: {
      tod: 0.9,
      music: 'night_battle_theme',
      until: 'waves.cleared',
      objective: { ifLast: 'objLastNight', else: 'objNight' },
      enter: [
        ['waves', 'night'],
        ['toast', { ifLast: 'toastLastNight', else: 'toastNight' }, {}, 3600],
        ['sound', 'goblin_war_cry', 'layout.warrenExit', { gain: 0.7 }],
        ['interest', 'night', 'layout.warrenExit', 0.8, 4],
      ],
      next: { ifLast: 'victory', else: 'dawn' },
    },
    dawn: {
      duration: 6,
      tod: [0.9, 1.0],
      objective: 'objDawn',
      enter: [
        DRUMS_OFF,
        ['econ', 'bounty'],
        ['econ', 'upkeep'],
        ['progress', 'promote'],
        ['heal', 'all', 0.35],
        ['toast', 'toastDawn', {}, 3600],
        ['sound', 'rally_horn', 'layout.gate', { gain: 0.6, rate: 1.1 }],
      ],
      next: 'day+1',
    },
    victory: {
      objective: 'objVictory',
      music: 'day_theme',
      enter: [
        DRUMS_OFF,
        ['toast', 'toastVictory', {}, 5000],
        ['sound', 'rally_horn', 'layout.gate', { gain: 0.9, rate: 1.1 }],
        ['sound', 'bell_toll', 'layout.bell', { gain: 0.7 }],
        ['interest', 'victory', 'player', 1, 6],
      ],
    },
    defeat: {
      objective: 'objDefeat',
      enter: [DRUMS_OFF, ['toast', { sacked: 'toastSacked', else: 'toastFallen' }, {}, 4000]],
    },
  },
  lose: [
    { rule: 'playerDead', reason: 'fallen' },
    {
      rule: 'reach',
      zone: 'layout.holdCentre',
      faction: 'horde',
      count: 10,
      warn: 'toastSack',
      reason: 'sacked',
    },
  ],
  win: [{ rule: 'phase', is: 'victory', reason: 'held' }],
  end: { victoryDelay: 3, defeatDelay: 3 },
};
