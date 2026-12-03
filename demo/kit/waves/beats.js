import { runActions } from '../flow/verbs.js';

/**
 * Wave beats (contract §7.5): scripted moments inside one wave, each fired once.
 * `at` is `'budget:<f>'` (spawned share of the wave's planned units reached `f`),
 * `'time:<s>'` (seconds since the wave started) or `'event:<name>[:<filter>]'` (an event; a
 * filter matches the payload's `p`/`e` id, name, kind or tag, so `'event:prop:broken:gate'`
 * is `prop:broken` of the prop named or tagged `gate`). `do` is a flow action list
 * (`[['spawn', unit, count, gate, over], ['music', id], ['toast', key]]`).
 */

const KNOWN_2 = /^(\w+:\w+)(?::(.+))?$/;

/** Parses an `at` string into `{ kind, value, event?, filter? }`. */
export const parseAt = (at) => {
  const s = String(at ?? '');
  const i = s.indexOf(':');
  const kind = i < 0 ? s : s.slice(0, i);
  const rest = i < 0 ? '' : s.slice(i + 1);
  if (kind === 'budget' || kind === 'time') return { kind, value: Number(rest) || 0 };
  if (kind === 'event') {
    const m = KNOWN_2.exec(rest);
    if (m) return { kind, event: m[1], filter: m[2] ?? null };
    return { kind, event: rest, filter: null };
  }
  return { kind: 'never' };
};

const subjectOf = (payload) => payload?.p ?? payload?.prop ?? payload?.e ?? payload?.entity ?? null;

/** True when `payload`'s subject matches `filter` (id, name, kind, model or tag). */
export const matchFilter = (filter, payload) => {
  if (filter == null) return true;
  const x = subjectOf(payload);
  if (!x) return payload?.id === filter || payload?.name === filter;
  return (
    x.id === filter ||
    x.name === filter ||
    x.kind === filter ||
    x.model === filter ||
    x.prop?.id === filter ||
    x.prop?.name === filter ||
    Boolean(x.tags?.has?.(filter))
  );
};

/**
 * Beat runner for one wave: `step(info)` with `{ spawned, planned, time }` fires due
 * `budget`/`time` beats; event beats fire from their listener. `dispose()` unsubscribes.
 */
export const createBeats = (K, beats, ctx) => {
  const list = (beats || []).map((b, i) => ({ ...b, i, at: parseAt(b.at), done: false }));
  const offs = [];
  const fire = (b) => {
    if (b.done) return;
    b.done = true;
    K.emit('wave:beat', { id: b.id ?? `${ctx.set}:${ctx.n}:${b.i}`, at: b.at, n: ctx.n });
    runActions(K, b.do, { ...ctx, beat: b.i });
  };
  for (const b of list) {
    if (b.at.kind !== 'event' || !b.at.event) continue;
    offs.push(
      K.on(b.at.event, (payload) => {
        if (matchFilter(b.at.filter, payload)) fire(b);
      }),
    );
  }
  return {
    step: ({ spawned, planned, time }) => {
      for (const b of list) {
        if (b.done) continue;
        if (b.at.kind === 'budget' && planned > 0 && spawned / planned >= b.at.value) fire(b);
        else if (b.at.kind === 'time' && time >= b.at.value) fire(b);
      }
    },
    fired: () => list.filter((b) => b.done).map((b) => b.i),
    dispose: () => offs.forEach((off) => off()),
  };
};
