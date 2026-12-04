/**
 * The one deterministic world encounter roll. The reference below and the Three.js, Godot and
 * Unity SDK helpers all draw from the same xorshift32 stream in the same order (entry, count,
 * spawn point) with the same count rule; the SDK texts interpolate these constants.
 */

/** Seed mix XORed into the caller's seed; also the state used when the mix yields 0. */
export const ENCOUNTER_SEED_MIX = 0x9e3779b9;
/** xorshift32 shift triple `(a, b, c)`: `s ^= s << a; s ^= s >>> b; s ^= s << c`. */
export const ENCOUNTER_XORSHIFT = [13, 17, 5] as const;

interface EncounterRollEntry {
  readonly model: string;
  readonly weight: number;
  readonly countMin: number;
  readonly countMax: number;
  readonly time: string;
  readonly crowd?: number;
}

interface EncounterRollZone {
  readonly name: string;
  readonly spawnPoints?: readonly (readonly [number, number, number])[];
  readonly encounter?: {
    readonly maxActive: number;
    readonly entries: readonly EncounterRollEntry[];
  };
}

interface EncounterRollResult {
  readonly model: string;
  readonly count: number;
  readonly position: readonly [number, number, number];
}

/** Uniform `[0, 1)` draws from the canonical xorshift32 stream for `seed`. */
const createEncounterRng = (seed: number): (() => number) => {
  let s = (Math.floor(seed) ^ ENCOUNTER_SEED_MIX) >>> 0;
  if (s === 0) s = ENCOUNTER_SEED_MIX;
  const [a, b, c] = ENCOUNTER_XORSHIFT;
  return () => {
    s = (s ^ (s << a)) >>> 0;
    s = (s ^ (s >>> b)) >>> 0;
    s = (s ^ (s << c)) >>> 0;
    return s / 4294967296;
  };
};

/**
 * Reference roll: filter entries by time, pick one by cumulative weight, draw the count in
 * `[countMin, countMax]` (always one draw), let `crowd > 0` override it, cap by
 * `maxActive > 0`, keep at least one, then pick a spawn point.
 */
export const rollWorldEncounter = (
  zone: EncounterRollZone,
  seed: number,
  timeOfDay: string,
): EncounterRollResult | null => {
  const pool = (zone.encounter?.entries ?? []).filter(
    (e) => timeOfDay === 'any' || e.time === 'any' || e.time === timeOfDay,
  );
  const spawns = zone.spawnPoints ?? [];
  if (pool.length === 0 || spawns.length === 0) return null;
  const next = createEncounterRng(seed);
  let total = 0;
  for (const e of pool) total += e.weight;
  let pick = next() * total;
  let chosen = pool[pool.length - 1]!;
  for (const e of pool) {
    if (pick < e.weight) {
      chosen = e;
      break;
    }
    pick -= e.weight;
  }
  const span = Math.max(0, chosen.countMax - chosen.countMin);
  const raw = chosen.countMin + Math.floor(next() * (span + 1));
  const desired = (chosen.crowd ?? 0) > 0 ? chosen.crowd! : raw;
  const maxActive = zone.encounter?.maxActive ?? 0;
  const count = Math.max(1, maxActive > 0 ? Math.min(maxActive, desired) : desired);
  const position = spawns[Math.floor(next() * spawns.length)]!;
  return { model: chosen.model, count, position };
};
