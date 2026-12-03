import { finite } from '../util/math.js';
import { groundAt } from '../world/layout.js';
import { CROWD_QUERY, face, seekVel, turnTo } from './steer.js';

/**
 * Kit module `body` (contract §6.1): a kinematic capsule (KCC) per unit driven by a desired
 * velocity, with gravity, decaying knockback, snap-to-ground and fall recovery. `move` and
 * `idle` are the siege `moveActor` / `idleActor` maths verbatim. Entity fields stay on `e`
 * (`position`, `prev`, `yaw`, `velocity`, `knock`, `vy`, `grounded`, `radius`, `height`,
 * `kcc`); `e.body` is `{ want, mover }`.
 *
 * Movement mode (`spec.sim.move`, D6): `'inline'` drives through the KCC immediately;
 * `'deferred'` stores `body.want` and the `body_move` system (phase `move`) applies it under
 * the LOD tier and the KCC budget (rail beyond it). Without a physics service (headless
 * tests) moves fall back to rail integration.
 */

export const GRAVITY = 9.81;
const SNAP_DOWN = -2;
const KNOCK_DECAY = 7;

const isNull = (svc) => !svc || svc.isNull === true;

export const createBody = (K, cfg = {}) => {
  const gravity = finite(cfg.gravity) ? cfg.gravity : GRAVITY;
  const physics = () => K.svc.physics;
  const deferred = K.spec?.sim?.move === 'deferred';
  const counts = { kcc: 0, rail: 0 };

  const attach = (e, { radius = 0.34, height = 1.95, mover = 'kcc' } = {}) => {
    e.velocity ??= { x: 0, z: 0 };
    e.knock ??= { x: 0, z: 0 };
    e.vy ??= 0;
    e.grounded ??= true;
    e.radius = radius;
    e.height = height;
    const p = e.position;
    const kcc = physics().addKinematicCapsule?.({
      position: [p.x, p.y, p.z],
      radius,
      height,
      data: e,
    });
    e.kcc = kcc || null;
    const prev = e.dispose;
    e.dispose = () => {
      release(e);
      prev?.call(e);
    };
    return { want: null, mover };
  };

  /** Removes the capsule (death, despawn); safe to call twice. */
  const release = (e) => {
    if (e?.kcc) physics().remove?.(e.kcc);
    if (e) e.kcc = null;
  };

  /** Rail mover: integrate, snap to ground, teleport the capsule (no sweep). */
  const rail = (e, vx, vz, dt) => {
    if (!(dt > 0)) return;
    const kd = Math.exp(-dt * KNOCK_DECAY);
    e.knock.x *= kd;
    e.knock.z *= kd;
    const x = e.position.x + (vx + e.knock.x) * dt;
    const z = e.position.z + (vz + e.knock.z) * dt;
    const y = groundAt(K, x, z);
    e.position.set(x, y, z);
    e.velocity.x = vx + e.knock.x;
    e.velocity.z = vz + e.knock.z;
    e.vy = 0;
    e.grounded = true;
    if (e.kcc) physics().teleport?.(e.kcc, [x, y, z]);
    counts.rail += 1;
  };

  /** Siege `moveActor` verbatim: KCC move with gravity, knock decay and fall recovery. */
  const move = (e, vx, vz, dt) => {
    if (isNull(physics())) return rail(e, vx, vz, dt);
    if (!e.kcc || dt <= 0) return;
    counts.kcc += 1;
    const kd = Math.exp(-dt * KNOCK_DECAY);
    e.knock.x *= kd;
    e.knock.z *= kd;
    e.vy = e.grounded ? SNAP_DOWN : Math.max(-30, e.vy - gravity * dt);
    const mx = (vx + e.knock.x) * dt;
    const mz = (vz + e.knock.z) * dt;
    const res = physics().moveCharacter(e.kcc, { x: mx, y: e.vy * dt, z: mz });
    const t = e.kcc.body.translation();
    e.position.set(t.x + res.moved.x, t.y + res.moved.y, t.z + res.moved.z);
    e.grounded = res.grounded;
    if (e.grounded) e.vy = 0;
    e.velocity.x = res.moved.x / dt;
    e.velocity.z = res.moved.z / dt;
    if (e.position.y < -60) {
      // Fell through: move the body back too so the collider keeps matching the unit.
      const gy = groundAt(K, e.position.x, e.position.z);
      physics().teleport(e.kcc, [e.position.x, gy + 0.05, e.position.z]);
      e.position.y = gy;
      e.prev.copy(e.position);
      e.vy = 0;
    }
  };

  const idle = (e, dt) => move(e, 0, 0, dt);

  const want = (e, vx, vz) => {
    const b = e.body ?? (e.body = { want: null, mover: 'kcc' });
    if (!b.want) b.want = { x: 0, z: 0 };
    b.want.x = vx;
    b.want.z = vz;
  };

  /** Inline: move now on `K.dt`; deferred: store the wish for the `move` phase. */
  const drive = (e, vx, vz) => (deferred ? want(e, vx, vz) : move(e, vx, vz, K.dt));

  const knock = (e, vx, vz) => {
    e.knock.x += vx;
    e.knock.z += vz;
  };

  const teleport = (e, p) => {
    const y = finite(p.y) ? p.y : groundAt(K, p.x, p.z);
    e.position.set(p.x, y, p.z);
    e.prev.copy(e.position);
    if (e.kcc) physics().teleport?.(e.kcc, [p.x, y, p.z]);
  };

  /** Neighbour visitor of `crowd: 'grid'`: same compat list (else faction), id order. */
  const gridCrowd = (e, visit) => {
    const list = e.unit?.spec?.list;
    K.grid.each(e.position, CROWD_QUERY, (o) => {
      if (list ? o.unit?.spec?.list !== list : o.faction !== e.faction) return;
      visit(o);
    });
  };

  const seek = (e, goal, speed, opts = {}) =>
    seekVel(e, goal, speed, opts.crowd === 'grid' ? { ...opts, crowd: gridCrowd } : opts);

  return {
    attach,
    release,
    drive,
    move,
    idle,
    rail,
    knock,
    teleport,
    seek,
    turnTo,
    face,
    gridCrowd,
    gravity,
    get deferred() {
      return deferred;
    },
    /** KCC and rail moves made this step (reset at the clock phase). */
    counts,
  };
};

/** Picks KCC or rail per wish under the budget: player, tier 0, tier 1 (rotating cursor). */
const applyDeferred = (K, list, state) => {
  const B = K.body;
  const dt = K.dt;
  const budget = K.lod?.budget?.() ?? Infinity;
  const tier = (e) => (e.body?.mover === 'rail' ? 2 : (K.lod?.tier?.(e) ?? 0));
  const groups = [[], [], []];
  const rail = [];
  for (const e of list) {
    if (!e.body?.want) continue;
    const t = tier(e);
    if (t >= 2) rail.push(e);
    else groups[e.isPlayer ? 0 : t + 1].push(e);
  }
  let left = budget - B.counts.kcc;
  const kcc = new Set();
  for (let g = 0; g < 3; g += 1) {
    const arr = groups[g];
    if (arr.length <= left) {
      for (const e of arr) kcc.add(e);
      left -= arr.length;
      continue;
    }
    const take = Math.max(0, left);
    if (take > 0) {
      const from = Math.max(
        0,
        arr.findIndex((e) => e.id > (state.cursor[g] ?? 0)),
      );
      for (let i = 0; i < take; i += 1) kcc.add(arr[(from + i) % arr.length]);
      state.cursor[g] = arr[(from + take - 1) % arr.length].id;
    }
    for (const e of arr) if (!kcc.has(e)) rail.push(e);
    left = 0;
  }
  for (const e of list) {
    const w = e.body?.want;
    if (!w) continue;
    if (kcc.has(e)) B.move(e, w.x, w.z, dt);
    else B.rail(e, w.x, w.z, dt);
    // A wish lasts one step: a unit that stops driving idles (gravity, knock decay).
    w.x = 0;
    w.z = 0;
  }
};

/** Kit module `body`. Component key `body` from archetype `body: { radius, height, mover }`. */
export default {
  id: 'body',
  needs: ['units'],
  install(K) {
    const api = createBody(K, K.T.hero?.gravity ? { gravity: K.T.hero.gravity } : {});
    K.arch.component('body', (k, e, spec) => api.attach(e, spec.body || {}));
    const state = { cursor: [] };
    K.systems.add({
      id: 'body_reset',
      phase: 'clock',
      order: 1,
      run: () => {
        api.counts.kcc = 0;
        api.counts.rail = 0;
      },
    });
    // One interpolation snapshot per step, before any brain moves (siege actorSystem).
    K.systems.add({
      id: 'body_prev',
      phase: 'brain',
      order: 19.5,
      run: (k) => {
        for (const e of k.store.with('body')) e.prev.copy(e.position);
      },
    });
    if (api.deferred) {
      K.systems.add({
        id: 'body_move',
        phase: 'move',
        needs: ['body'],
        run: (k, list) => applyDeferred(k, list, state),
      });
    }
    return api;
  },
};
