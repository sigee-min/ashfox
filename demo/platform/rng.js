/**
 * Seeded random source for the viewer simulation platform. Sim code must draw every
 * random value from here (never Math.random) so a seed reproduces a run headless.
 */

const mulberry32 = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Mixes a salt (number or string) into a seed with an integer hash. */
const mixSeed = (seed, salt) => {
  let h = (seed >>> 0) ^ 0x9e3779b9;
  const text = String(salt ?? '');
  for (let i = 0; i < text.length; i += 1) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  return h >>> 0;
};

/** FNV-1a 32-bit hash of `String(salt)`. */
const hashSalt = (salt) => {
  const text = String(salt ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h >>> 0;
};

export const createRng = (seed = 1) => {
  const base = Number.isFinite(seed) ? Math.floor(seed) >>> 0 : 1;
  const next = mulberry32(base);
  const range = (a, b) => a + (b - a) * next();
  return {
    seed: base,
    next,
    range,
    int: (a, b) => {
      const lo = Math.ceil(Math.min(a, b));
      const hi = Math.floor(Math.max(a, b));
      return lo + Math.floor(next() * (hi - lo + 1));
    },
    pick: (arr) => (arr && arr.length ? arr[Math.floor(next() * arr.length)] : undefined),
    chance: (p) => next() < p,
    spread: (r) => (next() * 2 - 1) * r,
    fork: (salt) => createRng(mixSeed(base ^ Math.floor(next() * 4294967296), salt)),
    /**
     * Independent child stream keyed only by this rng's seed and `salt`: it never draws from
     * the parent, so the same base seed and salt give the same stream in any call order.
     */
    derive: (salt) => createRng(mixSeed(base, hashSalt(salt))),
  };
};
