/**
 * Compiled hook fixtures of the siege cast (from the built GLBs) and model bounds for the
 * fake asset library. Models without an entry get empty hooks and a unit box.
 */

export const HOOKS = {
  goblin: {
    assetId: 'goblin_raider',
    colliders: {
      aabb: { min: [-0.62, 0, -1.22], max: [0.62, 2.11, 0.33] },
      colliders: [
        { axis: 'y', center: [0, 1.05, -0.44], height: 2.11, radius: 0.78, shape: 'capsule' },
      ],
      profile: 'creature',
    },
    anchors: [
      {
        id: 'loot_drop',
        bone: 'pelvis',
        position: [0, 12, 0],
        schema: 'loot.ItemDrop',
        props: { chance: 0.25, count: 1, item_id: 'ashfox:iron_sword', offset: [0, 0.25, 0] },
      },
    ],
    cues: [
      {
        clip: 'slash',
        from: 0.2,
        to: 0.45,
        id: 'blade_arc',
        schema: 'combat.HitboxArc',
        props: {
          arc_deg: 110,
          damage: 16,
          damage_type: 'slash',
          knockback: 0.45,
          reach: 18,
          trigger_time: 0.15,
        },
      },
    ],
    meta: [
      {
        id: 'ai_profile',
        schema: 'combat.CombatStateMeta',
        props: { aggro_range: 16, attack_cooldown: 1.4, leash_range: 36 },
      },
    ],
  },
  goblin_sapper: {
    assetId: 'goblin_sapper',
    colliders: {
      aabb: { min: [-0.6, 0, -0.5], max: [0.6, 2.14, 0.44] },
      colliders: [
        { axis: 'y', center: [0, 1.07, -0.03], height: 2.14, radius: 0.6, shape: 'capsule' },
      ],
      profile: 'creature',
    },
    anchors: [
      {
        id: 'throw_muzzle',
        bone: 'weapon',
        position: [6.5, 10.5, -3],
        schema: 'combat.ProjectileMuzzle',
        props: {
          gravity: 9.8,
          projectile_id: 'ashfox:pipe_bomb',
          sfx: 'ashfox:fuse_throw',
          speed: 22,
          spread_deg: 2,
        },
      },
    ],
    cues: [],
    meta: [],
  },
  adventurer_ranger: {
    assetId: 'adventurer_ranger',
    colliders: {
      aabb: { min: [-0.45, 0, -0.97], max: [0.5, 2.19, 0.35] },
      colliders: [
        { axis: 'y', center: [0.03, 1.09, -0.31], height: 2.19, radius: 0.66, shape: 'capsule' },
      ],
      hitzones: [
        {
          bone: 'head',
          center: [0, 1.75, -0.01],
          id: 'head',
          multiplier: 2.5,
          shape: 'box',
          size: [0.6, 0.5, 0.52],
          tag: 'headshot',
        },
        {
          bone: 'chest',
          center: [0, 1.28, -0.02],
          id: 'chest',
          height: 0.44,
          multiplier: 1,
          radius: 0.22,
          shape: 'capsule',
          tag: 'body',
        },
      ],
      profile: 'creature',
    },
    anchors: [],
    cues: [
      {
        clip: 'heavy_slash',
        from: 0.48,
        to: 0.64,
        id: 'slash_arc',
        schema: 'combat.HitboxArc',
        props: {
          arc_deg: 110,
          damage: 28,
          damage_type: 'slash',
          knockback: 0.45,
          reach: 20,
          trigger_time: 0.15,
        },
      },
    ],
    meta: [],
  },
  knight_paladin: {
    assetId: 'knight_paladin',
    colliders: {
      aabb: { min: [-0.62, 0, -0.34], max: [0.76, 2.2, 0.37] },
      colliders: [
        { axis: 'y', center: [0.07, 1.1, 0.01], height: 2.2, radius: 0.69, shape: 'capsule' },
      ],
      profile: 'creature',
    },
    anchors: [
      {
        id: 'holy_muzzle',
        bone: 'weapon',
        position: [5.5, 24.5, -1],
        schema: 'combat.ProjectileMuzzle',
        props: {
          gravity: 9.8,
          projectile_id: 'ashfox:sun_bolt',
          sfx: 'ashfox:magic_cast',
          speed: 26,
          spread_deg: 2,
        },
      },
    ],
    cues: [],
    meta: [
      {
        id: 'paladin_ai',
        schema: 'combat.CombatStateMeta',
        props: { aggro_range: 20, attack_cooldown: 1.6, leash_range: 44 },
      },
    ],
  },
};

export const MODEL_BOUNDS = {
  goblin: HOOKS.goblin.colliders.aabb,
  goblin_sapper: HOOKS.goblin_sapper.colliders.aabb,
  adventurer_ranger: HOOKS.adventurer_ranger.colliders.aabb,
  knight_paladin: HOOKS.knight_paladin.colliders.aabb,
  palisade_wall: { min: [-0.94, 0, -0.23], max: [0.94, 1.75, 0.16] },
  war_banner: { min: [-0.16, 0, -0.16], max: [0.78, 2.56, 0.16] },
  siege_brazier: { min: [-0.42, 0.01, -0.42], max: [0.42, 1, 0.5] },
  siege_ladder: { min: [-0.38, 0, -0.06], max: [0.38, 2.31, 0.25] },
};
