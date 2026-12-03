/**
 * Ballistic solvers moved verbatim from the siege util and allies (contract §6.2):
 * `solveBallistic`, `solveLead`, `arcHeightAt` and `aimShot` (siege `aimBolt`, generalised
 * to any barrier: it re-solves with the high arc when a low shot from the inside would clip
 * the barrier top on its way to an outside target).
 */

/** Gravity of a shot def: `false` → 0, a number as given, else 9.81. */
export const gravityOf = (spec) =>
  spec?.gravity === false ? 0 : typeof spec?.gravity === 'number' ? spec.gravity : 9.81;

/**
 * Low-angle ballistic launch from `from` to `to` ([x,y,z]) at `speed` under gravity `g`.
 * Returns `{ v:[x,y,z], t }` or null when out of range.
 */
export const solveBallistic = (from, to, speed, g, high = false) => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const d = Math.hypot(dx, dz);
  if (d < 1e-3) return null;
  const v2 = speed * speed;
  const disc = v2 * v2 - g * (g * d * d + 2 * dy * v2);
  if (disc < 0) return null;
  const angle = Math.atan((v2 + (high ? 1 : -1) * Math.sqrt(disc)) / (g * d));
  const vh = speed * Math.cos(angle);
  return { v: [(dx / d) * vh, speed * Math.sin(angle), (dz / d) * vh], t: d / vh };
};

/** Ballistic solve that leads a moving target (`velocity` {x,z}) over two iterations. */
export const solveLead = (from, target, aimY, speed, g, high = false) => {
  let aim = [target.position.x, target.position.y + aimY, target.position.z];
  let sol = solveBallistic(from, aim, speed, g, high);
  for (let i = 0; i < 2 && sol; i += 1) {
    const v = target.velocity || { x: 0, z: 0 };
    const t = sol.t;
    aim = [target.position.x + v.x * t, target.position.y + aimY, target.position.z + v.z * t];
    sol = solveBallistic(from, aim, speed, g, high) || sol;
  }
  return sol;
};

/** Height of a ballistic shot `sol` launched at `from` when it has covered `dist` metres. */
export const arcHeightAt = (from, sol, dist, g) => {
  const vh = Math.hypot(sol.v[0], sol.v[2]) || 1;
  const t = dist / vh;
  return from[1] + sol.v[1] * t - 0.5 * g * t * t;
};

/** Straight (gravity-free) velocity from `from` to `to` at `speed`, or null. */
export const solveStraight = (from, to, speed) => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const dz = to[2] - from[2];
  const d = Math.hypot(dx, dy, dz);
  if (d < 1e-3) return null;
  return { v: [(dx / d) * speed, (dy / d) * speed, (dz / d) * speed], t: d / speed };
};

/**
 * Siege `aimBolt`, generalised: leads `target` from `from` and, when `barrier`
 * (`{ axis, at, outside }`) separates an inside shooter (`shooterPos`) from an outside
 * target, re-solves high if the low arc would pass the barrier line below `wallTop`.
 */
export const aimShot = (from, target, opts = {}) => {
  const { speed, g, aimY = 1.1, high = false, barrier = null, shooterPos = null } = opts;
  let sol = solveLead(from, target, aimY, speed, g, high);
  if (!sol || high || !barrier) return sol;
  const axis = barrier.axis === 'x' ? 'x' : 'z';
  const out = barrier.outside === -1 ? -1 : 1;
  const outside = (p) => (out > 0 ? p[axis] > barrier.at : p[axis] < barrier.at);
  const shooter = shooterPos ?? { x: from[0], y: from[1], z: from[2] };
  if (outside(target.position) && !outside(shooter)) {
    const ai = axis === 'x' ? 0 : 2;
    const toLine = Math.max(0, out > 0 ? barrier.at - from[ai] : from[ai] - barrier.at);
    const va = Math.abs(sol.v[ai]) || 1;
    const dist = (toLine / va) * Math.hypot(sol.v[0], sol.v[2]);
    const top = opts.wallTop ?? barrier.top ?? -Infinity;
    if (arcHeightAt(from, sol, dist, g) < top) sol = solveLead(from, target, aimY, speed, g, true);
  }
  return sol;
};
