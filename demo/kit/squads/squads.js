import { any, enumOf, int, list, map, num, obj, opt, ref, str } from '../schema.js';
import { finite } from '../util/math.js';
import { slots, facingTo } from './formation.js';
import { allows, postSlots } from './posts.js';

/**
 * Squads (contract §6.4): hired companies of units, posted on layout stations and ordered as
 * groups. A company is `{ id, kind, unit, size, rank, post, order, members, lost, nameKey }`
 * (`kind` is the COMPANIES id, `unit` the archetype). Members carry the `member` component
 * `{ company, slot: {x, z, yaw}, order, index }`; brains read `e.member.slot` as home and
 * `e.member.order` (`{ kind, at?, target? }`). The `squad` system reslots on losses and
 * keeps follow posts on the player. Intents: `assign`, `order` (and a plain `hire
 * {company}` that the shop replaces with its offer-based handler).
 */

export const ORDERS = Object.freeze(['hold', 'advance', 'focus', 'fallback', 'follow']);
const FOLLOW_EVERY = 15;

export const COMPANIES_SCHEMA = map(
  obj({
    unit: ref('units'),
    size: int(1, { min: 1 }),
    price: num(0, { min: 0 }),
    upkeep: num(0, { min: 0 }),
    nameKey: opt(ref('strings')),
    minNight: opt(int()),
    tags: opt(list(str())),
    formation: opt(str()),
    extra: opt(any()),
  }),
);

export const POSTS_SCHEMA = map(
  obj({
    group: opt(any()),
    cap: int(1, { min: 0 }),
    formation: opt(str()),
    facing: opt(any()),
    allow: opt(list(str())),
    follow: opt(enumOf(['player'])),
    nameKey: opt(ref('strings')),
    spacing: opt(num()),
  }),
);

const musterOf = (K) => {
  if (K.L?.has?.('muster')) return K.L.point('muster');
  const at = K.spec?.hero?.at;
  if (typeof at === 'string' && K.L?.has?.(at)) return K.L.point(at);
  return { x: K.focus?.x ?? 0, z: K.focus?.z ?? 0, yaw: 0 };
};

const pointOf = (v) => {
  if (Array.isArray(v) && v.length >= 2) return { x: v[0], z: v[v.length === 2 ? 1 : 2] };
  const p = v?.position ?? v;
  return p && finite(p.x) && finite(p.z) ? { x: p.x, z: p.z } : null;
};

const isLive = (e) => e && e.alive !== false && !e.dead;

export const createSquads = (K, cfg = {}) => {
  const companies = [];
  const byId = new Map();
  let seq = 0;
  const T = () => cfg.companies ?? K.T.companies ?? {};
  const P = () => cfg.posts ?? K.T.posts ?? {};

  const unitById = (id) => {
    if (typeof id !== 'number') return isLive(id) ? id : null;
    for (const e of K.store.with('unit')) if (e.id === id) return e;
    return null;
  };

  const resolve = (ref) => {
    if (ref && typeof ref === 'object' && byId.has(ref.id)) return ref;
    return byId.get(ref) ?? null;
  };

  const spacingOf = (c) => P()[c.post]?.spacing ?? 1.6;

  /** Writes slot positions for the company's live members from its post and order. */
  const reslot = (c) => {
    const live = c.members.filter(isLive);
    const n = live.length;
    const kind = c.order?.kind ?? 'hold';
    let pts;
    if (kind === 'advance' && c.order.at) {
      const from = live[0]?.position ?? musterOf(K);
      pts = slots(c.formation, n, c.order.at, facingTo(from, c.order.at), spacingOf(c));
    } else if (kind === 'fallback') {
      const m = musterOf(K);
      pts = slots(c.formation, n, m, finite(m.yaw) ? m.yaw : 0, spacingOf(c));
    } else if (kind === 'follow' || P()[c.post]?.follow === 'player') {
      pts = postSlots(K, { follow: 'player', formation: c.formation ?? 'wedge' }, n);
    } else if (c.post && P()[c.post]) {
      const post = P()[c.post];
      // Companies sharing a post split its points in assignment order.
      let offset = 0;
      for (const o of companies) {
        if (o === c) break;
        if (!o.lost && o.post === c.post) offset += o.members.filter(isLive).length;
      }
      pts = postSlots(K, post, offset + n, spacingOf(c)).slice(offset);
    } else {
      const m = musterOf(K);
      pts = slots('box', n, m, finite(m.yaw) ? m.yaw : 0, 1.6);
    }
    live.forEach((e, i) => {
      e.member.slot = pts[i] ?? pts[pts.length - 1] ?? { x: e.position.x, z: e.position.z };
      e.member.index = i;
      e.member.order = c.order;
    });
  };

  const reslotPost = (post) => {
    for (const c of companies) if (!c.lost && c.post === post) reslot(c);
  };

  const hire = (companyId, { rank = 0 } = {}) => {
    const def = T()[companyId];
    if (!def) return null;
    seq += 1;
    const c = {
      id: `c${seq}`,
      kind: companyId,
      unit: def.unit,
      size: def.size,
      rank,
      post: null,
      order: { kind: 'hold' },
      members: [],
      lost: false,
      nameKey: def.nameKey ?? null,
      tags: def.tags ? [...def.tags] : [],
      formation: def.formation ?? 'line',
      upkeep: def.upkeep ?? 0,
      hiredAt: K.game.frame,
    };
    companies.push(c);
    byId.set(c.id, c);
    const m = musterOf(K);
    const pts = slots('box', def.size, m, finite(m.yaw) ? m.yaw : 0, 1.6);
    for (let i = 0; i < def.size; i += 1) {
      const e = K.units.spawn(def.unit, pts[i], { company: c.id, rank });
      K.store.add(e, 'member', { company: c, slot: pts[i], order: c.order, index: i });
      c.members.push(e);
    }
    c.alive = c.members.length;
    reslot(c);
    K.emit('squad:hire', { company: c });
    return c;
  };

  const assign = (ref, postId) => {
    const c = resolve(ref);
    if (!c || c.lost) return 'no company';
    const post = P()[postId];
    if (!post) return 'no post';
    if (c.post === postId) return true;
    const used = companies.filter((o) => !o.lost && o.post === postId).length;
    if (used >= post.cap) return 'post full';
    if (!allows(K, post, c)) return 'not allowed';
    const from = c.post;
    c.post = postId;
    c.order = { kind: post.follow === 'player' ? 'follow' : 'hold' };
    if (from) reslotPost(from);
    reslot(c);
    K.emit('squad:post', { company: c, post: postId, from });
    return true;
  };

  const targetsOf = (who) => {
    if (who === 'all') return companies.filter((c) => !c.lost);
    if (who === 'reserve')
      return companies.filter((c) => !c.lost && (!c.post || c.post === 'reserve'));
    const c = resolve(who);
    return c && !c.lost ? [c] : [];
  };

  const order = (who, { kind = 'hold', at = null, target = null } = {}) => {
    if (!ORDERS.includes(kind)) return 'bad order';
    const list = targetsOf(who);
    if (!list.length) return 'no company';
    const o = { kind };
    if (kind === 'advance') {
      o.at = pointOf(at) ?? pointOf(K.hero?.aim?.()) ?? pointOf(K.units?.player);
      if (!o.at) return 'no point';
    }
    if (kind === 'focus') {
      o.target = unitById(target);
      if (!o.target) return 'no target';
    }
    for (const c of list) {
      c.order = o;
      reslot(c);
      K.emit('squad:order', { company: c, order: o });
    }
    return true;
  };

  /** Removes a company (all dead, or deserted with `reason`); deserters are despawned. */
  const lose = (ref, reason = 'dead') => {
    const c = resolve(ref);
    if (!c || c.lost) return false;
    c.lost = true;
    c.lostReason = reason;
    if (reason !== 'dead') for (const e of c.members) if (e.alive !== false) K.game.despawn(e);
    const post = c.post;
    if (post) reslotPost(post);
    K.emit('squad:lost', { company: c, reason });
    return true;
  };

  const setRank = (ref, rank) => {
    const c = resolve(ref);
    if (!c || c.lost) return false;
    c.rank = rank;
    for (const e of c.members) if (isLive(e)) e.rank = rank;
    K.emit('squad:rank', { company: c, rank });
    return true;
  };

  const tick = () => {
    const follow = K.game.frame % FOLLOW_EVERY === 0;
    for (const c of companies) {
      if (c.lost) continue;
      const live = c.members.reduce((n, e) => n + (isLive(e) ? 1 : 0), 0);
      if (live === 0) {
        lose(c, 'dead');
        continue;
      }
      if (live !== c.alive) {
        c.alive = live;
        reslot(c);
      } else if (follow && (c.order.kind === 'follow' || P()[c.post]?.follow)) reslot(c);
      else if (c.order.kind === 'focus' && !isLive(c.order.target)) {
        c.order = { kind: P()[c.post]?.follow ? 'follow' : 'hold' };
        reslot(c);
      }
    }
  };

  return {
    hire,
    assign,
    order,
    lose,
    setRank,
    reslot,
    tick,
    list: () => companies.filter((c) => !c.lost),
    all: () => companies.slice(),
    get: (id) => byId.get(id) ?? null,
    of: (e) => e?.member?.company ?? null,
    slotOf: (e) => e?.member?.slot ?? null,
    alive: (c) => (resolve(c)?.members ?? []).filter(isLive).length,
    on: (postId) => companies.filter((c) => !c.lost && c.post === postId),
  };
};

const payloadPost = (p) => p?.post ?? p?.to ?? null;

/** Kit module `squads`. */
export default {
  id: 'squads',
  needs: ['units', 'intents'],
  tables: ['companies', 'posts'],
  schema: { companies: COMPANIES_SCHEMA, posts: POSTS_SCHEMA },
  install(K, cfg) {
    const api = createSquads(K, cfg || {});
    K.store.register('member');
    K.intents.on('assign', (k, p) => api.assign(p?.company, payloadPost(p)));
    K.intents.on('order', (k, p) => api.order(p?.company ?? 'all', p || {}));
    K.intents.on('hire', (k, p) => {
      const id = p?.company;
      const def = (cfg?.companies ?? k.T.companies ?? {})[id];
      if (!def) return 'no company';
      if (k.econ?.spend && !k.econ.spend(def.price ?? 0, `hire:${id}`)) return 'gold';
      return api.hire(id) ? true : 'no company';
    });
    K.systems.add({ id: 'squads', phase: 'squad', run: () => api.tick() });
    return api;
  },
};
