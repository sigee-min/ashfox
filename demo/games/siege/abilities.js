/**
 * Thornhold Defence abilities and shot kinds (kit ABILITIES / SHOTS, contract §6.2–6.3).
 * The player's "rally the mages" orders the nearest free battle-mage to channel a radiant
 * burst at the aim point; mages lob firebolts and sappers throw fused pipe bombs.
 */

export const ABILITIES = {
  call_burst: {
    exec: 'delegate',
    delegate: { arch: 'mage', order: 'channel' },
    maxRange: 22,
    cooldown: 18,
    fx: { cast: { sound: 'rally_horn', gain: 0.35, rate: 1.3, minGap: 0.5 } },
    toast: { ok: 'rallied', fail: 'noMage', wait: 'abilityWait' },
  },
  mage_burst: {
    exec: 'aoe',
    radius: 7,
    damage: 60,
    impulse: 9,
    falloff: 0.5,
    fx: {
      impact: [
        { vfx: 'radiant_smite', scale: 2.2 },
        { vfx: 'blast_wave', scale: 1.6 },
        { sound: 'frag_blast', gain: 0.8, rate: 0.8 },
        { sound: 'arcane_cast', gain: 0.6, rate: 0.6 },
      ],
    },
  },
};

export const SHOTS = {
  firebolt: {
    mode: 'body',
    tag: 'bolt',
    radius: 0.18,
    speed: 26,
    life: 4,
    burst: {
      radius: 1.8,
      damage: 30,
      factions: ['horde'],
      impulse: 4,
      falloff: 0.6,
      vfx: 'spark_cleave',
      scale: 1.1,
      sfx: 'arcane_cast',
      gain: 0.35,
      rate: 1.4,
      minGap: 0.05,
    },
    trail: { vfx: 'fire_arrow' },
  },
  pipe_bomb: {
    mode: 'body',
    tag: 'bomb',
    radius: 0.14,
    speed: 22,
    fuse: 2.2,
    mesh: 'bomb',
    burst: {
      radius: 4.5,
      damage: 55,
      propDamage: 90,
      impulse: 8,
      lift: 0.3,
      vfx: 'blast_wave',
      scale: 1.3,
      smoke: { vfx: 'battle_smoke', secs: 4, scale: 1.2 },
      sfx: 'frag_blast',
      gain: 0.9,
      minGap: 0.05,
      shake: true,
      interest: { kind: 'explosion', w: 1, ttl: 4 },
    },
  },
};
