/**
 * Thornhold: Sellswords economy (kit ECONOMY / SHOP / PERKS / PROPS, contract §13.5): the
 * war chest, the Sellsword Board (companies, fortifications, perks) and the buyable props.
 */

export const ECONOMY = {
  start: 340,
  bounty: [150, 180, 210, 240, 0],
  magnet: 3,
  collect: 1.1,
  pickupLife: 40,
  maxPickups: 60,
  upkeepAt: 'dawn',
  veteran: { maxRank: 3 },
};

export const SHOP = {
  reroll: 25,
  offerCount: 3,
  fixed: ['militia'],
  pool: {
    iron_shields: 3,
    black_bolts: 3,
    gate_wardens: 2,
    hedge_circle: 1,
    stone_mortars: 1,
    chapel_order: 1,
  },
  items: {
    repair: {
      category: 'fortify',
      cost: 40,
      nameKey: 'itemRepair',
      grant: { repair: 'wall', amount: 60 },
    },
    barricade: {
      category: 'fortify',
      cost: 60,
      max: 6,
      nameKey: 'itemBarricade',
      grant: { place: 'layout.barricadeSlots', unit: 'spike_barricade' },
    },
    brazier: {
      category: 'fortify',
      cost: 50,
      max: 4,
      nameKey: 'itemBrazier',
      grant: { place: 'layout.brazierSlots', unit: 'siege_brazier' },
    },
  },
};

export const PERKS = {
  vigor: { cost: 150, nameKey: 'perkVigor', status: { maxHp: 1.25 }, target: 'player' },
  drill: { cost: 120, nameKey: 'perkDrill', ability: 'rally', cooldown: 0.7 },
  magnet: { cost: 80, nameKey: 'perkMagnet', status: { magnet: 2.5 }, target: 'player' },
};

export const PROPS = {
  spike_barricade: {
    model: ['spike_barricade', 'siege_ladder'],
    kind: 'barricade',
    hp: 80,
    half: [1.2, 0.6, 0.5],
    slow: 'slowed',
    touchDamage: 6,
    tags: ['barricade'],
    debris: { count: [2, 3] },
    fx: { sfx: { id: 'sword_slash', gain: 0.4, rate: 0.6 } },
  },
  siege_brazier: {
    model: ['siege_brazier'],
    kind: 'brazier',
    hp: 60,
    half: [0.4, 0.6, 0.4],
    vfx: 'hearth_embers',
    tags: ['brazier'],
    debris: false,
    aura: { status: 'fire_arrows', radius: 8, faction: 'own' },
  },
};
