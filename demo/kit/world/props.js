import * as THREE from 'three';
import { LAYER } from '../../platform/physics.js';
import { createRig } from '../../platform/actors.js';
import { groundAt } from './layout.js';
import { any, map } from '../schema.js';

/**
 * Kit module `props` (contract §6.2), siege defences generalised:
 * - `staticProp(model, { x, z, yaw, scale, half, kind, tags, vfx })`: a rig on the ground
 *   with an optional static box collider (siege `staticProp` verbatim).
 * - `destructible(spec)`: a static prop with hit points. Damage tilts it; at half health it
 *   raises interest; at zero it breaks: the collider goes, `debris.count` stakes burst out
 *   (thrown away from `blastAt`, else falling along `debris.fall`), attached props topple
 *   (siege ladders), a `portal` adds an opening to its barrier, `fx` plays, `prop:broken`
 *   is emitted and the prop despawns. Rng draws (stream `props`) follow siege order.
 * - `damage(p, n, { from, blastAt })`, `repair(p, n)`, `list(tag)` (registration order,
 *   broken included, as siege `S.walls`), `nearest(pos, tag, max)`, `attach(p, child)`.
 * - `slow` (status id) and `touchDamage` (per 0.5 s) hit foes touching the footprint; `aura`
 *   runs `status.aura` from the prop.
 * Emits `prop:damage {p, amount, from}`, `prop:broken {p, from}`, `prop:repair {p, amount}`.
 */

export const PROPS_SCHEMA = map(any());

const TOUCH_EVERY = 0.5;
const DEF_STAKE = [0.3, 1.12, 0.14];
const DEF_TINT = 0x6b4a2e;
const LADDER = Object.freeze({
  drop: -1.6,
  lean: -0.4,
  half: [0.38, 1.6, 0.12],
  lift: 1.5,
  back: -0.6,
});

export const createProps = (K) => {
  const { game } = K;
  const g = () => K.svc.graphics;
  const physics = () => K.svc.physics;
  const rng = () => K.rng('props');
  const all = [];
  const stakes = new Map();
  let touchAcc = 0;

  const templateOf = (id) => {
    const assets = K.svc.assets;
    if (!assets?.template || assets.isNull) return null;
    if (assets.has && !assets.has('models', id)) return null;
    return assets.template('models', id) || null;
  };

  const pickModel = (model) => {
    if (!Array.isArray(model)) return model;
    for (const id of model) if (K.svc.assets?.has?.('models', id)) return id;
    return model[0];
  };

  const makeRig = (id, { shadows = true } = {}) => {
    const rig = createRig(templateOf(id), { castShadow: shadows });
    rig.object.name = `game_${id}`;
    g().add?.(rig.object, { shadows });
    return rig;
  };

  /** Siege `staticProp` verbatim (plus `tags` and an optional looping `vfx`). */
  const staticProp = (model, { x, z, yaw = 0, scale = 1, half, kind = 'prop', tags, vfx } = {}) => {
    const id = pickModel(model);
    const y = groundAt(K, x, z);
    const rig = makeRig(id);
    rig.object.position.set(x, y, z);
    rig.object.rotation.y = yaw;
    rig.object.scale.setScalar(scale);
    const e = {
      kind,
      model: id,
      tags: new Set(['prop', 'static', ...(tags || [])]),
      position: new THREE.Vector3(x, y, z),
      yaw,
      rig,
      collider: null,
      dispose() {
        if (e.collider) physics().remove?.(e.collider);
        e.collider = null;
        g().remove?.(e.rig.object);
        e.rig.dispose?.();
        e.vfx?.stop?.();
        e.offAura?.();
      },
    };
    if (half) {
      e.collider =
        physics().addStaticBox?.({
          center: [x, y + half[1], z],
          half,
          yaw,
          layer: LAYER.STATIC,
          data: e,
        }) ?? null;
    }
    game.spawn(e);
    if (vfx) {
      const v = typeof vfx === 'string' ? { id: vfx } : vfx;
      e.vfx = K.fx?.vfx?.(v.id, e.position, { lift: v.lift ?? 1, loop: true, scale: v.scale ?? 1 });
    }
    return e;
  };

  /** Siege `sharedStake`: one geometry and material per tint (default: the model's tint). */
  const stakeOf = (p) => {
    const d = p.spec.debris || {};
    const half = d.half ?? DEF_STAKE;
    const key = `${p.model}|${half.join(',')}|${d.tint ?? ''}`;
    if (stakes.has(key)) return stakes.get(key);
    let color = d.tint ?? DEF_TINT;
    if (d.tint == null) {
      templateOf(p.model)?.scene?.traverse((o) => {
        if (color !== DEF_TINT || !o.isMesh) return;
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        if (m?.color) color = m.color.getHex();
      });
    }
    const s = {
      half,
      geometry: new THREE.BoxGeometry(half[0] * 2, half[1] * 2, half[2] * 2),
      material: new THREE.MeshStandardMaterial({ color, roughness: 0.9 }),
    };
    stakes.set(key, s);
    return s;
  };

  const countOf = (c) => (Array.isArray(c) ? rng().int(c[0], c[1]) : (c ?? 4));

  const fallOf = (p) => {
    const f = p.spec.debris?.fall;
    return f ? { x: f.x ?? f[0] ?? 0, z: f.z ?? f[1] ?? 0 } : { x: 0, z: -1 };
  };

  /** Siege `burstStakes`: stakes in a row along the prop, thrown from the blast. */
  const burst = (p, blastAt) => {
    if (!K.remains?.debris || p.spec.debris === false) return;
    const stake = stakeOf(p);
    const pos = p.position;
    const n = countOf(p.spec.debris?.count);
    const f = fallOf(p);
    const cos = Math.cos(p.yaw || 0);
    const sin = Math.sin(p.yaw || 0);
    for (let i = 0; i < n; i += 1) {
      const off = (i - (n - 1) / 2) * stake.half[0] * 2.05;
      const sx = pos.x + off * cos;
      const sz = pos.z - off * sin;
      let linvel;
      if (blastAt) {
        const dx = sx - blastAt.x;
        const dz = sz - blastAt.z;
        const d = Math.hypot(dx, dz) || 1;
        const speed = rng().range(5, 9) * Math.max(0.4, 1 - d / 7);
        linvel = [(dx / d) * speed, rng().range(2.5, 5.5), (dz / d) * speed];
      } else {
        const lat = rng().spread(0.6);
        const fwd = rng().range(1.2, 2.8);
        linvel = [-f.z * lat + f.x * fwd, 0.4, f.x * lat + f.z * fwd];
      }
      const mesh = new THREE.Mesh(stake.geometry, stake.material);
      g().add?.(mesh);
      K.remains.debris({
        object: mesh,
        position: [sx, pos.y + stake.half[1] + 0.05, sz],
        half: stake.half,
        linvel,
        angvel: [rng().spread(5) - (blastAt ? 0 : 2), rng().spread(3), rng().spread(5)],
        onDispose: () => mesh.removeFromParent(),
      });
    }
  };

  /** Siege `toppleLadder`: an attached prop falls as debris carrying its rig. */
  const topple = (child, push) => {
    if (!child?.alive) return;
    physics().remove?.(child.collider);
    child.collider = null;
    const T = { ...LADDER, ...(child.topple || {}) };
    const holder = new THREE.Group();
    const obj = child.rig.object;
    const base = obj.position.clone();
    obj.position.set(0, T.drop, 0);
    obj.rotation.set(0, 0, 0);
    holder.add(obj);
    g().add?.(holder);
    const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), T.lean);
    K.remains?.debris?.({
      object: holder,
      position: [base.x, base.y + T.lift, base.z + T.back],
      rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
      half: T.half,
      linvel: [push.x * 0.6, 1.5, push.z * 0.6 + 1],
      angvel: [rng().range(1, 3), 0, rng().spread(1.5)],
      onDispose: () => holder.removeFromParent(),
    });
    // The rig is now owned by the debris holder; detach it from the prop entity.
    child.rig = { object: obj, dispose() {} };
    game.despawn(child);
  };

  const playFx = (p, blastAt) => {
    const fx = p.spec.fx || {};
    const at = p.position;
    if (fx.smoke)
      K.fx?.loop?.(fx.smoke.vfx, at, fx.smoke.secs ?? 7, { scale: fx.smoke.scale ?? 1 });
    if (fx.vfx) K.fx?.vfx?.(fx.vfx, at, { scale: fx.scale ?? 1 });
    const sfx = blastAt ? fx.blastSfx : fx.sfx;
    if (sfx) {
      const s = typeof sfx === 'string' ? { id: sfx } : sfx;
      K.fx?.sound?.(s.id, at, { gain: s.gain ?? 0.6, rate: s.rate ?? 1, minGap: s.minGap ?? 0.08 });
    }
    const i = fx.interest;
    if (i) K.fx?.interest?.(i.kind ?? 'breach', at, i.w ?? 1, null, i.ttl ?? 3);
  };

  /** Siege `breakWall`. */
  const breakProp = (p, from, blastAt) => {
    p.broken = true;
    p.hp = 0;
    physics().remove?.(p.collider);
    p.collider = null;
    const pos = p.position;
    burst(p, blastAt);
    const f = fallOf(p);
    const push = blastAt
      ? { x: Math.sign(pos.x - blastAt.x || 1) * 2, z: Math.sign(pos.z - blastAt.z || -1) * 3 }
      : { x: f.x * 1.5, z: f.z * 1.5 };
    for (const child of p.attached.splice(0)) topple(child, push);
    if (p.spec.portal && K.portals?.addOpening) {
      const B = K.portals.get?.(p.spec.portal.barrier) ?? null;
      const x = B?.axis === 'x' ? pos.z : pos.x;
      K.portals.addOpening(p.spec.portal.barrier, { x, half: p.spec.portal.half, kind: 'breach' });
    }
    playFx(p, blastAt);
    K.emit('prop:broken', { p, from: from || null, blastAt: blastAt || null });
    game.despawn(p);
  };

  const tilt = (p, from) => {
    if (p.spec.tilt === false || !p.rig?.object) return;
    const T = { x: 0.16, z: 0.05, ...(p.spec.tilt || {}) };
    const worn = 1 - Math.max(0, p.hp) / p.maxHp;
    // Siege verbatim: `from.z` (not `from.position.z`), so units always lean it +1.
    const lean = from && from.z > p.position.z ? -1 : 1;
    p.rig.object.rotation.x = lean * worn * T.x;
    p.rig.object.rotation.z = (p.index % 2 ? 1 : -1) * worn * T.z;
  };

  /** Siege `damageWall`; `blastAt` ({x, z}) throws the debris away from an explosion. */
  const damage = (p, amount, { from = null, blastAt = null } = {}) => {
    if (!p || p.broken || !(amount > 0)) return;
    const before = p.hp;
    p.hp -= amount;
    tilt(p, from);
    if (before > p.maxHp / 2 && p.hp <= p.maxHp / 2) {
      const w = p.spec.fx?.worn ?? { kind: p.kind, w: 0.55, ttl: 3 };
      if (w) K.fx?.interest?.(w.kind ?? p.kind, p.position, w.w ?? 0.55, null, w.ttl ?? 3);
    }
    K.emit('prop:damage', { p, amount, from });
    if (p.hp <= 0) breakProp(p, from, blastAt);
  };

  const repair = (p, amount) => {
    if (!p || p.broken || !p.alive || !(amount > 0)) return 0;
    const before = p.hp;
    p.hp = Math.min(p.maxHp, p.hp + amount);
    tilt(p, null);
    const healed = p.hp - before;
    if (healed > 0) K.emit('prop:repair', { p, amount: healed });
    return healed;
  };

  /**
   * A destructible prop. `spec`: `{ model, at: {x, z}, yaw, scale, half, hp, kind, tags,
   * index, debris: false | { count: n|[a, b], half, tint, fall: {x, z} }, portal: { barrier,
   * half }, fx: { smoke, vfx, sfx, blastSfx, interest, worn }, tilt, repairable, faction,
   * slow, touchDamage, aura, vfx }`.
   */
  const destructible = (spec = {}) => {
    const at = spec.at ?? { x: spec.x ?? 0, z: spec.z ?? 0 };
    const hp = spec.hp ?? 100;
    const p = staticProp(spec.model ?? 'prop', {
      x: at.x,
      z: at.z,
      yaw: spec.yaw ?? at.yaw ?? 0,
      scale: spec.scale ?? 1,
      half: spec.half,
      kind: spec.kind,
      tags: spec.tags,
      vfx: spec.vfx,
    });
    if (spec.kind) p.kind = spec.kind;
    p.tags = new Set([...(spec.tags || []), 'structure', 'static', 'prop']);
    Object.assign(p, {
      spec,
      hp,
      maxHp: hp,
      half: spec.half ?? null,
      broken: false,
      attached: [],
      index: spec.index ?? all.length,
      repairable: spec.repairable !== false,
      faction: spec.faction ?? K.units?.player?.faction ?? 'defenders',
      touchAt: new Map(),
    });
    K.store.add(p, 'prop', { tags: p.tags });
    K.store.attach(p);
    if (spec.aura && K.status?.aura) p.offAura = K.status.aura(p, spec.aura);
    all.push(p);
    return p;
  };

  /**
   * One wall section on barrier `B` (a layout barrier with `sections`): a destructible of
   * `kind: 'wall'` whose half extents come from `size` × `scale` and which, when `portal`
   * allows it, opens a breach of `B.section / 2 - 0.15` in `B` as it falls. `opts`:
   * `{ model, scale = 1, size: {width, height, depth}, hp = 120, tags: list | (section) →
   * list, exactTags, portal: bool | (section) → bool, fx }`. `exactTags` keeps exactly
   * `tags` (no generic `prop` tag; siege walls).
   */
  const wallSection = (B, section, opts = {}) => {
    const scale = opts.scale ?? 1;
    const { width = 1, height = 1, depth = 0.4 } = opts.size ?? {};
    const tags = typeof opts.tags === 'function' ? opts.tags(section) : (opts.tags ?? ['wall']);
    const gap = typeof opts.portal === 'function' ? opts.portal(section) : opts.portal !== false;
    const p = destructible({
      model: opts.model,
      at: { x: section.x, z: section.z },
      scale,
      half: [(width * scale) / 2, (height * scale) / 2, (depth * scale) / 2],
      hp: opts.hp ?? 120,
      kind: 'wall',
      tags,
      index: section.i,
      portal: gap ? { barrier: B.name, half: B.section / 2 - 0.15 } : undefined,
      fx: opts.fx,
    });
    if (opts.exactTags) p.tags = new Set(tags);
    return p;
  };

  /** A wall section on every section of layout barrier `id` (see `wallSection`). */
  const wallLine = (id, opts = {}) => {
    const B = K.L.barrier(id);
    return B.sections.map((section) => wallSection(B, section, opts));
  };

  const attach = (p, child) => {
    if (p && child) p.attached.push(child);
    return child;
  };

  const list = (tag) => (tag ? all.filter((p) => p.tags.has(tag)) : all.slice());

  /** Siege `nearestWall`: the closest intact prop (strictly nearer wins; first on ties). */
  const nearest = (pos, tag, maxDist = Infinity) => {
    let best = null;
    let bestD = maxDist;
    for (const p of all) {
      if (p.broken || (tag && !p.tags.has(tag))) continue;
      const d = Math.hypot(p.position.x - pos.x, p.position.z - pos.z);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  };

  const touches = (p, u) => {
    const h = p.half ?? [0.5, 0.5, 0.5];
    const r = u.radius ?? 0.3;
    const dx = u.position.x - p.position.x;
    const dz = u.position.z - p.position.z;
    const c = Math.cos(p.yaw || 0);
    const s = Math.sin(p.yaw || 0);
    const lx = dx * c - dz * s;
    const lz = dx * s + dz * c;
    return Math.abs(lx) <= h[0] + r && Math.abs(lz) <= h[2] + r;
  };

  /** Slow and touch damage on foes touching a prop's footprint, every 0.5 s. */
  const step = (dt) => {
    touchAcc += dt;
    if (touchAcc < TOUCH_EVERY) return;
    touchAcc -= TOUCH_EVERY;
    for (const p of all) {
      if (p.broken || !p.alive || !(p.spec.slow || p.spec.touchDamage)) continue;
      for (const u of K.store.with('unit')) {
        if (u.dead || u.faction === p.faction) continue;
        if (K.factions?.isFoe && !K.factions.isFoe(p, u)) continue;
        if (!touches(p, u)) continue;
        if (p.spec.slow) K.status?.apply?.(u, p.spec.slow, { dur: TOUCH_EVERY * 2, src: p });
        if (p.spec.touchDamage)
          K.health?.hurt?.(u, p.spec.touchDamage, { from: p, kind: 'touch', knock: 0 });
      }
    }
  };

  return {
    staticProp,
    destructible,
    wallSection,
    wallLine,
    damage,
    repair,
    list,
    nearest,
    attach,
    topple,
    step,
  };
};

/** Kit module `props`. Table `props` holds placeable prop specs (read by `place`). */
export default {
  id: 'props',
  needs: ['units'],
  tables: ['props'],
  schema: { props: PROPS_SCHEMA },
  install(K) {
    const api = createProps(K);
    K.systems.add({
      id: 'props_touch',
      phase: 'status',
      order: 131,
      run: (k, list, dt) => api.step(dt),
    });
    return api;
  },
};
