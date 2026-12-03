/**
 * Thornhold Defence layout (kit LAYOUT, contract §7.6): the palisade line sits 40 m in
 * front of the thornhold anchor, the horde leaves 11 m ahead of the goblin warren gate and
 * charges across the muster field. Outside the line is +Z (towards the warren).
 */

const PI = Math.PI;
/** Palisade section width: wall model width × scale. */
export const SECTION = 1.88 * 1.45;

const from = (base, dx, dz, yaw) =>
  yaw === undefined
    ? { from: base, offset: [dx, 0, dz] }
    : { from: base, offset: [dx, 0, dz], yaw };

export const LAYOUT = {
  base: 'thornhold',
  anchors: {
    thornhold: { fallback: { x: 0, y: 6, z: -28 } },
    warren: { anchor: 'warren_gate', fallback: { x: 6, y: 3, z: 100, facingDeg: 180 } },
    muster: { anchor: 'muster_field', fallback: { x: 2, y: 4, z: 42 } },
  },
  points: {
    line: from('thornhold', 0, 40),
    gate: from('line', 0, 1),
    playerSpawn: from('line', 0, -5, PI),
    ranger0: from('line', -1.6, -1.4, PI),
    ranger1: from('line', 1.6, -1.4, PI),
    ranger2: from('line', -9.5, -2, PI),
    mage0: from('line', -5, -10, PI),
    mage1: from('line', 5, -10, PI),
    banner0: from('line', -5.6, -3.6),
    banner1: from('line', 5.6, -3.6),
    brazier0: from('line', -7.8, -5),
    brazier1: from('line', 7.8, -5),
    ladder0: from('line', -11.3, 0),
    ladder1: from('line', 11.3, 0),
    exit: { from: 'warren', ahead: 11 },
    raid: from('thornhold', 0, 14),
  },
  groups: {
    rangerPosts: ['ranger0', 'ranger1', 'ranger2'],
    magePosts: ['mage0', 'mage1'],
    banners: ['banner0', 'banner1'],
    braziers: ['brazier0', 'brazier1'],
    ladders: ['ladder0', 'ladder1'],
  },
  barriers: {
    palisade: {
      axis: 'z',
      at: 'line.z',
      outside: 1,
      line: { x: 'line.x', gateHalf: 2.6, perSide: 6, section: SECTION },
    },
  },
};
