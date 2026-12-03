/**
 * Thornhold: Sellswords companies and posts (kit COMPANIES / POSTS, contract §13.5). A
 * company is a hireable band of one unit kind; a post is a station on the palisade built from
 * a layout point group. The reserve follows the Captain.
 */

export const COMPANIES = {
  militia: { unit: 'sellsword_footman', size: 3, price: 90, upkeep: 10, nameKey: 'coMilitia' },
  iron_shields: {
    unit: 'sellsword_footman',
    size: 4,
    price: 140,
    upkeep: 18,
    nameKey: 'coIronShields',
  },
  black_bolts: {
    unit: 'crossbow_mercenary',
    size: 3,
    price: 150,
    upkeep: 20,
    nameKey: 'coBlackBolts',
  },
  gate_wardens: { unit: 'halberdier', size: 2, price: 130, upkeep: 16, nameKey: 'coWardens' },
  hedge_circle: { unit: 'hedge_wizard', size: 1, price: 180, upkeep: 25, nameKey: 'coHedge' },
  stone_mortars: {
    unit: 'dwarf_bombardier',
    size: 1,
    price: 200,
    upkeep: 25,
    minNight: 2,
    nameKey: 'coMortars',
  },
  chapel_order: { unit: 'cleric', size: 1, price: 160, upkeep: 20, nameKey: 'coChapel' },
};

const RANGED = ['ranged', 'caster'];

export const POSTS = {
  gate: {
    group: 'layout.postGate',
    cap: 3,
    formation: 'line',
    facing: 'warren',
    nameKey: 'postGate',
  },
  west_wall: { group: 'layout.postWestWall', cap: 2, facing: 'warren', nameKey: 'postWestWall' },
  east_wall: { group: 'layout.postEastWall', cap: 2, facing: 'warren', nameKey: 'postEastWall' },
  west_tower: {
    group: 'layout.postWestTower',
    cap: 1,
    allow: RANGED,
    facing: 'warren',
    nameKey: 'postWestTower',
  },
  east_tower: {
    group: 'layout.postEastTower',
    cap: 1,
    allow: RANGED,
    facing: 'warren',
    nameKey: 'postEastTower',
  },
  reserve: { follow: 'player', cap: 2, formation: 'wedge', nameKey: 'postReserve' },
};
