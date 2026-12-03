/**
 * Uniform spatial hash on the XZ plane (2 m cells). It is rebuilt once per step from an
 * id-ordered list, so every bucket holds entities in ascending id, and every query yields
 * candidates merged across cells in ascending id (D8). `each` yields cell-level candidates
 * (callers keep their exact distance predicates); `nearest`, `count` and `near` apply the
 * flat distance test `hypot(dx, dz) <= r` themselves.
 */

const OFFSET = 32768;
const SPAN = 65536;

const keyOf = (cx, cz) => (cx + OFFSET) * SPAN + (cz + OFFSET);
const byId = (a, b) => a.id - b.id;

export const createGrid = ({ cell = 2 } = {}) => {
  const buckets = new Map();
  const used = [];
  const scratch = [];
  let depth = 0;
  let size = 0;

  const cellOf = (v) => Math.floor(v / cell);

  const rebuild = (list) => {
    for (const b of used) b.length = 0;
    used.length = 0;
    size = 0;
    for (const e of list) {
      const p = e?.position;
      if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
      const cx = cellOf(p.x);
      const cz = cellOf(p.z);
      const key = keyOf(cx, cz);
      let b = buckets.get(key);
      if (!b) {
        b = Object.assign([], { cx, cz });
        buckets.set(key, b);
      }
      if (b.length === 0) used.push(b);
      b.push(e);
      size += 1;
    }
  };

  /** Candidates of the square around `pos` into a depth-local scratch array, id-sorted. */
  const gather = (pos, r) => {
    const out = scratch[depth] ?? (scratch[depth] = []);
    out.length = 0;
    const x0 = cellOf(pos.x - r);
    const x1 = cellOf(pos.x + r);
    const z0 = cellOf(pos.z - r);
    const z1 = cellOf(pos.z + r);
    const cells = (x1 - x0 + 1) * (z1 - z0 + 1);
    if (!Number.isFinite(cells) || cells > used.length) {
      for (const b of used) {
        if (b.cx < x0 || b.cx > x1 || b.cz < z0 || b.cz > z1) continue;
        for (const e of b) out.push(e);
      }
    } else {
      for (let cx = x0; cx <= x1; cx += 1) {
        for (let cz = z0; cz <= z1; cz += 1) {
          const b = buckets.get(keyOf(cx, cz));
          if (b) for (const e of b) out.push(e);
        }
      }
    }
    if (out.length > 1) out.sort(byId);
    return out;
  };

  const each = (pos, r, fn, filter = null) => {
    const list = gather(pos, r);
    depth += 1;
    try {
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i];
        if (!filter || filter(e)) fn(e);
      }
    } finally {
      depth -= 1;
    }
  };

  const within = (pos, r, e) => Math.hypot(e.position.x - pos.x, e.position.z - pos.z) <= r;

  return {
    cell,
    rebuild,
    each,
    nearest: (pos, r, filter = null) => {
      let best = null;
      each(
        pos,
        r,
        (e) => {
          const d = Math.hypot(e.position.x - pos.x, e.position.z - pos.z);
          if (d <= r && (!best || d < best.d)) best = { e, d };
        },
        filter,
      );
      return best;
    },
    count: (pos, r, filter = null) => {
      let n = 0;
      each(pos, r, (e) => (n += within(pos, r, e) ? 1 : 0), filter);
      return n;
    },
    near: (pos, r, out = []) => {
      out.length = 0;
      each(pos, r, (e) => within(pos, r, e) && out.push(e));
      return out;
    },
    get size() {
      return size;
    },
  };
};
