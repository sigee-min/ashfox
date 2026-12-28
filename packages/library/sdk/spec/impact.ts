/** Host simulation ticks throughout. Preserve crossing order (including ties) from the
 * cue owner. Seek retires pending work and reconciles without emitting past points.
 * Only the host judges hits and applies hitstop or camera feedback. */
import { LOOK_QUALITY_TIERS } from './look.ts';
import { isWireRecord, isWireWhole, wireRecordError, wireOptional, wireRequired } from './wire.ts';
import type { GameAssetWire, GameSoundVariant } from './gameManifest.ts';

/** Each emitter generation accepts delayed and tied occurrences in submission order.
 * At capacity a later tick can retire the oldest tick with completed work.
 * Keep live keys pinned. Reject overflow and unknown keys at or below the retired
 * tick as unavailable, even after a seek. Deadlines only govern delivery. */
export const IMPACT_REPLAY_LIMIT = 1024;

type ImpactVector = readonly [number, number, number];

export interface PlayImpact {
  readonly instance: string;
  readonly generation: number;
  /** Absent for direct host hits. */
  readonly cue?: Readonly<{ clip: string; cycle: number; edge: string }>;
  readonly eventId: string;
  readonly occurrence: number;
  readonly tick: number;
  readonly seed: number;
  readonly deadline: number;
  readonly point: ImpactVector;
  readonly normal: ImpactVector;
  readonly attachment: 'world' | 'root' | 'socket';
  readonly socket?: string;
  readonly weapon: string;
  readonly surface: string;
  /** Metres per second and linear [0,1] intensity. */
  readonly speed: number;
  readonly intensity: number;
}

export interface ImpactSound {
  readonly sound: GameAssetWire['id'];
  /** Omission selects seeded shuffle without replacement. */
  readonly variant?: GameSoundVariant['id'];
  readonly category: keyof typeof IMPACT_VOICE_LIMITS;
  readonly gain: number;
  readonly cents: number;
  readonly cooldownTicks: number;
  readonly priority: number;
  readonly concurrency: number;
}

export interface ImpactResponse {
  /** null declares silence. An empty layer list is a missing binding. */
  readonly sounds: readonly ImpactSound[] | null;
  readonly effect: GameAssetWire['id'] | null;
  readonly flash: Readonly<{ color: ImpactVector; lumens: number; ticks: number }> | null;
  readonly hitstopTicks: number;
  readonly shake: Readonly<{ amplitude: number; ticks: number }> | null;
}

export interface ImpactBinding {
  readonly weapon: string;
  readonly surface: string;
  /** Strictly increasing speed knots. Clamp endpoints, blend adjacent gains linearly,
   * take discrete feedback from the nearer knot (upper on ties). */
  readonly bands: readonly (ImpactResponse & { readonly speed: number })[];
}

function impactEvent(input: PlayImpact) {
  const {
    instance,
    generation,
    eventId,
    occurrence,
    tick,
    seed,
    deadline,
    point,
    normal,
    speed,
    intensity,
  } = input;
  if (
    ![instance, eventId, input.weapon, input.surface].every(Boolean) ||
    ![generation, occurrence, tick, seed, deadline].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    seed > 0xffffffff ||
    deadline < tick
  )
    throw new Error('Invalid impact identity or deadline');
  if (
    point.length !== 3 ||
    !point.every(Number.isFinite) ||
    normal.length !== 3 ||
    Math.abs(Math.hypot(...normal) - 1) > 1e-5 ||
    !normal.every(Number.isFinite)
  )
    throw new Error('Impact requires a finite point and unit normal');
  if (input.attachment === 'socket' ? !input.socket : input.socket !== undefined)
    throw new Error('Invalid impact socket binding');
  if (!(speed >= 0 && Number.isFinite(speed) && intensity >= 0 && intensity <= 1))
    throw new Error('Invalid impact speed or intensity');
  const { cue } = input;
  if (cue && (!cue.clip || !cue.edge || !Number.isSafeInteger(cue.cycle) || cue.cycle < 0))
    throw new Error('Invalid impact cue');
  const key = JSON.stringify([
    cue?.clip,
    cue?.cycle,
    cue?.edge,
    instance,
    generation,
    eventId,
    occurrence,
    tick,
    seed,
  ]);
  return Object.freeze({
    ...input,
    cue: cue && Object.freeze({ ...cue }),
    key,
    point: Object.freeze([...point] as const),
    normal: Object.freeze([...normal] as const),
  });
}

/** Resolve against validated pack bindings. Resource lookup is metadata-only.
 * No partial dispatch on a miss. Commit key once per generation before loading. */
export function resolveImpact(
  input: PlayImpact,
  matrix: readonly ImpactBinding[],
  bound: (kind: 'sound' | 'vfx', id: string, variant?: string) => boolean,
) {
  const event = impactEvent(input);
  const { weapon, surface, speed, intensity } = event;
  const bands = matrix.find((b) => b.weapon === weapon && b.surface === surface)?.bands;
  if (!bands?.length) throw new Error(`Missing impact binding ${weapon}/${surface}`);
  const i = bands.findIndex((b) => b.speed >= speed);
  const hi = bands[i < 0 ? bands.length - 1 : i];
  const lo = i > 0 ? bands[i - 1] : hi;
  const mix = lo === hi ? 1 : (speed - lo.speed) / (hi.speed - lo.speed);
  const { effect, flash, hitstopTicks, shake } = mix < 0.5 ? lo : hi;
  if (effect !== null && !bound('vfx', effect)) throw new Error(`Missing vfx ${effect}`);
  const sounds: ImpactSound[] = [];
  for (const [band, weight] of [
    [lo, 1 - mix],
    [hi, mix],
  ] as const) {
    if (!weight || band.sounds === null) continue;
    if (!band.sounds.length) throw new Error(`Missing sound layers ${weapon}/${surface}`);
    for (const layer of band.sounds) {
      if (!bound('sound', layer.sound, layer.variant))
        throw new Error(`Missing sound ${layer.sound}/${layer.variant ?? '*'}`);
      sounds.push({ ...layer, gain: layer.gain * weight * intensity });
    }
  }
  const response: ImpactResponse = {
    sounds: sounds.length ? sounds : null,
    effect,
    flash,
    hitstopTicks,
    shake,
  };
  return { event, response };
}

/** Recheck pending work on completion. Pause freezes the host tick and active
 * playback. Only wait is retryable. Cancel, seek, replacement and disposal stop
 * owned voices/effects and invalidate completions. Deadline is inclusive. */
export function impactDelivery(
  event: Pick<PlayImpact, 'tick' | 'deadline'>,
  now: number,
  state:
    'ready' | 'loading' | 'paused' | 'cancelled' | 'disposed' | 'seek' | 'replaced' | 'duplicate',
) {
  if (state !== 'ready' && state !== 'loading' && state !== 'paused') return state;
  if (now > event.deadline) return 'expired';
  return now < event.tick || state !== 'ready' ? 'wait' : 'play';
}

export interface ImpactBag {
  readonly remaining: readonly string[];
  readonly last: string;
}

/** One bag per (instance,generation,sound) in manifest order. Advance only for
 * admitted layers in event order, never in decode completion order. Refill with
 * wrapping u32 LCG and descending Fisher-Yates. Explicit picks consume their slot if still present. */
export function impactVariant(
  variants: readonly string[],
  seed: number,
  bag?: ImpactBag,
  explicit?: string,
): ImpactBag {
  if (explicit !== undefined) {
    if (!variants.includes(explicit)) throw new Error(`Missing variant ${explicit}`);
    return { remaining: bag?.remaining.filter((id) => id !== explicit) ?? [], last: explicit };
  }
  if (!variants.length) throw new Error('Missing sound variants');
  const remaining = bag?.remaining.length ? [...bag.remaining] : [...variants];
  if (!bag?.remaining.length) {
    for (let i = remaining.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      [remaining[i], remaining[j]] = [remaining[j], remaining[i]];
    }
  }
  if (remaining.length > 1 && remaining[0] === bag?.last)
    [remaining[0], remaining[1]] = [remaining[1], remaining[0]];
  return { last: remaining[0], remaining: remaining.slice(1) };
}

export interface ImpactVoice {
  readonly id: string;
  readonly emitter: string;
  readonly layer: ImpactSound;
  readonly tick: number;
  readonly distance: number;
}

/** Input voices in admission order, emitter scoped to instance and generation.
 * Last admitted tick is per emitter/sound even after release. Narrowest full
 * pool wins. Steal lowest priority, farthest, oldest, then earliest admission.
 * The incoming voice loses if lower priority or farther at equal priority. */
export function impactAdmission(
  next: ImpactVoice,
  active: readonly ImpactVoice[],
  lastTick: number | undefined,
  globalLimit: number,
  categoryLimit: number,
) {
  const { layer, tick } = next;
  if (lastTick !== undefined && tick - lastTick < layer.cooldownTicks) return 'cooldown';
  if (globalLimit <= 0 || categoryLimit <= 0 || layer.concurrency <= 0) return 'refused';
  const category = active.filter((v) => v.layer.category === layer.category);
  const local = category.filter((v) => v.emitter === next.emitter && v.layer.sound === layer.sound);
  const pool =
    local.length >= layer.concurrency
      ? local
      : category.length >= categoryLimit
        ? category
        : active.length >= globalLimit
          ? active
          : null;
  if (!pool) return 'play';
  const rank = (a: ImpactVoice, b: ImpactVoice) =>
    a.layer.priority - b.layer.priority || b.distance - a.distance || a.tick - b.tick;
  const victim = pool.reduce((a, b) => (rank(a, b) <= 0 ? a : b));
  return rank(next, victim) < 0 ? 'refused' : { steal: victim.id };
}

/** The sidecar carries only response data. Sound and effect files remain owned by the catalog. */
export interface ImpactMatrix {
  /** Sound-bearing foot contacts only. Reach is the sole tolerance in metres. */
  readonly footsteps?: Readonly<{
    action: string;
    water: string;
    reach: number;
    intensity: number;
    seed: number;
    slack: number;
  }>;
  readonly budgets: Readonly<Partial<Record<ImpactSound['category'], number>>>;
  readonly bindings: readonly ImpactBinding[];
}

export const IMPACT_VOICE_LIMITS = Object.freeze({
  SFX: 24,
  Impact: 24,
  Foley: 12,
  UI: 8,
  Ambience: LOOK_QUALITY_TIERS.ultra.ambientVoicesMax,
});
export const IMPACT_CATEGORIES = Object.keys(IMPACT_VOICE_LIMITS) as ImpactSound['category'][];
type ImpactAsset = Pick<GameAssetWire, 'id' | 'kind'>;
type ImpactFailure = (message: string, site: unknown) => never;

function checkImpactBand(
  raw: unknown,
  assets: ReadonlyMap<string, ImpactAsset>,
  fail: ImpactFailure,
) {
  if (!isWireRecord(raw)) return fail('Expected impact band', raw);
  const nullable = (key: string, kind: 'list' | 'record' | 'text') =>
    raw[key] === null ? wireRequired('const', null) : wireRequired(kind);
  const error = wireRecordError(
    raw,
    {
      speed: wireRequired('nonneg'),
      hitstopTicks: wireRequired('index'),
      sounds: nullable('sounds', 'list'),
      effect: nullable('effect', 'text'),
      flash: nullable('flash', 'record'),
      shake: nullable('shake', 'record'),
    },
    'impact band',
    true,
  );
  if (error) fail(error, raw);
  if (raw.effect !== null && assets.get(String(raw.effect))?.kind !== 'vfx')
    fail('Missing impact effect ' + raw.effect, raw);
  if (raw.flash !== null) {
    const error = wireRecordError(
      raw.flash,
      {
        color: wireRequired('vec3'),
        lumens: wireRequired('positive'),
        ticks: wireRequired('count'),
      },
      'flash',
      true,
    );
    if (error || (raw.flash as { color: number[] }).color.some((n) => n < 0))
      fail(error ?? 'Negative flash color', raw);
  }
  if (raw.shake !== null) {
    const error = wireRecordError(
      raw.shake,
      { amplitude: wireRequired('nonneg'), ticks: wireRequired('count') },
      'shake',
      true,
    );
    if (error) fail(error, raw);
  }
  if (Array.isArray(raw.sounds) && !raw.sounds.length) fail('Declare silence explicitly', raw);
  return raw as ImpactBinding['bands'][number] & typeof raw;
}

function checkImpactLayer(
  layer: ImpactSound,
  assets: ReadonlyMap<string, ImpactAsset>,
  fail: ImpactFailure,
) {
  const error = wireRecordError(
    layer,
    {
      sound: wireRequired('text'),
      variant: wireOptional('text'),
      category: wireRequired('enum', IMPACT_CATEGORIES),
      gain: wireRequired('nonneg'),
      cents: wireRequired('finite'),
      cooldownTicks: wireRequired('index'),
      priority: wireRequired('index'),
      concurrency: wireRequired('count'),
    },
    'impact sound',
    true,
  );
  if (error) fail(error, layer);
  const asset = assets.get(layer.sound);
  if (
    asset?.kind !== 'sound' ||
    !('variants' in asset) ||
    !Array.isArray(asset.variants) ||
    !asset.variants.some(
      (v: GameSoundVariant) => layer.variant === undefined || v.id === layer.variant,
    )
  )
    fail('Missing impact sound ' + layer.sound + '/' + (layer.variant ?? '*'), layer);
}

/** Validate both endpoints together because interpolation admits both sets of layers. */
function checkImpactBands(
  bands: readonly unknown[],
  budgets: ImpactMatrix['budgets'],
  assets: ReadonlyMap<string, ImpactAsset>,
  fail: ImpactFailure,
) {
  let previous: ImpactBinding['bands'][number] | undefined;
  for (const raw of bands) {
    const band = checkImpactBand(raw, assets, fail);
    if (previous && previous.speed >= band.speed) fail('Expected increasing impact speeds', raw);
    const counts = new Map<string, number>();
    for (const layer of band.sounds ?? []) checkImpactLayer(layer, assets, fail);
    for (const layer of [...(previous?.sounds ?? []), ...(band.sounds ?? [])]) {
      const count = (counts.get(layer.category) ?? 0) + 1;
      counts.set(layer.category, count);
      if (Math.max(count, layer.concurrency) > (budgets[layer.category] ?? 0))
        fail('Exceeded impact budget for ' + layer.category, layer);
    }
    previous = band;
  }
}

export function readImpactMatrix(
  value: unknown,
  catalog: readonly ImpactAsset[],
  fail: ImpactFailure = (message) => {
    throw new Error(message);
  },
): ImpactMatrix {
  const error = wireRecordError(
    value,
    {
      budgets: wireRequired('record'),
      bindings: wireRequired('list'),
      footsteps: wireOptional('record'),
    },
    'impacts',
    true,
  );
  if (error) fail(error, value);
  const matrix = value as ImpactMatrix;
  for (const [key, n] of Object.entries(matrix.budgets))
    if (
      !Object.hasOwn(IMPACT_VOICE_LIMITS, key) ||
      !isWireWhole(n, 1) ||
      n > IMPACT_VOICE_LIMITS[key as ImpactSound['category']]
    )
      fail('Invalid impact budget ' + key, matrix.budgets);
  if (!matrix.bindings.length) fail('Missing impact bindings', value);
  const assets = new Map(catalog.map((a) => [a.id, a]));
  const seen = new Set<string>();
  for (const binding of matrix.bindings) {
    const error = wireRecordError(
      binding,
      { weapon: wireRequired('text'), surface: wireRequired('text'), bands: wireRequired('list') },
      'impact binding',
      true,
    );
    if (error) fail(error, binding);
    const key = JSON.stringify([binding.weapon, binding.surface]);
    if (seen.has(key) || !binding.bands.length)
      fail('Duplicate or empty impact binding ' + key, binding);
    seen.add(key);
    checkImpactBands(binding.bands, matrix.budgets, assets, fail);
  }
  const steps = matrix.footsteps;
  if (steps) {
    const problem = wireRecordError(
      steps,
      {
        action: wireRequired('text'),
        water: wireRequired('text'),
        reach: wireRequired('positive'),
        intensity: wireRequired('nonneg'),
        seed: wireRequired('index'),
        slack: wireRequired('index'),
      },
      'footsteps',
      true,
    );
    if (
      problem ||
      steps.seed > 0xffffffff ||
      steps.intensity > 1 ||
      !seen.has(JSON.stringify([steps.action, steps.water]))
    )
      fail(problem ?? 'Invalid footstep policy or missing water response', steps);
  }
  return matrix;
}
