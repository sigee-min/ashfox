import * as THREE from 'three';
import { createMachine } from './machine.js';
import { createRng } from './rng.js';
import { LAYER } from './physics.js';

/**
 * Director camera for the start-menu backdrop and death spectating. The game emits
 * `interest` events ({ position, weight, kind, entity?, ttl }); the director keeps a
 * decaying interest book, picks shots with a small FSM and moves its camera on critically
 * damped springs (hard cuts between shots), collision-checked against the level.
 */

const SHOT_KINDS = ['establish', 'track', 'orbit', 'impact', 'overview'];
const WIDE_KINDS = new Set(['establish', 'overview']);
const IMPACT_KINDS = new Set(['explosion', 'blast', 'burst', 'impact', 'breach', 'detonation']);
const NON_ACTOR_TAGS = ['structure', 'static', 'prop', 'projectile', 'corpse', 'debris', 'wall'];
const MIN_HOLD = 2.5;
const INTERRUPT_WEIGHT = 0.8;
const MAX_INTERESTS = 32;
const MERGE_DIST = 5;
const FLOOR_CLEARANCE = 1.2;
const PULL_MARGIN = 0.6;
const TAU = Math.PI * 2;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const smooth01 = (u) => clamp(u, 0, 1) ** 2 * (3 - 2 * clamp(u, 0, 1));
const wrapAngle = (a) => {
  let x = (a + Math.PI) % TAU;
  if (x < 0) x += TAU;
  return x - Math.PI;
};
const toVec = (src, out) => {
  if (!src) return null;
  if (typeof src.x === 'number') return out.set(src.x, src.y ?? 0, src.z ?? 0);
  if (typeof src[0] === 'number') return out.set(src[0], src[1] ?? 0, src[2] ?? 0);
  return null;
};

// ---- entity adapters (read-only) ------------------------------------------------------

const isAlive = (e) => Boolean(e) && e.alive !== false && e.dead !== true;

const entityPosition = (e, out) => {
  if (!e) return null;
  if (toVec(e.position ?? e.pos, out)) return out;
  const obj = e.object ?? e.rig?.object ?? e.mesh;
  if (obj?.position) return out.copy(obj.position);
  const t = e.body?.translation?.();
  return t ? out.set(t.x, t.y, t.z) : null;
};

const entityYaw = (e) => {
  if (typeof e?.yaw === 'number') return e.yaw;
  const obj = e?.object ?? e?.rig?.object ?? e?.mesh;
  return obj?.rotation ? obj.rotation.y : null;
};

const isActor = (e) => {
  if (!isAlive(e)) return false;
  if (e.faction || e.tags?.has?.('agent') || e.tags?.has?.('unit')) return true;
  return !NON_ACTOR_TAGS.some((tag) => e.tags?.has?.(tag) || e.kind === tag);
};

// ---- critically damped spring (implicit, stable for any dt) ----------------------------

const createSpring = () => {
  const x = new THREE.Vector3();
  const v = new THREE.Vector3();
  const axis = (k, target, omega, dt) => {
    const f = 1 + 2 * dt * omega;
    const hoo = dt * omega * omega;
    const det = 1 / (f + dt * hoo);
    const nx = (f * x[k] + dt * v[k] + dt * hoo * target[k]) * det;
    v[k] = (v[k] + hoo * (target[k] - x[k])) * det;
    x[k] = nx;
  };
  return {
    x,
    step(target, omega, dt) {
      for (const k of 'xyz') axis(k, target, omega, dt);
    },
    snap(target) {
      x.copy(target);
      v.set(0, 0, 0);
    },
  };
};

// ---- interest book -----------------------------------------------------------------------

const createInterestBook = () => {
  const list = [];
  const tmp = new THREE.Vector3();
  const effective = (it) => it.weight * (1 - it.age / it.ttl);
  return {
    list,
    effective,
    add(payload = {}) {
      const position = new THREE.Vector3();
      const entity = payload.entity ?? null;
      if (!toVec(payload.position, position) && !entityPosition(entity, position)) return null;
      const weight = clamp(Number(payload.weight ?? 0.5) || 0, 0, 1);
      const kind = String(payload.kind ?? 'generic');
      const ttl = Math.max(0.2, Number(payload.ttl ?? 3) || 3);
      const same = list.find(
        (it) => it.kind === kind && it.position.distanceTo(position) < MERGE_DIST,
      );
      if (same) {
        same.position.copy(position);
        same.weight = Math.max(effective(same), weight);
        same.age = 0;
        same.ttl = Math.max(same.ttl, ttl);
        same.entity = entity ?? same.entity;
        return same;
      }
      const it = { position, weight, kind, entity, ttl, age: 0 };
      list.push(it);
      if (list.length > MAX_INTERESTS) {
        list.sort((a, b) => effective(b) - effective(a));
        list.length = MAX_INTERESTS;
      }
      return it;
    },
    decay(dt) {
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const it = list[i];
        it.age += dt;
        if (it.entity && isAlive(it.entity) && entityPosition(it.entity, tmp)) {
          it.position.lerp(tmp, 1 - Math.exp(-dt * 4));
        }
        if (it.age >= it.ttl) list.splice(i, 1);
      }
    },
    top() {
      let best = null;
      for (const it of list) if (effective(it) > (best ? effective(best) : 0)) best = it;
      return best;
    },
  };
};

// ---- world probes: ground, occlusion, vantage choice --------------------------------------

const createProbes = ({ sampleHeight, physics, homePoint }) => {
  const dir = new THREE.Vector3();
  const probe = new THREE.Vector3();
  const ground = (x, z) => {
    const h = sampleHeight?.(x, z);
    if (typeof h === 'number' && Number.isFinite(h)) return h;
    const g = physics?.groundHeight?.(x, z);
    return typeof g === 'number' && Number.isFinite(g) ? g : homePoint.y;
  };
  const terrainBlocked = (from, to) => {
    for (let k = 1; k < 14; k += 1) {
      const u = k / 16;
      const h = sampleHeight?.(from.x + (to.x - from.x) * u, from.z + (to.z - from.z) * u);
      if (typeof h === 'number' && from.y + (to.y - from.y) * u < h + 0.6) return true;
    }
    return false;
  };
  /** Distance along look→camera to the first structure hit, or null when clear. */
  const structureHit = (look, pos) => {
    if (!physics?.raycast) return null;
    dir.subVectors(pos, look);
    const dist = dir.length();
    if (dist < 1e-3) return null;
    dir.divideScalar(dist);
    const hit = physics.raycast(look.toArray(), dir.toArray(), dist, { mask: LAYER.STATIC });
    return hit ? hit.dist : null;
  };
  const pullIn = (pos, look, hitDist) => {
    dir.subVectors(pos, look).normalize();
    pos.copy(look).addScaledVector(dir, Math.max(1.2, hitDist - PULL_MARGIN));
    pos.y = Math.max(pos.y, ground(pos.x, pos.z) + FLOOR_CLEARANCE);
    return pos;
  };
  /** Lift above terrain, crane over walls, and pull in towards the subject as a last resort. */
  const resolve = (pos, look) => {
    pos.y = Math.max(pos.y, ground(pos.x, pos.z) + FLOOR_CLEARANCE);
    for (let i = 0; i < 10 && terrainBlocked(pos, look); i += 1) pos.y += 1.2;
    const full = pos.distanceTo(look);
    for (let i = 0; i < 4; i += 1) {
      const d = structureHit(look, pos);
      if (d === null) return pos;
      if (d > full * 0.55) break;
      pos.y += 2.5;
    }
    const d = structureHit(look, pos);
    return d === null ? pos : pullIn(pos, look, d);
  };
  /** Scores 12 ring vantages around `look`; returns the clearest angle closest to `prefer`. */
  const chooseAngle = (look, radius, height, prefer) => {
    let best = prefer;
    let bestScore = -Infinity;
    for (let i = 0; i < 12; i += 1) {
      const a = prefer + (i * TAU) / 12;
      probe.set(look.x + Math.sin(a) * radius, 0, look.z + Math.cos(a) * radius);
      probe.y = Math.max(look.y + height, ground(probe.x, probe.z) + FLOOR_CLEARANCE);
      let score = -Math.abs(wrapAngle(a - prefer)) * 0.35;
      if (structureHit(look, probe) === null) score += 2;
      if (!terrainBlocked(probe, look)) score += 1;
      score -= Math.max(0, probe.y - (look.y + height)) * 0.08;
      if (score > bestScore) [best, bestScore] = [a, score];
    }
    return best;
  };
  return { ground, structureHit, pullIn, resolve, chooseAngle };
};

// ---- cast: who is on the field ------------------------------------------------------------

const createCast = (game, book, homePoint) => {
  const tmp = new THREE.Vector3();
  const sum = new THREE.Vector3();
  const centroid = { point: new THREE.Vector3(), spread: 20, count: 0 };
  const actors = function* () {
    for (const e of game?.entities ?? []) {
      if (isActor(e) && entityPosition(e, tmp) && Number.isFinite(tmp.x + tmp.y + tmp.z)) {
        yield e;
      }
    }
  };
  const update = () => {
    sum.set(0, 0, 0);
    let n = 0;
    for (const e of actors()) {
      sum.add(entityPosition(e, tmp));
      n += 1;
    }
    if (n === 0) {
      const top = book.top();
      centroid.point.copy(top ? top.position : homePoint);
      centroid.spread = 20;
      centroid.count = 0;
      return centroid;
    }
    sum.divideScalar(n);
    let spread = 0;
    for (const e of actors()) spread += entityPosition(e, tmp).distanceTo(sum);
    centroid.point.copy(sum);
    centroid.spread = clamp((spread / n) * 1.6, 8, 60);
    centroid.count = n;
    return centroid;
  };
  const nearest = (point, maxDist) => {
    let best = null;
    let bestD = maxDist;
    for (const e of actors()) {
      const d = entityPosition(e, tmp).distanceTo(point);
      if (d < bestD) [best, bestD] = [e, d];
    }
    return best;
  };
  return { centroid, update, nearest };
};

// ---- shot recipes -------------------------------------------------------------------------

/** Ring shots: radius/height around a centre; crane/push are end-of-shot multipliers. */
const RING_RECIPES = {
  establish: (c, rng) => ({
    radius: clamp(c.spread * 1.5 + 34, 46, 92) * rng.range(0.95, 1.1),
    height: rng.range(30, 38),
    spin: rng.spread(0.06),
    fov: 42,
    spring: [1.1, 1.5],
    lookUp: 2,
    crane: rng.range(0.55, 0.7),
    push: 0.8,
    dur: rng.range(5.5, 8),
  }),
  overview: (c, rng) => ({
    radius: clamp(c.spread * 0.8 + 18, 24, 48),
    height: rng.range(46, 56),
    spin: rng.spread(0.05),
    fov: 46,
    spring: [0.9, 1.3],
    lookUp: 0,
    crane: 1,
    push: 1,
    dur: rng.range(5, 7.5),
  }),
  orbit: (c, rng) => ({
    radius: rng.range(13, 19),
    height: rng.range(5, 8),
    spin: (rng.chance(0.5) ? 1 : -1) * THREE.MathUtils.degToRad(rng.range(7, 11)),
    fov: 40,
    spring: [1.8, 2.4],
    lookUp: 1.2,
    crane: 1,
    push: 0.92,
    dur: rng.range(5, 8),
  }),
  // Low, wide and slightly upward: the blast plume towers over the lens.
  impact: (c, rng, focus) => ({
    radius: rng.range(12, 17),
    height: rng.range(1.5, 2.1),
    spin: rng.spread(0.05),
    fov: 54,
    spring: [2.6, 3.6],
    lookUp: rng.range(2.6, 3.6),
    crane: 1,
    push: 0.86,
    shake: 0.12 + 0.28 * (focus?.weight ?? 1),
    dur: rng.range(3.5, 5),
  }),
};

const setupShot = (kind, focus, { rng, cast, probes, preferAngle }) => {
  const c = cast.update();
  const at = focus?.position ?? c.point;
  if (kind === 'track') {
    const entity = isAlive(focus?.entity) ? focus.entity : cast.nearest(at, 14);
    return {
      kind,
      entity,
      center: at.clone(),
      last: at.clone(),
      vel: new THREE.Vector3(),
      heading: entityYaw(entity) ?? rng.range(-Math.PI, Math.PI),
      back: rng.range(5, 6.5),
      side: (rng.chance(0.5) ? 1 : -1) * rng.range(1.1, 1.6),
      up: rng.range(2.2, 2.8),
      fov: 46,
      spring: [3.4, 4.6],
      dur: rng.range(4.5, 8),
    };
  }
  const recipe = RING_RECIPES[kind](c, rng, focus);
  const center = (WIDE_KINDS.has(kind) ? c.point : at).clone();
  let prefer = preferAngle(center);
  if (kind === 'impact') {
    // Side-on to the battle axis so the blast reads against the opposing line.
    const away = Math.atan2(at.x - c.point.x, at.z - c.point.z);
    prefer = away + (rng.chance(0.5) ? 1 : -1) * Math.PI * 0.5;
  }
  const angle = probes.chooseAngle(center, recipe.radius, recipe.height, prefer);
  const entity = kind === 'orbit' && isAlive(focus?.entity) ? focus.entity : null;
  return { kind, center, angle, entity, ...recipe };
};

// ---- per-frame framing -------------------------------------------------------------------

const frameRing = (s, dt, time, follow, out, ground) => {
  if (follow) s.center.lerp(follow, 1 - Math.exp(-dt * 0.8));
  const u = smooth01(time / s.dur);
  const radius = s.radius * (1 + (s.push - 1) * u);
  const height = s.height * (1 + (s.crane - 1) * u);
  const a = s.angle + s.spin * time;
  const base = s.kind === 'impact' ? ground(s.center.x, s.center.z) : s.center.y;
  out.pos.set(s.center.x + Math.sin(a) * radius, base + height, s.center.z + Math.cos(a) * radius);
  out.look.set(s.center.x, s.center.y + s.lookUp, s.center.z);
};

const trackHeading = (s, e, target) => {
  if (target && target.distanceTo(s.center) < 25) {
    return Math.atan2(target.x - s.center.x, target.z - s.center.z);
  }
  if (s.vel.x * s.vel.x + s.vel.z * s.vel.z > 0.36) return Math.atan2(s.vel.x, s.vel.z);
  const yaw = isAlive(e) ? entityYaw(e) : null;
  // Ashfox models face -Z, so a yaw's forward is (-sin, -cos).
  return yaw === null ? s.heading : Math.atan2(-Math.sin(yaw), -Math.cos(yaw));
};

const scratch = { p: new THREE.Vector3(), v: new THREE.Vector3(), t: new THREE.Vector3() };

/** Over-the-shoulder follow; becomes a two-shot when the subject has a live target. */
const frameTrack = (s, dt, out) => {
  const e = s.entity;
  if (isAlive(e) && entityPosition(e, scratch.p)) {
    if (dt > 0) {
      scratch.v.subVectors(scratch.p, s.last).divideScalar(dt);
      if (scratch.v.lengthSq() < 400) s.vel.lerp(scratch.v, 1 - Math.exp(-dt * 3));
    }
    s.last.copy(scratch.p);
    s.center.lerp(scratch.p, 1 - Math.exp(-dt * 10));
  }
  const live = isAlive(e) && isAlive(e.target) ? entityPosition(e.target, scratch.t) : null;
  const target = live && live.distanceTo(s.center) < 25 ? live : null;
  s.heading += wrapAngle(trackHeading(s, e, target) - s.heading) * (1 - Math.exp(-dt * 2.2));
  const fx = Math.sin(s.heading);
  const fz = Math.cos(s.heading);
  const p = s.center;
  out.pos.set(p.x - fx * s.back - fz * s.side, p.y + s.up, p.z - fz * s.back + fx * s.side);
  if (target) {
    out.look.copy(p).lerp(target, 0.45);
    out.look.y += 1.3;
  } else {
    out.look.set(p.x + fx * 7, p.y + 1.4, p.z + fz * 7);
  }
};

// ---- director -----------------------------------------------------------------------------

const weightedPick = (rng, options) => {
  const total = options.reduce((acc, o) => acc + o.w, 0);
  let r = rng.next() * total;
  for (const o of options) {
    r -= o.w;
    if (r <= 0) return o;
  }
  return options[options.length - 1];
};

/** Shot choice policy over the interest book (pure apart from the rng draws). */
const chooseNext = (env, shot, counts) => {
  const { book, rng, cast } = env;
  const top = book.top();
  const wide = () => {
    if (shot?.kind === 'establish') return 'overview';
    if (shot?.kind === 'overview') return 'establish';
    return rng.chance(0.65) ? 'establish' : 'overview';
  };
  if (counts.shots === 0) return { kind: 'establish', focus: top };
  if (!top || book.effective(top) < 0.12 || counts.sinceWide >= 3) {
    return { kind: wide(), focus: top };
  }
  if (IMPACT_KINDS.has(top.kind) && top.age < 1.5 && shot?.kind !== 'impact') {
    return { kind: 'impact', focus: top };
  }
  const subject = isAlive(top.entity) ? top.entity : cast.nearest(top.position, 12);
  const options = [{ kind: wide(), w: 0.18 }];
  if (subject && !(shot?.kind === 'track' && shot.entity === subject)) {
    options.push({ kind: 'track', w: 0.48 });
  }
  if (shot?.kind !== 'orbit') options.push({ kind: 'orbit', w: 0.34 });
  const { kind } = weightedPick(rng, options);
  return { kind, focus: { ...top, entity: subject ?? top.entity } };
};

const createLens = (camera, probes) => {
  const posSpring = createSpring();
  const lookSpring = createSpring();
  const out = new THREE.Vector3();
  let fov = camera?.fov ?? 50;
  return (shot, desired, dt, time, cut) => {
    probes.resolve(desired.pos, desired.look);
    const [wPos, wLook] = shot.spring ?? [2, 3];
    if (cut || dt <= 0) {
      posSpring.snap(desired.pos);
      lookSpring.snap(desired.look);
      fov = shot.fov;
    } else {
      posSpring.step(desired.pos, wPos, dt);
      lookSpring.step(desired.look, wLook, dt);
      fov += (shot.fov - fov) * (1 - Math.exp(-dt * 2));
    }
    out.copy(posSpring.x);
    if (shot.shake) {
      const amp = shot.shake * Math.exp(-time * 2.6);
      out.x += amp * Math.sin(time * 31.7);
      out.y += amp * 0.6 * Math.sin(time * 23.3 + 1.1);
      out.z += amp * Math.sin(time * 27.9 + 2.3);
    }
    out.y = Math.max(out.y, probes.ground(out.x, out.z) + FLOOR_CLEARANCE);
    const blocked = probes.structureHit(lookSpring.x, out);
    if (blocked !== null) posSpring.snap(probes.pullIn(out, lookSpring.x, blocked));
    if (!Number.isFinite(out.x + out.y + out.z)) return;
    camera.position.copy(out);
    camera.lookAt(lookSpring.x);
    if (Math.abs(camera.fov - fov) > 1e-3) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }
    camera.updateMatrixWorld();
  };
};

/**
 * `{ camera, game, sampleHeight?(x,z), physics?, home?:[x,y,z], seed? }`. The seed drives
 * shot choice only and is kept apart from the game RNG.
 */
export const createDirector = ({ camera, game, sampleHeight, physics, home, seed = 7919 }) => {
  const homePoint = toVec(home, new THREE.Vector3()) ?? new THREE.Vector3();
  const book = createInterestBook();
  const probes = createProbes({ sampleHeight, physics, homePoint });
  const cast = createCast(game, book, homePoint);
  const rng = createRng(seed >>> 0);
  const lens = createLens(camera, probes);
  const desired = { pos: new THREE.Vector3(), look: new THREE.Vector3() };
  const counts = { shots: 0, sinceWide: 0 };
  const ctx = { shotTime: 0, shot: null, cut: true };
  let mode = 'director';
  let pending = null;

  const preferAngle = (center) =>
    ctx.cut || !camera
      ? rng.range(-Math.PI, Math.PI)
      : Math.atan2(camera.position.x - center.x, camera.position.z - center.z);
  const env = { book, rng, cast, probes, preferAngle };

  const shotState = (kind) => ({
    update: (c, dt) => {
      const s = c.shot;
      if (!s) return;
      if (kind === 'track') return frameTrack(s, dt, desired);
      const follow = WIDE_KINDS.has(kind)
        ? cast.update().point
        : isAlive(s.entity)
          ? entityPosition(s.entity, scratch.p)
          : null;
      frameRing(s, dt, c.shotTime, follow, desired, probes.ground);
    },
  });
  const states = { idle: {} };
  for (const kind of SHOT_KINDS) states[kind] = shotState(kind);
  const machine = createMachine({ id: 'director', initial: 'idle', states }, ctx);

  const beginShot = (kind, focus = null) => {
    ctx.shot = setupShot(kind, focus, env);
    ctx.shotTime = 0;
    ctx.cut = true;
    counts.shots += 1;
    counts.sinceWide = WIDE_KINDS.has(kind) ? 0 : counts.sinceWide + 1;
    machine.go(kind, focus);
  };

  const maybeCut = () => {
    const shot = ctx.shot;
    if (pending && pending.age > 2) pending = null;
    if (pending && ctx.shotTime >= MIN_HOLD) {
      const it = pending;
      pending = null;
      const near = shot?.kind === 'impact' && shot.center.distanceTo(it.position) < 8;
      if (!near) {
        const kind = IMPACT_KINDS.has(it.kind) || !isAlive(it.entity) ? 'impact' : 'track';
        return beginShot(kind, it);
      }
    }
    const lost = shot?.kind === 'track' && !isAlive(shot.entity) && ctx.shotTime > MIN_HOLD + 1;
    if (!shot || ctx.shotTime >= shot.dur || lost) {
      const next = chooseNext(env, shot, counts);
      beginShot(next.kind, next.focus);
    }
  };

  const offInterest =
    game?.on?.('interest', (payload) => {
      const it = book.add(payload);
      if (it && (Number(payload?.weight) || 0) >= INTERRUPT_WEIGHT) pending = it;
    }) ?? null;

  return {
    camera,
    get mode() {
      return mode;
    },
    setMode(next) {
      const m = next === 'free' ? 'free' : 'director';
      if (m === mode) return mode;
      mode = m;
      pending = null;
      if (mode === 'director' && counts.shots > 0) {
        const n = chooseNext(env, ctx.shot, counts);
        beginShot(n.kind, n.focus);
      }
      return mode;
    },
    /** Hard cut to a shot now (start-menu establish, orbit over the fallen player). */
    cut(kind, focus = {}) {
      const k = SHOT_KINDS.includes(kind) ? kind : 'establish';
      const it = book.add({ weight: 1, ttl: 8, kind: 'focus', ...focus });
      mode = 'director';
      pending = null;
      beginShot(k, it);
      return k;
    },
    update(frameDt) {
      const dt = clamp(Number(frameDt) || 0, 0, 0.1);
      book.decay(dt);
      if (mode !== 'director' || !camera) return false;
      maybeCut();
      ctx.shotTime += dt;
      machine.update(dt);
      lens(ctx.shot, desired, dt, ctx.shotTime, ctx.cut);
      ctx.cut = false;
      return true;
    },
    resize(w, h) {
      if (!camera) return;
      camera.aspect = Math.max(1, w) / Math.max(1, h);
      camera.updateProjectionMatrix();
    },
    getState: () => ({
      mode,
      shot: ctx.shot?.kind ?? null,
      shotTime: ctx.shotTime,
      shotDuration: ctx.shot?.dur ?? 0,
      subject: ctx.shot?.entity?.id ?? null,
      interests: book.list.length,
      shots: counts.shots,
      history: [...(machine.history || [])],
    }),
    dispose() {
      offInterest?.();
      book.list.length = 0;
      ctx.shot = null;
    },
  };
};
