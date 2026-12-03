/**
 * Formation slots (contract §6.4): pure maths, no state. `slots(kind, n, origin, facing,
 * spacing)` returns `n` world positions `{ x, z, yaw }` arranged around `origin` and facing
 * `facing`, a character yaw (kit convention: characters are authored facing -Z, so forward is
 * `forwardOf(yaw)`). Slot 0 is always the front-centre position, so losses reslot from the
 * back.
 */

import { forwardOf, yawTo } from '../util/math.js';

export const FORMATIONS = Object.freeze(['line', 'wedge', 'column', 'ring', 'box']);

const local = (kind, i, n, s) => {
  switch (kind) {
    case 'wedge': {
      // 0 at the tip, then alternating left/right one rank back each pair.
      if (i === 0) return [0, 0];
      const rank = Math.ceil(i / 2);
      const side = i % 2 === 1 ? -1 : 1;
      return [side * rank * s * 0.8, -rank * s * 0.9];
    }
    case 'column': {
      const col = i % 2;
      const row = Math.floor(i / 2);
      return [(col - 0.5) * s * (n > 1 ? 1 : 0), -row * s];
    }
    case 'ring': {
      if (n <= 1) return [0, 0];
      const a = (i / n) * Math.PI * 2;
      const r = Math.max(s, (s * n) / (Math.PI * 2));
      return [Math.sin(a) * r, Math.cos(a) * r];
    }
    case 'box': {
      const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
      const row = Math.floor(i / cols);
      const col = i % cols;
      const inRow = Math.min(cols, n - row * cols);
      return [(col - (inRow - 1) / 2) * s, -row * s];
    }
    default: {
      // line: centre first, then alternating outward.
      const k = Math.ceil(i / 2);
      const side = i % 2 === 1 ? -1 : 1;
      return [i === 0 ? 0 : side * k * s, 0];
    }
  }
};

/**
 * `n` slots for formation `kind` at `origin` ({x, z}) facing `facing` (radians); `spacing`
 * is the gap in metres. Unknown kinds fall back to `line`.
 */
export const slots = (kind, n, origin, facing = 0, spacing = 1.6) => {
  const count = Math.max(0, Math.floor(Number(n) || 0));
  const yaw = Number.isFinite(facing) ? facing : 0;
  const s = Number.isFinite(spacing) && spacing > 0 ? spacing : 1.6;
  const f = forwardOf(yaw);
  const fx = f.x;
  const fz = f.z;
  // Right-hand vector of the facing direction.
  const rx = -fz;
  const rz = fx;
  const ox = Number(origin?.x) || 0;
  const oz = Number(origin?.z) || 0;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const [lx, lz] = local(kind, i, count, s);
    out.push({ x: ox + rx * lx + fx * lz, z: oz + rz * lx + fz * lz, yaw });
  }
  return out;
};

/** Character yaw at `from` facing `to`; 0 when coincident. */
export const facingTo = (from, to) => {
  const dx = (to?.x ?? 0) - (from?.x ?? 0);
  const dz = (to?.z ?? 0) - (from?.z ?? 0);
  return dx === 0 && dz === 0 ? 0 : yawTo(dx, dz);
};
