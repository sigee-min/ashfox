/**
 * Thornhold: Sellswords palisade (plugin `build`): destructible wall sections on the layout
 * barrier (each opens a breach when it falls), the two gate leaves the siege ram batters
 * (tag `gate`, no portal: the gate gap is already an opening), torch banners, the Sellsword
 * Board and the weapon rack. `rebuild(K)` is the dawn repair: fallen sections come back at
 * reduced health and their breach openings close again.
 */

const WALL = { model: 'palisade_wall', scale: 1.45, width: 1.88, height: 1.75, depth: 0.39 };
const WALL_TAGS = ['wall', 'structure', 'defence', 'static'];
const GATEHOUSE_TAGS = ['gatehouse', 'structure', 'defence', 'static'];
const WALL_HP = 120;
const REBUILD_HP = 0.6;
const GATE_HP = 700;

const wallFx = {
  smoke: { vfx: 'battle_smoke', secs: 7, scale: 1.5 },
  sfx: { id: 'sword_slash', gain: 0.7, rate: 0.6, minGap: 0.2 },
  interest: { kind: 'breach', w: 1, ttl: 5 },
};

const gateFx = {
  smoke: { vfx: 'battle_smoke', secs: 9, scale: 2 },
  vfx: 'blast_wave',
  scale: 1.4,
  sfx: { id: 'frag_blast', gain: 0.9, rate: 0.7 },
  interest: { kind: 'gate', w: 1, ttl: 6 },
};

/** Per-run plugin state (kept on K so nothing leaks between runs). */
export const stateOf = (K) =>
  K.sellsw ??
  (K.sellsw = {
    walls: new Map(),
    gates: [],
    warlord: false,
    gateDown: false,
    night: 0,
    nightT: 0,
    lastRam: null,
    breachAt: -99,
    routed: false,
    emptyAt: null,
  });

const besideGate = (B, section) => {
  const x = B.axis === 'x' ? section.z : section.x;
  return Math.abs(x - (B.centre ?? 0)) < (B.gateHalf ?? 2.6) + B.section * 0.75;
};

const buildWall = (K, B, section, hp = WALL_HP) => {
  const p = K.props.wallSection(B, section, {
    ...WALL,
    size: WALL,
    hp: WALL_HP,
    // Gatehouse sections are no hack target either: the leaf in front of them leaves no room.
    tags: besideGate(B, section) ? GATEHOUSE_TAGS : WALL_TAGS,
    // The sections beside the gate open no breach: the gate leaves stand flush behind them
    // and the gap is one step away, so a breach there would only be a dead end.
    portal: !besideGate(B, section),
    fx: wallFx,
  });
  p.hp = hp;
  stateOf(K).walls.set(section.i, p);
  return p;
};

const buildGate = (K, B) => {
  const S = stateOf(K);
  const half = B.gateHalf ?? 2.6;
  const scale = 1.2;
  const leaf = [(WALL.width * scale) / 2, (WALL.height * scale) / 2, (WALL.depth * scale) / 2];
  // The leaves stand swung out flat against the outside of the palisade, beside the gap.
  // Leaves across the inside (perpendicular, or flat) pinned units walking along the wall
  // for a whole night; outside traffic meets the gap head-on, never along the wall.
  const back = -((WALL.depth * WALL.scale) / 2 + leaf[2] + 0.05);
  for (const side of [-1, 1]) {
    const p = K.props.destructible({
      model: WALL.model,
      at: { x: (B.centre ?? 0) + side * (half + leaf[0]), z: B.at - back * B.outside },
      yaw: 0,
      scale,
      half: leaf,
      hp: GATE_HP,
      kind: 'gate',
      tags: ['gate', 'structure', 'defence'],
      tilt: false,
      repairable: true,
      debris: { count: [3, 4] },
      fx: gateFx,
    });
    S.gates.push(p);
  }
};

const decor = (K, B) => {
  const { L } = K;
  for (const p of L.group('banners')) {
    K.props.staticProp('war_banner', {
      x: p.x,
      z: p.z,
      scale: 1.3,
      half: [0.14, 1.65, 0.14],
      vfx: { id: 'night_torch_fire', lift: 2.6, scale: 0.7 },
    });
  }
  const board = L.point('board');
  K.props.staticProp(['sellsword_board', 'war_banner'], {
    x: board.x,
    z: board.z,
    yaw: board.yaw ?? 0,
    scale: 1.1,
    half: [0.9, 1.1, 0.2],
  });
  const rack = L.point('rack');
  K.props.staticProp(['mercenary_weapon_rack', 'siege_ladder'], {
    x: rack.x,
    z: rack.z,
    yaw: rack.yaw ?? 0,
    scale: 1.1,
    half: [0.9, 0.8, 0.3],
  });
  void B;
};

/** Builds the palisade, the gate and the camp decor (plugin `build`, before the hero). */
export const buildDefences = (K) => {
  const B = K.L.barrier('palisade');
  for (const section of B.sections) buildWall(K, B, section);
  buildGate(K, B);
  decor(K, B);
};

/** Dawn repair: rebuilds fallen sections and closes their breaches; returns the count. */
export const rebuild = (K) => {
  const B = K.L.barrier('palisade');
  const portal = K.portals?.get?.(B.name);
  let n = 0;
  for (const section of B.sections) {
    const p = stateOf(K).walls.get(section.i);
    if (p && !p.broken && p.alive !== false) continue;
    if (portal?.added) {
      const x = B.axis === 'x' ? section.z : section.x;
      const i = portal.added.findIndex((o) => o.kind === 'breach' && Math.abs(o.x - x) < 0.5);
      if (i >= 0) portal.added.splice(i, 1);
    }
    buildWall(K, B, section, Math.round(WALL_HP * REBUILD_HP));
    n += 1;
  }
  const S = stateOf(K);
  for (const g of S.gates) {
    if (!g.broken && g.alive !== false) K.props.repair(g, GATE_HP * 0.35);
  }
  return n;
};
