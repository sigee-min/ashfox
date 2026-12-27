export interface LifeGroundPoint {
  readonly x: number;
  readonly z: number;
}

/** Repeatable value in [0, 1) for one index of one named thing. */
export function lifeHash(id: string, n: number): number {
  let h = 2166136261 ^ n;
  for (let i = 0; i < id.length; i += 1) h = Math.imul(h ^ id.charCodeAt(i), 16777619);
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  return ((h ^ (h >>> 13)) >>> 0) / 4294967296;
}
