/**
 * Kit module `portals` (contract §6.2): barriers (lines a walker can only cross at an
 * opening) and their openings. A barrier is `{ axis: 'z'|'x', at, outside: +1|-1 }` plus
 * base openings (default: the layout gate `{ x: centre, half: gateHalf, kind: 'gate' }`);
 * broken props that carry a `portal` add openings at runtime (siege `S.breaches`). Every
 * layout barrier (`K.L.barriers`) is registered on install.
 *
 * Opening `x` is the coordinate across the barrier (x for an `axis: 'z'` barrier, z for an
 * `axis: 'x'` one). With `axis: 'z', outside: +1` the maths is siege's verbatim:
 * `isOutside` is `p.z > lineZ`, `crossGoal` is horde `breachGoal`, `gateGoal` is the allies'
 * `crossGoal`.
 */

const along = (B, p) => (B.axis === 'x' ? p.x : p.z);
const across = (B, p) => (B.axis === 'x' ? p.z : p.x);
const pt = (B, a, c) => (B.axis === 'x' ? { x: a, z: c } : { x: c, z: a });

export const createPortals = (K) => {
  const bars = new Map();

  const gateOf = (B) =>
    B.gateHalf > 0 ? [{ x: B.centre ?? 0, half: B.gateHalf, kind: 'gate' }] : [];

  /** Registers (or replaces) a barrier. `spec.openings(K)` overrides the base openings. */
  const barrier = (id, spec = {}) => {
    const B = {
      name: id,
      axis: spec.axis === 'x' ? 'x' : 'z',
      at: spec.at ?? 0,
      outside: spec.outside === -1 ? -1 : 1,
      centre: spec.centre ?? 0,
      gateHalf: spec.gateHalf ?? 0,
      base: typeof spec.openings === 'function' ? spec.openings : null,
      added: [],
    };
    bars.set(id, B);
    return B;
  };

  const get = (id) => bars.get(id) ?? null;
  const first = () => bars.values().next().value ?? null;
  const resolve = (id) => (id == null ? first() : typeof id === 'object' ? get(id.name) : get(id));

  /** True when `p` stands outside the barrier (siege `isOutside`: `p.z > lineZ`). */
  const isOutside = (id, p) => {
    const B = resolve(id);
    if (!B || !p) return false;
    return B.outside > 0 ? along(B, p) > B.at : along(B, p) < B.at;
  };

  const sameSide = (id, a, b) => isOutside(id, a) === isOutside(id, b);

  /** Openings a walker can pass: base openings (the gate) first, then added breaches. */
  const open = (id) => {
    const B = resolve(id);
    if (!B) return [];
    const base = B.base ? B.base(K) || [] : gateOf(B);
    return [...base, ...B.added];
  };

  const addOpening = (id, opening) => {
    const B = resolve(id);
    if (!B) return null;
    const o = { x: opening.x, half: opening.half, kind: opening.kind ?? 'breach' };
    B.added.push(o);
    K.emit('portal:open', { barrier: B.name, x: o.x, opening: o });
    return o;
  };

  /**
   * Horde `breachGoal`, generalised: line up on the nearest opening (gates by 1 m less,
   * breaches preferred), then go through. With `dest` on the walker's side, returns `dest`.
   */
  const crossGoal = (e, id, dest = null) => {
    const B = resolve(id);
    if (!B) return dest;
    const p = e.position;
    if (dest && sameSide(B.name, p, dest)) return dest;
    let best = null;
    for (const o of open(B.name)) {
      const d = Math.abs(o.x - across(B, p)) + (o.kind === 'gate' ? 0 : -1);
      if (!best || d < best.d) best = { o, d };
    }
    if (!best) return dest;
    const o = best.o;
    const aligned = Math.abs(across(B, p) - o.x) < o.half - 0.35;
    // +1 heads out, -1 heads in (in units of the barrier's outside direction).
    const dir = (isOutside(B.name, p) ? -1 : 1) * B.outside;
    const near = (B.at - along(B, p)) * dir < 3.5;
    const c = o.x + (e.lane || 0) * (o.half - 0.6);
    if (aligned && near) return pt(B, B.at + dir * 4, c);
    return pt(B, B.at - dir * 2.6, c);
  };

  /** Allies' `crossGoal` verbatim: step through the gate centre from either side. */
  const gateGoal = (p, id) => {
    const B = resolve(id);
    if (!B) return null;
    const out = isOutside(B.name, p);
    const aligned = Math.abs(across(B, p) - B.centre) < B.gateHalf - 0.6;
    const near = Math.abs(along(B, p) - B.at) < 2;
    const off = ((aligned && near) !== out ? 1.5 : -1.5) * B.outside;
    return pt(B, B.at + off, B.centre);
  };

  return {
    barrier,
    get,
    list: () => [...bars.values()],
    isOutside,
    sameSide,
    open,
    addOpening,
    crossGoal,
    gateGoal,
  };
};

/** Kit module `portals`: registers every layout barrier on install. */
export default {
  id: 'portals',
  install(K) {
    const api = createPortals(K);
    for (const [name, b] of Object.entries(K.L?.barriers ?? {})) api.barrier(name, b);
    return api;
  },
};
