import { exceeds, isSoundDecimal, roundedScalar, type SoundScalar } from './scalar';
import { soundSchemas } from './schema';
import {
  SOUND_PROFILES,
  SPACE_PRESETS,
  type MasterSpec,
  type SoundRecipe,
  type SoundSequence,
  type SoundStep,
  type SoundVoice,
} from './contract';
import { validatePlan, type SoundBudget } from './plan';
import { readControl, readGainControl, readVoiceFilter } from './readControl';
import { readVoiceFx } from './readFx';
import { readSource } from './readSource';
import {
  MAX_SOUND_SEQUENCES,
  MAX_SEQUENCE_STEPS,
  bool,
  choice,
  soundBlock,
  fail,
  freeze,
  id,
  list,
  number,
  ordered,
  scalar,
} from './validate';

const VARY_BOUNDS = {
  timing: [-0.5, 0.5, 0, 0],
  pitchCents: [-1200, 1200, 0, 0],
  gain: [0, 2, 1, 1],
  duration: [0.25, 4, 1, 1],
} as const;
const DRIVE_MODES = ['tape', 'tube', 'grit', 'fold'] as const;
const DRIFT_TARGETS = ['gain', 'cutoff', 'pitch', 'pan'] as const;

const readOptNum = (
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  path: string,
): number | undefined =>
  record[key] !== undefined ? number(record[key], min, max, `${path}.${key}`) : undefined;

const readVaryRange = (
  vary: Record<string, unknown>,
  key: keyof typeof VARY_BOUNDS,
  at: string,
): readonly [number, number] => {
  const [min, max, defLo, defHi] = VARY_BOUNDS[key];
  if (vary[key] === undefined) return [defLo, defHi];
  const range = list(vary[key], 2, 2, `${at}.${key}`);
  const a = scalar(range[0], min, max, `${at}.${key}[0]`);
  const b = scalar(range[1], min, max, `${at}.${key}[1]`);
  if (exceeds(a, b)) fail(`${at}.${key}`, `minimum ${a} exceeds maximum ${b}`);
  return [roundedScalar(a), roundedScalar(b)];
};

const readStep = (
  rawStep: unknown,
  at: string,
  steps: Set<string>,
  voices: Set<string>,
  referenced: Set<string>,
): SoundStep => {
  const step = soundBlock(rawStep, soundSchemas.step, at);
  const stepId = id(step.id, at + '.id', steps);
  const voice = id(step.voice, at + '.voice');
  if (!voices.has(voice)) fail(at + '.voice', `unknown voice ${voice}`);
  referenced.add(voice);
  const vary =
    step.vary === undefined
      ? {
          timing: [0, 0] as const,
          pitchCents: [0, 0] as const,
          gain: [1, 1] as const,
          duration: [1, 1] as const,
        }
      : (() => {
          const v = soundBlock(step.vary, soundSchemas.vary, at + '.vary');
          return {
            timing: readVaryRange(v, 'timing', at + '.vary'),
            pitchCents: readVaryRange(v, 'pitchCents', at + '.vary'),
            gain: readVaryRange(v, 'gain', at + '.vary'),
            duration: readVaryRange(v, 'duration', at + '.vary'),
          };
        })();
  return {
    id: stepId,
    voice,
    at: number(step.at, 0, 30, at + '.at'),
    duration: number(step.duration, 0.02, 30, at + '.duration'),
    gain: step.gain === undefined ? 1 : number(step.gain, 0, 2, at + '.gain'),
    pitchCents:
      step.pitchCents === undefined ? 0 : number(step.pitchCents, -1200, 1200, at + '.pitchCents'),
    vary,
  };
};

const readVoiceEq = (raw: unknown, path: string): NonNullable<SoundVoice['eq']> => {
  const eq = soundBlock(raw, soundSchemas.eq, path);
  if (Object.keys(eq).length === 0) fail(path, 'eq requires at least one band');
  const out: {
    low?: { hz: number; db: number };
    mid?: { hz: number; db: number; q?: number };
    high?: { hz: number; db: number };
  } = {};
  if (eq.low !== undefined) {
    const low = soundBlock(eq.low, soundSchemas.low, `${path}.low`);
    out.low = {
      hz: number(low.hz, 20, 1000, `${path}.low.hz`),
      db: number(low.db, -18, 18, `${path}.low.db`),
    };
  }
  if (eq.mid !== undefined) {
    const mid = soundBlock(eq.mid, soundSchemas.mid, `${path}.mid`);
    const q = readOptNum(mid, 'q', 0.3, 10, `${path}.mid`);
    out.mid = {
      hz: number(mid.hz, 100, 8000, `${path}.mid.hz`),
      db: number(mid.db, -18, 18, `${path}.mid.db`),
      ...(q !== undefined ? { q } : {}),
    };
  }
  if (eq.high !== undefined) {
    const high = soundBlock(eq.high, soundSchemas.high, `${path}.high`);
    out.high = {
      hz: number(high.hz, 1000, 18000, `${path}.high.hz`),
      db: number(high.db, -18, 18, `${path}.high.db`),
    };
  }
  return out;
};

const readVoiceDrift = (raw: unknown, path: string, channels: 1 | 2) => {
  const d = soundBlock(raw, soundSchemas.drift, path);
  const target = choice(d.target, DRIFT_TARGETS, `${path}.target`);
  if (channels === 1 && target === 'pan') fail(`${path}.target`, 'pan drift requires channels = 2');
  const rate = readOptNum(d, 'rate', 0.05, 20, path);
  const seed =
    d.seed !== undefined ? number(d.seed, 1, 0xffffffff, `${path}.seed`, true) : undefined;
  return {
    depth: number(d.depth, 0, 1, `${path}.depth`),
    target,
    ...(rate !== undefined ? { rate } : {}),
    ...(seed !== undefined ? { seed } : {}),
  };
};

const readVoiceEntry = (
  raw: unknown,
  i: number,
  channels: 1 | 2,
  voiceIds: Set<string>,
): SoundVoice => {
  const p = `recipe.voices[${i}]`;
  const v = soundBlock(raw, soundSchemas.voice, p);
  const pan = v.pan !== undefined ? readControl(v.pan, -1, 1, p + '.pan', true) : undefined;
  if (pan !== undefined && channels === 1 && (typeof pan !== 'number' || pan !== 0))
    fail(p + '.pan', 'pan requires channels = 2');
  const voice: SoundVoice = {
    id: id(v.id, p + '.id', voiceIds),
    source: readSource(v.source, p + '.source'),
    gain: readGainControl(v.gain, p + '.gain'),
    ...(v.highpass !== undefined
      ? { highpass: readControl(v.highpass, 10, 10000, p + '.highpass') }
      : {}),
    ...(v.lowpass !== undefined
      ? { lowpass: readControl(v.lowpass, 20, 18000, p + '.lowpass') }
      : {}),
    ...(v.filter !== undefined ? { filter: readVoiceFilter(v.filter, p + '.filter') } : {}),
    ...(v.eq !== undefined ? { eq: readVoiceEq(v.eq, p + '.eq') } : {}),
    ...(v.drive !== undefined
      ? {
          drive:
            isSoundDecimal(v.drive) || typeof v.drive === 'number'
              ? number(v.drive, 0, 10, p + '.drive')
              : (() => {
                  const d = soundBlock(v.drive, soundSchemas.drive, p + '.drive');
                  return {
                    amount: number(d.amount, 0, 10, `${p}.drive.amount`),
                    mode: choice(d.mode, DRIVE_MODES, `${p}.drive.mode`),
                  };
                })(),
        }
      : {}),
    ...(v.exciter !== undefined
      ? {
          exciter: (() => {
            const e = soundBlock(v.exciter, soundSchemas.exciter, p + '.exciter');
            const freq = readOptNum(e, 'freq', 1200, 8000, p + '.exciter');
            const air = readOptNum(e, 'air', 0, 1, p + '.exciter');
            return {
              amount: number(e.amount, 0, 2, `${p}.exciter.amount`),
              ...(freq !== undefined ? { freq } : {}),
              ...(air !== undefined ? { air } : {}),
            };
          })(),
        }
      : {}),
    ...(v.fx !== undefined ? { fx: readVoiceFx(v.fx, p + '.fx') } : {}),
    ...(pan !== undefined ? { pan } : {}),
    ...(v.duck !== undefined
      ? {
          duck: (() => {
            const d = soundBlock(v.duck, soundSchemas.duck, p + '.duck');
            return {
              by: id(d.by, `${p}.duck.by`),
              amount: number(d.amount, 0, 1, `${p}.duck.amount`),
              releaseMs: number(d.releaseMs, 5, 2000, `${p}.duck.releaseMs`),
            };
          })(),
        }
      : {}),
    ...(v.drift !== undefined ? { drift: readVoiceDrift(v.drift, p + '.drift', channels) } : {}),
  };
  return voice;
};

const readSpace = (raw: unknown): SoundRecipe['space'] | undefined => {
  if (raw === undefined) return undefined;
  const s = soundBlock(raw, soundSchemas.space, 'recipe.space');
  if (Object.keys(s).length === 0)
    fail('recipe.space', 'space requires preset or at least one parameter');
  const preset =
    s.preset !== undefined ? choice(s.preset, SPACE_PRESETS, 'recipe.space.preset') : undefined;
  const mix = readOptNum(s, 'mix', 0, 0.7, 'recipe.space');
  const decay = readOptNum(s, 'decay', 0.03, 3.0, 'recipe.space');
  const damping = readOptNum(s, 'damping', 800, 16000, 'recipe.space');
  const size = readOptNum(s, 'size', 0.2, 3.0, 'recipe.space');
  const preDelayMs = readOptNum(s, 'preDelayMs', 0, 80, 'recipe.space');
  const width = readOptNum(s, 'width', 0, 1.5, 'recipe.space');
  return {
    ...(preset !== undefined ? { preset } : {}),
    ...(mix !== undefined ? { mix } : {}),
    ...(decay !== undefined ? { decay } : {}),
    ...(damping !== undefined ? { damping } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(preDelayMs !== undefined ? { preDelayMs } : {}),
    ...(width !== undefined ? { width } : {}),
  };
};

const readRecipeOutput = (raw: unknown, channels: 1 | 2): MasterSpec => {
  const output = soundBlock(raw, soundSchemas.master, 'recipe.output');
  const gainDb = number(output.gainDb, -48, 24, 'recipe.output.gainDb');
  const peakDb = number(output.peakDb, -12, -0.5, 'recipe.output.peakDb');
  const targetLufs = readOptNum(output, 'targetLufs', -30, -6, 'recipe.output');
  if (targetLufs !== undefined && gainDb !== 0)
    fail(
      'recipe.output.gainDb',
      'gain cannot be combined with target: target sets the loudness of the delivered PCM',
      'Remove `gain` from `master { ... }` or drop `target` to use a fixed gain.',
    );
  const punch = readOptNum(output, 'punch', -1, 1, 'recipe.output');
  const warmth = readOptNum(output, 'warmth', -1, 1, 'recipe.output');
  const air = readOptNum(output, 'air', -1, 1, 'recipe.output');
  const glue = readOptNum(output, 'glue', 0, 1, 'recipe.output');
  const width = readOptNum(output, 'width', 0, 1.5, 'recipe.output');
  if (channels === 1 && width !== undefined && width !== 1)
    fail('recipe.output.width', 'width requires channels = 2');
  const limit = output.limit !== undefined ? bool(output.limit, 'recipe.output.limit') : undefined;
  return {
    gainDb,
    peakDb,
    ...(targetLufs !== undefined ? { targetLufs } : {}),
    ...(punch !== undefined ? { punch } : {}),
    ...(warmth !== undefined ? { warmth } : {}),
    ...(air !== undefined ? { air } : {}),
    ...(glue !== undefined ? { glue } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
};

const readPlayback = (raw: unknown, duration: SoundScalar): SoundRecipe['playback'] => {
  const playback = raw as Record<string, unknown> | null;
  if (playback?.kind === 'oneshot') {
    soundBlock(playback, soundSchemas.oneshot, 'recipe.playback');
    return { kind: 'oneshot' };
  }
  if (playback?.kind === 'loop') {
    soundBlock(playback, soundSchemas.loop, 'recipe.playback');
    return {
      kind: 'loop',
      start: number(playback.start, 0, duration, 'recipe.playback.start'),
      end: number(playback.end, 0, duration, 'recipe.playback.end'),
      crossfade: number(playback.crossfade, 0.002, 1, 'recipe.playback.crossfade'),
    };
  }
  return fail('recipe.playback.kind', 'expected oneshot or loop');
};

export const readRecipeWithBudget = (
  input: unknown,
): { readonly recipe: SoundRecipe; readonly budget: SoundBudget } => {
  const root = soundBlock(input, soundSchemas.recipe, 'recipe');
  const recipeId = id(root.id, 'recipe.id');
  const profile = choice(root.profile, SOUND_PROFILES, 'recipe.profile');
  const duration = scalar(root.duration, 0.05, 30, 'recipe.duration');
  number(root.sample_rate, 48000, 48000, 'recipe.sample_rate');
  const channels =
    root.channels === undefined
      ? 2
      : (number(root.channels, 1, 2, 'recipe.channels', true) as 1 | 2);
  const seed = number(root.seed, 1, 0xffffffff, 'recipe.seed', true);
  const space = readSpace(root.space);
  const voiceIds = new Set<string>();
  const rawVoices = list(root.voices, 1, 16, 'recipe.voices');
  const voices = new Array<SoundVoice>(rawVoices.length);
  ordered(rawVoices).forEach(({ raw, index: i }) => {
    voices[i] = readVoiceEntry(raw, i, channels, voiceIds);
  });
  const seqIds = new Set<string>();
  const referenced = new Set<string>();
  const checked = new Map<unknown[], readonly SoundStep[]>();
  const sequences: SoundSequence[] = ordered(
    list(root.sequences, 1, MAX_SOUND_SEQUENCES, 'recipe.sequences'),
  ).map(({ raw, index: i }) => {
    const p = `recipe.sequences[${i}]`;
    const s = soundBlock(raw, soundSchemas.sequence, p);
    const seqId = id(s.id, p + '.id', seqIds);
    const start = number(s.start, 0, 30, p + '.start');
    const r =
      s.repeat === undefined
        ? { count: 1, period: 0 }
        : soundBlock(s.repeat, soundSchemas.repeat, p + '.repeat');
    const count = number(r.count, 1, 64, p + '.repeat.count', true);
    const period = number(
      r.period,
      count === 1 ? 0 : 1 / 48000,
      count === 1 ? 0 : 30,
      p + '.repeat.period',
    );
    const rawSteps = list(s.steps, 1, MAX_SEQUENCE_STEPS, p + '.steps');
    let steps = checked.get(rawSteps);
    if (!steps) {
      const stepIds = new Set<string>();
      steps = ordered(rawSteps).map(({ raw: rawStep, index: j }) =>
        readStep(rawStep, `${p}.steps[${j}]`, stepIds, voiceIds, referenced),
      );
      checked.set(rawSteps, steps);
    }
    return { id: seqId, start, repeat: { count, period }, steps };
  });
  for (const voice of voiceIds) {
    if (!referenced.has(voice))
      fail(
        `recipe.voices[${voices.findIndex((v) => v.id === voice)}].id`,
        `unreferenced voice ${voice}`,
      );
  }
  const variantIds = new Set<string>();
  const variants = ordered(list(root.variants, 1, 8, 'recipe.variants')).map(
    ({ raw, index: i }) => {
      const p = `recipe.variants[${i}]`;
      const v = soundBlock(raw, soundSchemas.variant, p);
      return {
        id: id(v.id, p + '.id', variantIds),
        seed: number(v.seed, 1, 0xffffffff, p + '.seed', true),
      };
    },
  );
  const normalized: SoundRecipe = {
    id: recipeId,
    profile,
    duration: roundedScalar(duration),
    sample_rate: 48000,
    channels,
    seed,
    ...(space !== undefined ? { space } : {}),
    variants,
    output: readRecipeOutput(root.output, channels),
    voices,
    sequences,
    playback: readPlayback(root.playback, duration),
  };
  const budget = validatePlan(normalized);
  return { recipe: freeze(normalized) as SoundRecipe, budget };
};

export const readRecipe = (input: unknown): SoundRecipe => readRecipeWithBudget(input).recipe;
