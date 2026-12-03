import { finite } from '../util/math.js';

/**
 * Layout resolver (contract §7.6): named anchors with fallbacks, derived points, point
 * groups, barriers and zones. It is total: with no world anchors every value comes from the
 * fallbacks and stays finite. `resolveLayout(spec, { anchors })` returns a frozen `L` with
 * `point(name)`, `group(name)`, `zone(name)`, `barrier(name)` and `get(name)`.
 */

/** Resolves a world anchor from `anchors` (function, Map or object), else the fallback. */
export const anchorOf = (anchors, name, fallback) => {
  try {
    let hit = null;
    if (typeof anchors === 'function') hit = anchors.get ? anchors.get(name) : anchors(name);
    else if (anchors?.get) hit = anchors.get(name);
    else if (anchors) hit = anchors[name];
    if (hit && finite(hit.x) && finite(hit.z)) return { ...fallback, ...hit };
  } catch {
    // Missing anchor: the synthetic fallback keeps the game playable.
  }
  return { ...fallback };
};

/**
 * Terrain height at (x, z): height sampler first, then a physics ray, then the layout base.
 * `src` is a kit `K` (svc, L) or a legacy siege state (ctx, physics, layout).
 */
export const groundAt = (src, x, z) => {
  const sample = src?.svc?.sampleHeight ?? src?.ctx?.sampleHeight ?? src?.sampleHeight;
  const h = typeof sample === 'function' ? sample(x, z) : null;
  if (finite(h)) return h;
  const physics = src?.svc?.physics ?? src?.physics;
  const g = physics?.groundHeight?.(x, z);
  return finite(g) ? g : (src?.L?.baseY ?? src?.layout?.baseY ?? 0);
};

const PREFIX = 'layout.';
/** Strips the `layout.` prefix of a table reference. */
export const layoutName = (ref) =>
  typeof ref === 'string' && ref.startsWith(PREFIX) ? ref.slice(PREFIX.length) : ref;

const num = (v, d = 0) => (finite(v) ? v : d);
const yawOf = (deg) => (finite(deg) ? (deg * Math.PI) / 180 : undefined);

const toPoint = (name, p) => {
  const out = { name, x: num(p.x), y: num(p.y), z: num(p.z) };
  const yaw = finite(p.yaw) ? p.yaw : yawOf(p.facingDeg);
  if (yaw !== undefined) out.yaw = yaw;
  return Object.freeze(out);
};

/** `ref`, `ref.x|y|z`, optionally `± number`; a plain number passes through. */
const evalExpr = (expr, lookup, axis) => {
  if (finite(expr)) return expr;
  const m = /^\s*([\w.]+?)(?:\.([xyz]))?\s*(?:([+-])\s*([\d.]+))?\s*$/.exec(String(expr ?? ''));
  if (!m) throw new Error(`layout: bad expression ${expr}`);
  const p = lookup(layoutName(m[1]));
  const base = num(p[m[2] || axis]);
  const delta = m[3] ? Number(m[4]) * (m[3] === '-' ? -1 : 1) : 0;
  return base + delta;
};

const resolvePoints = (spec, A) => {
  const P = new Map(A);
  const pending = spec.points || {};
  const visiting = new Set();
  const visit = (name) => {
    if (P.has(name)) return P.get(name);
    const def = pending[name];
    if (!def) throw new Error(`layout: unknown point ${name}`);
    if (visiting.has(name)) throw new Error(`layout: point cycle at ${name}`);
    visiting.add(name);
    const from = visit(layoutName(def.from));
    const [dx = 0, dy = 0, dz = 0] = def.offset || [];
    let x = from.x + dx;
    let z = from.z + dz;
    if (finite(def.ahead)) {
      const yaw = from.yaw ?? Math.PI;
      x += Math.sin(yaw) * def.ahead;
      z += Math.cos(yaw) * def.ahead;
    }
    const p = toPoint(name, { x, y: from.y + dy, z, yaw: def.yaw ?? from.yaw });
    P.set(name, p);
    visiting.delete(name);
    return p;
  };
  for (const name of Object.keys(pending)) visit(name);
  return P;
};

const lineGroup = (name, from, line) => {
  const { x0 = 0, x1 = 0, z = 0, step = 1 } = line;
  const out = [];
  const s = Math.max(1e-3, Math.abs(step));
  const dir = x1 >= x0 ? 1 : -1;
  for (let x = x0, i = 0; dir * (x1 - x) >= -1e-9 && i < 256; x += dir * s, i += 1) {
    out.push(toPoint(`${name}.${i}`, { x: from.x + x, y: from.y, z: from.z + z, yaw: from.yaw }));
  }
  return out;
};

const barrierOf = (name, def, lookup) => {
  const axis = def.axis === 'x' ? 'x' : 'z';
  const at = evalExpr(def.at, lookup, axis);
  const out = { name, axis, at, outside: def.outside === -1 ? -1 : 1 };
  if (def.line) {
    const other = axis === 'z' ? 'x' : 'z';
    const centre = evalExpr(def.line.x ?? 0, lookup, other);
    const { gateHalf = 0, perSide = 0, section = 1 } = def.line;
    const sections = [];
    for (const side of [-1, 1]) {
      for (let i = 0; i < perSide; i += 1) {
        const c = centre + side * (gateHalf + section * (i + 0.5));
        sections.push(Object.freeze({ [other]: c, [axis]: at, side, i }));
      }
    }
    sections.sort((a, b) => a[other] - b[other]);
    Object.assign(out, { centre, gateHalf, section, sections: Object.freeze(sections) });
  }
  return Object.freeze(out);
};

/**
 * Resolves a LAYOUT spec. `opts.anchors` is the world anchor source (optional); the result
 * is frozen and total (finite with no anchors).
 */
export const resolveLayout = (spec = {}, { anchors = null } = {}) => {
  const A = new Map();
  for (const [name, def] of Object.entries(spec.anchors || {})) {
    A.set(name, toPoint(name, anchorOf(anchors, def.anchor ?? name, def.fallback || {})));
  }
  const P = resolvePoints(spec, A);
  const lookup = (name) => {
    const p = P.get(name);
    if (!p) throw new Error(`layout: unknown point ${name}`);
    return p;
  };
  if (typeof spec.derive === 'function') {
    const extra = spec.derive(Object.fromEntries(A), Object.fromEntries(P)) || {};
    for (const [name, v] of Object.entries(extra)) {
      P.set(name, finite(v) ? toPoint(name, { x: v, y: 0, z: v }) : toPoint(name, v || {}));
    }
  }
  const G = new Map();
  for (const [name, def] of Object.entries(spec.groups || {})) {
    const pts = Array.isArray(def)
      ? def.map((r) => lookup(layoutName(r)))
      : lineGroup(name, lookup(layoutName(def.from)), def.line || {});
    G.set(name, Object.freeze(Object.assign(pts, { name })));
  }
  const Z = new Map();
  for (const [name, def] of Object.entries(spec.zones || {})) {
    const p = lookup(layoutName(def.from));
    Z.set(name, Object.freeze({ name, x: p.x, y: p.y, z: p.z, radius: num(def.radius, 1) }));
  }
  const B = new Map();
  for (const [name, def] of Object.entries(spec.barriers || {})) {
    B.set(name, barrierOf(name, def, lookup));
  }
  const baseName = spec.base ?? A.keys().next().value;
  const baseY = baseName != null && P.has(baseName) ? P.get(baseName).y : 0;
  const miss = (kind, name) => {
    throw new Error(`layout: unknown ${kind} ${name}`);
  };
  return Object.freeze({
    baseY,
    anchors: Object.freeze(Object.fromEntries(A)),
    points: Object.freeze(Object.fromEntries(P)),
    groups: Object.freeze(Object.fromEntries(G)),
    zones: Object.freeze(Object.fromEntries(Z)),
    barriers: Object.freeze(Object.fromEntries(B)),
    point: (name) => P.get(layoutName(name)) ?? miss('point', name),
    group: (name) => G.get(layoutName(name)) ?? miss('group', name),
    zone: (name) => Z.get(layoutName(name)) ?? miss('zone', name),
    barrier: (name) => B.get(layoutName(name)) ?? miss('barrier', name),
    has: (name) => {
      const n = layoutName(name);
      return P.has(n) || G.has(n) || Z.has(n) || B.has(n);
    },
    /** Any named value: point, then group, zone, barrier; undefined when unknown. */
    get: (name) => {
      const n = layoutName(name);
      return P.get(n) ?? G.get(n) ?? Z.get(n) ?? B.get(n);
    },
  });
};

/** Every finite-number check failure in a resolved layout as `path` strings (tests). */
export const nonFinite = (L) => {
  const bad = [];
  const walk = (v, path) => {
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) bad.push(path);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    }
  };
  for (const key of ['anchors', 'points', 'groups', 'zones', 'barriers']) walk(L[key], key);
  walk(L.baseY, 'baseY');
  return bad;
};
