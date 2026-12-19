import type { WorldNightLight } from '../../../../compiler/world/contractWorldEnv';

/** True when world light descriptor carries finite positive energy and radius. */
export const isActiveSeedLight = (
  light: Pick<WorldNightLight, 'position' | 'intensity' | 'radius'>,
): boolean =>
  light.position.length === 3 &&
  light.position.every(Number.isFinite) &&
  Number.isFinite(light.intensity) &&
  light.intensity > 0 &&
  Number.isFinite(light.radius) &&
  light.radius > 0;

/**
 * Deduplicates and canonically sorts `[gx, ly, gz]` integer block-light seed triples so chunk
 * boundary emitters seed once with identical order across reordered builds, unload, and reload.
 */
export const canonicalizeSeedTriples = (seeds: readonly number[]): number[] => {
  const count = Math.floor(seeds.length / 3);
  if (count <= 1) return seeds.slice(0, count * 3);
  const packed: number[] = [];
  const seen = new Set<string>();
  const triples: (readonly [number, number, number])[] = [];
  for (let i = 0; i < count * 3; i += 3) {
    const gx = seeds[i]!;
    const ly = seeds[i + 1]!;
    const gz = seeds[i + 2]!;
    const key = `${gx},${ly},${gz}`;
    if (seen.has(key)) continue;
    seen.add(key);
    triples.push([gx, ly, gz]);
  }
  triples.sort((a, b) => a[2] - b[2] || a[0] - b[0] || a[1] - b[1]);
  for (const [gx, ly, gz] of triples) packed.push(gx, ly, gz);
  return packed;
};
