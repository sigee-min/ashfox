/**
 * Thornhold: Sellswords layout (kit LAYOUT, contract §13.6). Every anchor names a
 * thornhold_basin world value (settlement, placement alias or poi) and carries a fallback,
 * so the layout is total without a world. The palisade line sits 40 m in front of the hold
 * (siege numbers), outside is +Z (towards the warren and the pass).
 */

const PI = Math.PI;
/** Palisade section width: wall model width × scale (siege). */
export const SECTION = 1.88 * 1.45;
/** Wall top over the ground (palisade height × scale) plus clearance, for lobbed shots. */
export const WALL_TOP = [1.75 * 1.45, 0.4];

const from = (base, dx, dz, yaw) =>
  yaw === undefined
    ? { from: base, offset: [dx, 0, dz] }
    : { from: base, offset: [dx, 0, dz], yaw };

/** A line group of `n` points `step` apart, centred on `base` (+`dz` towards the warren). */
const row = (base, n, step = 1.1, dz = 0) => ({
  from: base,
  line: { x0: (-(n - 1) * step) / 2, x1: ((n - 1) * step) / 2, z: dz, step },
});

const at = (x, y, z, facingDeg) => (facingDeg === undefined ? { x, y, z } : { x, y, z, facingDeg });

/** The gate posts: three ranks of four inside the gate gap, clear of the gate leaves. */
const GATE_SLOTS = [];
const gateSlots = () => {
  const out = {};
  for (const [r, dz] of [-0.6, -1.8, -3.0].entries()) {
    for (const [i, dx] of [-1.65, -0.55, 0.55, 1.65].entries()) {
      const id = `gateSlot${r * 4 + i}`;
      out[id] = from('line', dx, dz, PI);
      GATE_SLOTS.push(id);
    }
  }
  return out;
};

export const LAYOUT = {
  base: 'hold',
  anchors: {
    hold: { anchor: 'thornhold', fallback: at(0, 6, -28) },
    warren: { anchor: 'warren_gate', fallback: at(6, 3, 100, 180) },
    tavern: { anchor: 'hold_inn', fallback: at(-15, 6, -32, 90) },
    bellA: { anchor: 'alarm_bell', fallback: at(4, 6, -22) },
    camp: { anchor: 'mercenary_camp', fallback: at(-14, 6, -24) },
    westPassA: { anchor: 'pass_west', fallback: at(-70, 4, 80, 180) },
    eastPassA: { anchor: 'pass_east', fallback: at(70, 4, 80, 180) },
    postWestWallA: { anchor: 'west_wall', fallback: at(-12, 6, 10) },
    postEastWallA: { anchor: 'east_wall', fallback: at(12, 6, 10) },
    postWestTowerA: { anchor: 'west_tower', fallback: at(-23, 6, 10) },
    postEastTowerA: { anchor: 'east_tower', fallback: at(23, 6, 10) },
  },
  points: {
    line: from('hold', 0, 40),
    gate: from('line', 0, 0),
    gateOut: from('line', 0, 3),
    chargeLine: from('line', 0, 18),
    playerSpawn: from('line', 1.5, -9, PI),
    muster: from('line', 0, -11, PI),
    rack: from('muster', -4.5, -1.5, PI / 2),
    board: from('tavern', 11, 1, -PI / 2),
    bell: from('bellA', 0, 0),
    warrenExit: { from: 'warren', ahead: 11 },
    westPass: from('westPassA', 0, 0),
    eastPass: from('eastPassA', 0, 0),
    bannerW: from('line', -5.6, -3.6),
    bannerE: from('line', 5.6, -3.6),
    ...gateSlots(),
  },
  groups: {
    postGate: GATE_SLOTS,
    postWestWall: row('postWestWallA', 8, 1.2, 0.4),
    postEastWall: row('postEastWallA', 8, 1.2, 0.4),
    postWestTower: row('postWestTowerA', 4, 1.2, 0.9),
    postEastTower: row('postEastTowerA', 4, 1.2, 0.9),
    barricadeSlots: { from: 'line', line: { x0: -11, x1: 11, z: 4.5, step: 4.4 } },
    brazierSlots: { from: 'line', line: { x0: -13.5, x1: 13.5, z: -3.6, step: 9 } },
    banners: ['bannerW', 'bannerE'],
  },
  barriers: {
    palisade: {
      axis: 'z',
      at: 'line.z',
      outside: 1,
      line: { x: 'line.x', gateHalf: 2.6, perSide: 6, section: SECTION },
    },
  },
  zones: {
    holdCentre: { from: 'hold', radius: 6 },
  },
};
