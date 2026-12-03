/**
 * Thornhold: Sellswords nights (kit WAVES, contract §13.5): five budgeted assaults from the
 * warren and the two passes. Night 3 brings the first troll, night 4 the war drums, night 5
 * the siege ram, two trolls and, once the gate falls (plugin event `sellsw:warlord`), the
 * goblin warlord with his retinue.
 */

const WARLORD = [
  ['spawn', 'goblin_warlord', 1, 'warren'],
  ['spawn', 'goblin_raider', 6, 'warren', { retinue: true }],
  ['music', 'night_battle_theme'],
  ['toast', 'toastWarlordComes', {}, 4000],
  ['interest', 'warlord', 'layout.warrenExit', 1, 6],
];

export const WAVES = {
  gates: { warren: 'layout.warrenExit', west: 'layout.westPass', east: 'layout.eastPass' },
  costs: {
    goblin_raider: 1,
    goblin_sapper: 3,
    goblin_archer: 2,
    goblin_pyromancer: 3,
    goblin_wolf_rider: 4,
    goblin_shaman: 5,
    goblin_war_drummer: 6,
    war_troll: 20,
    siege_ram: 0,
  },
  cap: 120,
  spawnEvery: 0.7,
  cadence: [0.6, 1.4],
  jitter: [5, 2.5],
  yaw: 0,
  faction: 'horde',
  sets: {
    night: [
      {
        mix: 'budget',
        budget: 22,
        weights: { goblin_raider: 8, goblin_archer: 2 },
        gates: { warren: 1 },
      },
      {
        mix: 'budget',
        budget: 36,
        weights: { goblin_raider: 7, goblin_archer: 2, goblin_sapper: 1 },
        gates: { warren: 0.8, west: 0.2 },
      },
      {
        mix: 'budget',
        budget: 54,
        weights: {
          goblin_raider: 6,
          goblin_archer: 2,
          goblin_sapper: 1,
          goblin_wolf_rider: 2,
          goblin_shaman: 1,
        },
        gates: { warren: 0.7, west: 0.15, east: 0.15 },
        beats: [
          {
            at: 'budget:0.6',
            do: [
              ['spawn', 'war_troll', 1, 'warren'],
              ['toast', 'toastTroll', {}, 3200],
            ],
          },
        ],
      },
      {
        mix: 'budget',
        budget: 76,
        weights: {
          goblin_raider: 6,
          goblin_archer: 3,
          goblin_pyromancer: 1,
          goblin_wolf_rider: 2,
          goblin_shaman: 1,
        },
        fixed: [{ unit: 'goblin_war_drummer', count: 1 }],
        gates: { warren: 0.6, west: 0.2, east: 0.2 },
        beats: [
          { at: 'time:3', do: [['toast', 'toastDrums', {}, 3200]] },
          {
            at: 'budget:0.5',
            do: [
              ['spawn', 'war_troll', 1, 'warren'],
              ['toast', 'toastTroll', {}, 3200],
            ],
          },
        ],
      },
      {
        mix: 'budget',
        budget: 104,
        weights: {
          goblin_raider: 6,
          goblin_archer: 3,
          goblin_pyromancer: 1,
          goblin_wolf_rider: 2,
          goblin_shaman: 2,
        },
        fixed: [
          { unit: 'goblin_war_drummer', count: 2 },
          { unit: 'war_troll', count: 2 },
        ],
        gates: { warren: 0.6, west: 0.2, east: 0.2 },
        beats: [
          {
            at: 'time:20',
            do: [
              ['spawn', 'siege_ram', 1, 'warren'],
              ['spawn', 'goblin_raider', 6, 'warren', { crewOf: 'siege_ram' }],
              ['music', 'war_drums'],
              ['toast', 'toastRam', {}, 3600],
            ],
          },
          { at: 'event:sellsw:warlord', id: 'warlord', do: WARLORD },
        ],
      },
    ],
  },
};
