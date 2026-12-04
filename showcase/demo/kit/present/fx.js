import { toArr } from '../util/math.js';
import { any, cand, list, map, num, obj, opt, str } from '../schema.js';

/**
 * Presentation helpers (moved from the siege util, minus `S`): vfx, sounds, timed looping
 * vfx, camera interest, `cue(entry, at)` triples and the data cue table `T.cues`. Ids may be
 * candidate lists: the first id present in the asset library plays; none present is a
 * no-op. A plain string id plays directly (siege parity). Cue-table chances draw on the
 * `'fx'` stream (`game.rng` in legacy mode) and only when `chance < 1`.
 */

const WHEN = obj({
  arch: opt(str()),
  faction: opt(str()),
  tag: opt(str()),
  kind: opt(str()),
  ability: opt(str()),
  id: opt(str()),
});

const CUE_ENTRY = obj({
  when: opt(WHEN),
  vfx: opt(cand()),
  sound: opt(cand()),
  gain: opt(num()),
  rate: opt(num()),
  scale: opt(num()),
  chance: opt(num(1, { min: 0, max: 1 })),
  interest: opt(obj({ kind: opt(str()), w: opt(num()), ttl: opt(num()) })),
  extra: opt(any()),
});

export const CUES_SCHEMA = map(list(CUE_ENTRY));

/** Glob with `*` wildcards (`goblin_*`). */
export const globMatch = (pattern, value) => {
  if (pattern == null) return true;
  if (value == null) return false;
  if (!pattern.includes('*')) return pattern === value;
  const rx = new RegExp(
    `^${pattern
      .split('*')
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
  );
  return rx.test(value);
};

const posOf = (v) => {
  const p = v?.position ?? v;
  if (!p) return null;
  if (Array.isArray(p)) return { x: p[0], y: p[1], z: p[2] };
  return typeof p.x === 'number' ? p : null;
};

export const createFx = (K) => {
  const loops = new Set();
  const { svc } = K;

  const pick = (kind, ids) => {
    if (typeof ids === 'string') return ids;
    if (!Array.isArray(ids)) return null;
    for (const id of ids) if (svc.assets?.has?.(kind, id)) return id;
    return null;
  };

  const vfx = (id, position, opts = {}) => {
    const hit = pick('vfx', id);
    const p = posOf(position);
    if (!hit || !p) return null;
    return svc.graphics.spawnVfx(hit, { ...opts, position: toArr(p, opts.lift ?? 0.05) });
  };

  const sound = (id, position, { gain = 0.6, rate = 1, minGap = 0.08 } = {}) => {
    const hit = pick('sounds', id);
    if (!hit) return null;
    const p = posOf(position);
    return svc.audio.play(hit, { gain, rate, minGap, at: p ? toArr(p) : null });
  };

  const interest = (kind, position, weight, entity = null, ttl = 3) => {
    const p = posOf(position);
    if (!p) return;
    K.game.emit('interest', { position: toArr(p), weight, kind, entity, ttl });
  };

  /** A looping vfx that stops after `seconds`; tracked so teardown can stop it. */
  const loop = (id, position, seconds, opts = {}) => {
    const h = vfx(id, position, { ...opts, loop: true });
    if (!h) return h;
    loops.add(h);
    K.game.after(seconds, () => {
      h.stop?.();
      loops.delete(h);
    });
    return h;
  };

  const stopLoops = () => {
    for (const h of loops) h.stop?.();
    loops.clear();
  };

  /** Plays a `{ vfx, sfx|sound, interest, gain, rate, scale }` entry at `at`. */
  const cue = (entry, at, entity = null) => {
    if (!entry) return;
    if (entry.vfx) vfx(entry.vfx, at, entry.scale ? { scale: entry.scale } : {});
    const snd = entry.sfx ?? entry.sound;
    if (snd) sound(snd, at, { gain: entry.gain ?? 0.6, rate: entry.rate ?? 1 });
    const it = entry.interest;
    if (it) {
      const w = typeof it === 'number' ? it : (it.w ?? 0.5);
      interest(it.kind ?? 'cue', at, w, entity, it.ttl ?? 3);
    }
  };

  const matches = (when, payload) => {
    if (!when) return true;
    const e = payload?.e ?? null;
    if (when.arch && !globMatch(when.arch, e?.unit?.arch)) return false;
    if (when.faction && e?.faction !== when.faction) return false;
    if (when.tag && !e?.tags?.has?.(when.tag)) return false;
    if (when.kind && payload?.kind !== when.kind && e?.kind !== when.kind) return false;
    if (when.ability && payload?.ability !== when.ability) return false;
    if (when.id && payload?.id !== when.id) return false;
    return true;
  };

  /** Subscribes the data cue table; returns an unsubscribe function. */
  const wire = (table) => {
    const offs = [];
    for (const [event, entries] of Object.entries(table || {})) {
      offs.push(
        K.game.on(event, (payload) => {
          for (const entry of entries) {
            if (!matches(entry.when, payload)) continue;
            const chance = entry.chance ?? 1;
            if (chance < 1 && !(K.rng('fx').next() < chance)) continue;
            cue(entry, payload?.at ?? payload?.e ?? null, payload?.e ?? null);
          }
        }),
      );
    }
    return () => offs.forEach((off) => off());
  };

  return { vfx, sound, interest, loop, stopLoops, cue, wire, loops };
};

/** Kit module `fx`: presentation helpers plus the `T.cues` table. */
export default {
  id: 'fx',
  tables: ['cues'],
  schema: { cues: CUES_SCHEMA },
  install(K, cues) {
    const api = createFx(K);
    api.unwire = api.wire(cues);
    return api;
  },
  dispose(K) {
    K.fx?.unwire?.();
    K.fx?.stopLoops();
  },
};
