import * as THREE from 'three';
import { LAYER } from '../../platform/physics.js';
import { vec3, vfxYaw } from '../util/math.js';
import { aimShot, gravityOf, solveStraight } from './ballistic.js';
import { SHOTS_SCHEMA, segCapsule } from './shotdefs.js';

/**
 * Kit module `shots` (contract §6.2): projectiles from the `T.shots` kinds table.
 * - `mode: 'body'`: siege `createShot` verbatim, a dynamic CCD ball with contact events that
 *   bursts on its first contact (unless `contact: false`) or at the end of its life / fuse.
 * - `mode: 'ray'`: no Rapier body; each step it integrates, raycasts TERRAIN|STATIC along the
 *   segment and tests the capsules of the owner's foes near the segment (grid); a hit deals
 *   `damage` (+ `status`) and plays `impact`.
 * Live `'body'` shots are capped (`perf.shotsBody`, default 24): the oldest detonates early.
 * Emits `shot:fire { shot, owner }` and `shot:burst { shot, at }`.
 */

const HITS = LAYER.TERRAIN | LAYER.STATIC | LAYER.CHARACTER;
const BODY_CAP = 24;

let bombMesh = null;
const bombVisual = () => {
  if (!bombMesh) {
    bombMesh = {
      geometry: new THREE.CylinderGeometry(0.09, 0.09, 0.34, 8),
      material: new THREE.MeshStandardMaterial({ color: 0x3a3430, roughness: 0.6 }),
    };
  }
  return new THREE.Mesh(bombMesh.geometry, bombMesh.material);
};

const toArr3 = (p) => (Array.isArray(p) ? p : [p.x, p.y ?? 0, p.z]);
/** Flattens `cand | [cand]` into a list of candidate entries (a string list is one cand). */
const fxList = (v) => {
  if (v == null) return [];
  if (Array.isArray(v) && v.some(Array.isArray)) return v;
  return [v];
};

export const createShots = (K, table = {}) => {
  const T = table || {};
  const { game } = K;
  const physics = () => K.svc.physics;
  const graphics = () => K.svc.graphics;
  const cap = K.spec?.perf?.shotsBody ?? BODY_CAP;

  const playFx = (entry, p, extra = {}) => {
    if (!entry) return;
    for (const id of fxList(entry.vfx)) K.fx?.vfx(id, p, { scale: entry.scale ?? 1, ...extra });
    if (entry.smoke?.vfx) {
      K.fx?.loop(entry.smoke.vfx, p, entry.smoke.secs ?? 4, { scale: entry.smoke.scale ?? 1 });
    }
    if (entry.sfx) {
      K.fx?.sound(entry.sfx, p, {
        gain: entry.gain ?? 0.6,
        rate: entry.rate ?? 1,
        minGap: entry.minGap ?? 0.05,
      });
    }
  };

  /** Burst at the shot position: blast, fx, smoke, sound, shake, interest (siege order). */
  const burst = (e) => {
    const spec = e.shot.spec;
    const b = spec.burst;
    const p = e.position;
    if (b) {
      if (b.radius > 0) {
        K.combat?.blast([p.x, p.y + (b.lift ?? 0), p.z], {
          radius: b.radius,
          damage: b.damage ?? 0,
          from: e.owner,
          factions: b.factions,
          propDamage: b.propDamage ?? 0,
          impulse: b.impulse ?? 6,
          falloff: b.falloff ?? 0.35,
          status: spec.status ?? null,
          ability: e.ability ?? null,
        });
      }
      playFx(b, p);
      if (b.shake) {
        const pl = K.units?.player;
        const near = pl && !pl.dead ? pl.position.distanceTo(p) : 99;
        if (near < 18) K.feel?.shake?.(Math.max(0.15, 0.7 - near / 30));
      }
      if (b.interest) {
        const it = b.interest;
        K.fx?.interest(it.kind ?? 'explosion', p, it.w ?? 1, null, it.ttl ?? 4);
      }
    }
    K.emit('shot:burst', { shot: e, at: { x: p.x, y: p.y, z: p.z } });
  };

  const detonate = (e) => {
    if (e.burst) return;
    e.burst = true;
    burst(e);
    game.despawn(e);
  };

  const liveBody = () => K.store.with('shot').filter((s) => s.shot.mode !== 'ray' && !s.burst);

  const makeEntity = (id, spec, owner, from, vel, life, contact, object) => {
    const tag = spec.tag ?? id;
    const e = {
      kind: tag,
      tags: new Set(['projectile', tag]),
      owner,
      position: vec3(...from),
      prev: vec3(...from),
      velocity: { x: vel[0], z: vel[2] },
      age: 0,
      life,
      burst: false,
      object,
      handle: null,
      trail: null,
      onCollision(other, started) {
        if (!started || e.burst || !contact) return;
        if (other?.data === owner) return;
        e.detonate();
      },
      detonate: () => detonate(e),
      render(alpha) {
        if (!object) return;
        object.position.lerpVectors(e.prev, e.position, alpha);
        const v = e.vel3 || [0, 0, 1];
        object.rotation.set(
          -Math.atan2(v[1], Math.hypot(v[0], v[2])),
          vfxYaw(v[0], v[2]),
          0,
          'YXZ',
        );
        if (e.trail?.object) e.trail.object.rotation.copy(object.rotation);
      },
      dispose() {
        physics().remove?.(e.handle);
        e.handle = null;
        e.trail?.stop?.();
        if (object) graphics().remove?.(object);
      },
    };
    return e;
  };

  const register = (e, spec, mode) => {
    game.spawn(e);
    K.store.add(e, 'shot', { mode, spec, kind: e.kind });
    K.store.attach(e);
  };

  const fireBody = (id, spec, owner, from, vel, opts) => {
    const old = liveBody();
    if (old.length >= cap) old[0].detonate();
    const object = spec.mesh === 'bomb' ? bombVisual() : new THREE.Group();
    if (spec.mesh !== 'bomb') object.name = `game_${id}`;
    const life = spec.fuse != null ? (opts.fuse ?? spec.fuse) : (opts.life ?? spec.life ?? 4);
    const e = makeEntity(
      id,
      spec,
      owner,
      from,
      vel,
      life,
      opts.contact ?? spec.contact ?? true,
      object,
    );
    graphics().add?.(object);
    e.handle =
      physics().addDynamicBody?.({
        position: from,
        shape: { type: 'ball', r: spec.radius ?? 0.15 },
        density: spec.density ?? 4,
        layer: LAYER.PROJECTILE,
        collidesWith: HITS,
        ccd: true,
        linvel: vel,
        data: e,
        events: true,
        linearDamping: 0,
        angularDamping: 0.5,
        restitution: 0.2,
      }) ?? null;
    register(e, spec, 'body');
    return e;
  };

  const fireRay = (id, spec, owner, from, vel, opts) => {
    const object = new THREE.Group();
    object.name = `game_${id}`;
    const e = makeEntity(id, spec, owner, from, vel, opts.life ?? spec.life ?? 3, false, object);
    e.vel3 = [...vel];
    graphics().add?.(object);
    register(e, spec, 'ray');
    return e;
  };

  /** Resolves `vel | { target, lead, high, over, aimY, at }` into a velocity array. */
  const velocityOf = (spec, owner, from, aim) => {
    if (Array.isArray(aim)) return aim;
    const speed = aim.speed ?? spec.speed ?? 20;
    const g = gravityOf(spec);
    const target = aim.target ?? null;
    const point = aim.at ? toArr3(aim.at) : null;
    if (g === 0) {
      const to =
        point ??
        (target
          ? [target.position.x, target.position.y + (aim.aimY ?? 1.1), target.position.z]
          : null);
      return to ? (solveStraight(from, to, speed)?.v ?? null) : null;
    }
    if (target) {
      const barrier = aim.over ? (K.portals?.get?.(aim.over) ?? null) : null;
      const sol = aimShot(from, target, {
        speed,
        g,
        aimY: aim.aimY ?? 1.1,
        high: aim.high ?? spec.high ?? false,
        barrier,
        shooterPos: owner?.position ?? null,
        wallTop: aim.wallTop,
      });
      return sol?.v ?? null;
    }
    return null;
  };

  /** Fires shot kind `id` from `from` with a velocity array or an aim object. */
  const fire = (id, owner, from, aim = {}, opts = {}) => {
    const spec = T[id];
    if (!spec) throw new Error(`shots.fire: unknown shot kind ${id}`);
    const f = toArr3(from);
    const vel = velocityOf(spec, owner, f, aim);
    if (!vel) return null;
    const e =
      spec.mode === 'ray'
        ? fireRay(id, spec, owner, f, vel, opts)
        : fireBody(id, spec, owner, f, vel, opts);
    if (opts.ability) e.ability = opts.ability;
    const trail = spec.trail;
    if (trail?.vfx) {
      const tid = Array.isArray(trail.vfx)
        ? trail.vfx.find((x) => K.svc.assets?.has?.('vfx', x))
        : trail.vfx;
      if (tid) {
        e.trail = graphics().spawnVfx?.(tid, {
          position: f,
          yaw: vfxYaw(vel[0], vel[2]),
          loop: trail.loop ?? true,
          follow: e.object,
        });
      }
    }
    K.emit('shot:fire', { shot: e, owner });
    return e;
  };

  const syncBody = (e, dt) => {
    const t = e.handle.body.translation();
    const v = e.handle.body.linvel();
    e.prev.copy(e.position);
    e.position.set(t.x, t.y, t.z);
    e.vel3 = [v.x, v.y, v.z];
    e.velocity.x = v.x;
    e.velocity.z = v.z;
    e.age += dt;
    if (e.age >= e.life || t.y < -40) e.detonate();
  };

  const rayHit = (e, a, b) => {
    const spec = e.shot.spec;
    const r = spec.radius ?? 0.1;
    let best = null;
    const mid = { x: (a[0] + b[0]) / 2, z: (a[2] + b[2]) / 2 };
    const half = Math.hypot(b[0] - a[0], b[2] - a[2]) / 2 + 2.5;
    const own = e.owner;
    K.grid.each(mid, half, (u) => {
      if (u === own || u.dead || u.alive === false) return;
      if (own && K.factions && !K.factions.isFoe(own, u)) return;
      const p = u.position;
      const hit = segCapsule(a, b, p, u.height ?? 1.8, (u.radius ?? 0.3) + r);
      if (hit !== null && (!best || hit < best.t)) best = { t: hit, u };
    });
    return best;
  };

  const stepRay = (e, dt) => {
    const spec = e.shot.spec;
    const g = gravityOf(spec);
    const v = e.vel3;
    const a = [e.position.x, e.position.y, e.position.z];
    v[1] -= g * dt;
    const b = [a[0] + v[0] * dt, a[1] + v[1] * dt, a[2] + v[2] * dt];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const wall =
      len > 1e-6
        ? physics().raycast?.(a, [b[0] - a[0], b[1] - a[1], b[2] - a[2]], len, {
            mask: LAYER.TERRAIN | LAYER.STATIC,
          })
        : null;
    const unit = rayHit(e, a, b);
    const wallT = wall ? wall.dist / len : Infinity;
    e.prev.copy(e.position);
    e.age += dt;
    if (unit && unit.t <= wallT) {
      const t = unit.t;
      e.position.set(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t);
      strike(e, unit.u);
      return;
    }
    if (wall) {
      e.position.set(...wall.point);
      playFx(spec.impact, e.position);
      return detonate(e);
    }
    e.position.set(...b);
    e.velocity.x = v[0];
    e.velocity.z = v[2];
    if (e.age >= e.life || b[1] < -40) detonate(e);
  };

  const strike = (e, u) => {
    const spec = e.shot.spec;
    const own = e.owner;
    let dmg = spec.damage ?? 0;
    if (own && K.combat?.outgoing) dmg = K.combat.outgoing(own, u, dmg);
    const info = { from: own ?? { position: e.position }, kind: spec.kind ?? 'pierce' };
    info.knock = spec.knock ?? 1;
    if (e.ability) info.ability = e.ability;
    if (dmg > 0) K.health?.hurt(u, dmg, info);
    if (spec.status?.id && !u.dead)
      K.status?.apply(u, spec.status.id, { dur: spec.status.dur, src: own });
    playFx(spec.impact, u.position, { lift: 1.1 });
    K.emit('shot:hit', { shot: e, e: u });
    detonate(e);
  };

  const step = (dt) => {
    for (const e of K.store.with('shot')) {
      if (!e.alive || e.burst) continue;
      if (e.shot.mode === 'ray') stepRay(e, dt);
      else if (e.handle) syncBody(e, dt);
    }
  };

  const frame = (alpha) => {
    for (const e of K.store.with('shot')) if (e.alive) e.render(alpha);
  };

  return { fire, detonate, step, frame, table: T, live: () => K.store.with('shot').slice() };
};

/** Kit module `shots`. Table `shots` (§6.2 kinds). */
export default {
  id: 'shots',
  needs: ['units', 'factions', 'health', 'combat'],
  tables: ['shots'],
  schema: { shots: SHOTS_SCHEMA },
  install(K, table) {
    const api = createShots(K, table);
    K.systems.add({
      id: 'kit_shots',
      phase: 'shots',
      run: (k, list, dt) => api.step(dt),
      frame: (k, list, frameDt, alpha) => api.frame(alpha),
    });
    return api;
  },
};
