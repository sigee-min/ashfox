/**
 * Thornhold Defence archetypes (kit UNITS, contract §7.3): the horde (goblins and sappers)
 * against the defenders (the player ranger, AI rangers and battle-mages). Numbers are the
 * siege balance; spawn draws follow the siege order (hp, speed, lane, hacker, retarget).
 */

/** Wall top over the base height (palisade height × scale, plus clearance). */
const WALL_TOP = [1.75 * 1.45, 0.4];

const HIT = { light: 'biped_hit_light', heavy: ['biped_hit_heavy', 'biped_hit_light'] };
const DEATH_BACK = ['biped_death_back', 'biped_death_front'];

export const UNITS = {
  _biped: {
    tags: ['actor'],
    anim: { idle: 'biped_idle', walk: 'biped_walk', run: ['biped_run', 'biped_walk'], hit: HIT },
  },
  goblin: {
    extends: '_biped',
    nameKey: 'foeGoblin',
    model: 'goblin',
    faction: 'horde',
    tags: ['horde', 'goblin', 'actor'],
    list: 'horde',
    body: { radius: 0.34, height: 1.95 },
    move: { speed: [3.3, 3.9], charge: 4.6, lane: [-1, 1] },
    health: { hp: [42, 58] },
    traits: { hacker: 0.35 },
    brain: {
      id: 'melee',
      retarget: [0, 0.5],
      chargeUntil: 40,
      raid: 'layout.raid',
      goal: 'layout.thornhold',
    },
    attacks: {
      slash: {
        role: 'attack.slash',
        cue: { from: 0.2, damage: 13, arcDeg: 110, reach: 1.7 },
        windup: 0.25,
        cooldown: 1.4,
        knock: 2.2,
        sfx: 'sword_slash',
      },
    },
    anim: { attack: { slash: 'slash' }, death: 'biped_death_front' },
  },
  sapper: {
    extends: '_biped',
    nameKey: 'foeSapper',
    model: 'goblin_sapper',
    faction: 'horde',
    tags: ['horde', 'sapper', 'actor'],
    list: 'horde',
    body: { radius: 0.32, height: 1.95 },
    move: { speed: 5 },
    health: { hp: 32 },
    brain: { id: 'sapper', exit: 'layout.exit', gate: 'layout.gate' },
    anim: { toss: 'fuse_toss', death: [] },
  },
  ranger: {
    extends: '_biped',
    nameKey: 'whoRanger',
    model: 'adventurer_ranger',
    faction: 'defenders',
    tags: ['defenders', 'ally', 'ranger', 'actor'],
    list: 'allies',
    body: { radius: 0.36, height: 2.0 },
    move: { speed: 3.6 },
    health: { hp: 170 },
    knockScale: 0.6,
    react: { stagger: 0.25, heavyAt: 20, heavyStagger: 0.5 },
    brain: { id: 'guard', retarget: [0, 0.4] },
    attacks: {
      heavy: {
        role: 'attack.heavy',
        cue: { from: 0.48, damage: 28, arcDeg: 110, reach: 1.9 },
        cooldown: 0.7,
        knock: 2.5,
      },
    },
    anim: {
      idle: ['ranger_idle', 'biped_idle'],
      hit: { light: 'biped_hit_light', heavy: 'biped_hit_heavy' },
      attack: { heavy: 'heavy_slash' },
      death: DEATH_BACK,
    },
  },
  mage: {
    extends: '_biped',
    nameKey: 'whoMage',
    model: 'knight_paladin',
    faction: 'defenders',
    tags: ['defenders', 'ally', 'mage', 'actor'],
    list: 'allies',
    body: { radius: 0.38, height: 2.05 },
    health: { hp: 130 },
    knockScale: 0.3,
    brain: {
      id: 'caster',
      cooldown: [0.5, 2],
      range: 42,
      castEvery: 3.4,
      over: WALL_TOP,
      sfx: 'arcane_cast',
      burst: { ability: 'mage_burst' },
    },
    anim: {
      idle: ['idle', 'biped_idle'],
      cast: 'staff_cast',
      channel: 'channel_loop',
      burst: 'area_burst',
      death: [],
    },
  },
  player: {
    extends: '_biped',
    model: 'adventurer_ranger',
    faction: 'defenders',
    tags: ['defenders', 'player', 'actor'],
    player: true,
    body: { radius: 0.34, height: 2.0 },
    health: { hp: 160 },
    anim: {
      idle: ['ranger_idle', 'biped_idle'],
      sprint: 'biped_sprint',
      dodge: 'biped_dodge_roll',
      attack: { heavy: 'heavy_slash' },
      death: DEATH_BACK,
    },
  },
};
