/**
 * Palisade defences on the kit props (contract §6.5): twelve destructible wall sections
 * (each one opens a breach in the palisade barrier when it falls), war banners, braziers
 * and siege ladders leaning on the outermost walls (they topple with their wall).
 */

const WALL = { model: 'palisade_wall', scale: 1.45, width: 1.88, height: 1.75, depth: 0.39 };
const WALL_TAGS = ['wall', 'structure', 'defence', 'static'];

const wallFx = {
  smoke: { vfx: 'battle_smoke', secs: 7, scale: 1.5 },
  sfx: { id: 'sword_slash', gain: 0.7, rate: 0.6, minGap: 0.2 },
  interest: { kind: 'breach', w: 1, ttl: 5 },
};

/** Builds the palisade (plugin `build` hook, before the defenders spawn). */
export const buildWalls = (K) => {
  const { L } = K;
  const B = L.barrier('palisade');
  // Siege walls carry exactly these tags (no generic `prop` tag).
  K.props.wallLine('palisade', {
    ...WALL,
    size: WALL,
    tags: WALL_TAGS,
    exactTags: true,
    fx: wallFx,
  });
  for (const p of L.group('banners')) {
    K.props.staticProp('war_banner', { x: p.x, z: p.z, scale: 1.3, half: [0.14, 1.65, 0.14] });
  }
  for (const p of L.group('braziers')) {
    K.props.staticProp('siege_brazier', {
      x: p.x,
      z: p.z,
      scale: 1.2,
      half: [0.5, 0.6, 0.5],
      vfx: { id: 'hearth_embers', lift: 1.22, scale: 1.2 },
    });
  }
  for (const p of L.group('ladders')) {
    const wall = K.props.nearest({ x: p.x, z: B.at }, 'wall');
    if (!wall) continue;
    const ladder = K.props.staticProp('siege_ladder', {
      x: wall.position.x,
      z: B.at + 1,
      scale: 1.4,
      half: [0.45, 1.2, 0.2],
    });
    ladder.rig.object.position.z = B.at + 1.25;
    ladder.rig.object.rotation.x = -0.4;
    K.props.attach(wall, ladder);
  }
};
