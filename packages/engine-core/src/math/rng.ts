/** Canonical deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
export const createMulberry32 = (seed: number, scramble = false): (() => number) => {
  let state = scramble ? (seed | 0) ^ 0x9e3779b9 : seed >>> 0;
  if (scramble && state === 0) state = 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
