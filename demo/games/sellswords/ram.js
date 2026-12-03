/**
 * Brain `ram` (contract §13.5, game glue): the siege ram rolls on the rail mover from the
 * warren exit to the gate, faster while its crew lives (`pace[0] + pace[1] × crewAlive`;
 * the crew are the raiders spawned with `{crew: ram.id}`). In reach of the gate it swings
 * every `strikeEvery` seconds and deals `strikeDamage` to every intact gate prop (tag
 * `gate`). Without a gate left it batters the nearest wall section, then stands.
 */

/** Brain config keys of `ram`, accepted through `plugins.brainKeys`. */
export const RAM_KEYS = Object.freeze([
  'pace',
  'strikeEvery',
  'strikeDamage',
  'strikeRange',
  'crew',
]);

const DEF = { pace: [0.4, 0.15], strikeEvery: 3, strikeDamage: 140, strikeRange: 2.6 };

const flat = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

export const ramBrain = (raw, K) => {
  const cfg = { ...DEF, ...raw };
  const gatePoint = () => (K.L?.has?.('gate') ? K.L.point('gate') : K.focus);

  const crewAlive = (e) => {
    let n = 0;
    for (const u of K.store.with('unit')) {
      if (u.over?.crew === e.id && u.alive !== false && !u.dead) n += 1;
    }
    return n;
  };

  const targets = () => {
    const gates = (K.props?.list?.('gate') ?? []).filter((p) => !p.broken && p.alive !== false);
    if (gates.length) return gates;
    const w = K.props?.nearest?.(gatePoint(), 'wall', 8);
    return w ? [w] : [];
  };

  const drive = (e, vx, vz) => {
    const w = e.brain.wish ?? (e.brain.wish = { x: 0, z: 0 });
    w.x = vx;
    w.z = vz;
    K.body?.drive?.(e, vx, vz);
  };

  const roll = {
    enter(e) {
      K.anim?.play?.(e, 'walk', { rate: 1 });
    },
    update(e, dt, m) {
      const g = gatePoint();
      const stop = { x: g.x, z: g.z + 2.2 };
      const d = flat(e.position, stop);
      if (d < 0.4 || flat(e.position, g) <= cfg.strikeRange) {
        drive(e, 0, 0);
        return void m.go('batter');
      }
      if ((e.crewAt -= dt) <= 0) {
        e.crewAt = 1;
        e.crewN = crewAlive(e);
      }
      const speed = cfg.pace[0] + cfg.pace[1] * (e.crewN ?? 0);
      const k = Math.min(speed, d / Math.max(dt, 1e-3)) / (d || 1);
      K.body?.turnTo?.(e, stop, 1.2, dt);
      drive(e, (stop.x - e.position.x) * k, (stop.z - e.position.z) * k);
    },
  };

  const batter = {
    enter(e) {
      e.strikeT = 1;
      K.anim?.play?.(e, 'idle', { rate: 1 });
    },
    update(e, dt, m) {
      drive(e, 0, 0);
      const list = targets();
      if (!list.length) return void m.go('stand');
      if ((e.strikeT -= dt) > 0) return;
      e.strikeT = cfg.strikeEvery;
      K.anim?.start?.(e, 'swing', { rate: 1 });
      K.anim?.play?.(e, 'swing', { loop: false, restart: true });
      K.game.after(0.6, () => {
        if (!e.alive || e.dead) return;
        for (const p of targets()) K.props.damage(p, cfg.strikeDamage, { from: e.position });
        const at = gatePoint();
        K.fx?.sound?.(['ram_impact', 'frag_blast'], at, { gain: 0.9, rate: 0.8 });
        K.fx?.vfx?.('battle_smoke', at, { scale: 0.8 });
        K.fx?.interest?.('ram', at, 1, e, 3);
        K.emit('sellsw:ram', { e });
      });
    },
  };

  const stand = {
    enter(e) {
      K.anim?.play?.(e, 'idle', { rate: 1 });
    },
    update(e, dt, m) {
      drive(e, 0, 0);
      if ((e.strikeT -= dt) <= 0) {
        e.strikeT = 1;
        if (targets().length) m.go('batter');
      }
    },
  };

  return {
    id: 'ram',
    initial: 'roll',
    states: { roll, batter, stand },
    busy: ['roll', 'batter', 'stand'],
    attach(e) {
      e.crewAt = 0;
      e.crewN = 0;
      e.strikeT = 1;
      K.fx?.interest?.('ram', e.position, 1, e, 6);
    },
  };
};
