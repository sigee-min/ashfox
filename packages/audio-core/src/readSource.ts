import { readBank } from './banks';
import { soundSchemas } from './schema';
import {
  type ChirpSource,
  type Control,
  type FmSource,
  type GranularSource,
  type MaterialSource,
  type NoiseSource,
  type OscSource,
  type ParticlesSource,
  type ShockwaveSource,
  type SoundSource,
  type VocalSource,
  type WaveguideSource,
  type WhooshSource,
} from './contract';
import { readControl, readOptNum, readOptNums } from './readControl';
import { choice, soundBlock, fail, list, number } from './validate';

const VOWEL_TOKENS = new Set(['oo', 'ah', 'aa', 'eh', 'ee', 'ih', 'oh', 'uh', 'aw', 'er']);
const WAVEGUIDE_MODELS = ['string', 'blade', 'creak', 'pipe'] as const;

const readVowelTrajectory = (raw: unknown, path: string): string => {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 64) {
    return fail(path, 'expected non-empty vowel trajectory string');
  }
  const tokens = raw.split(/\s*->\s*|\s+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) {
    return fail(path, 'expected 1..8 vowel tokens');
  }
  for (const tok of tokens) {
    if (!VOWEL_TOKENS.has(tok)) {
      return fail(path, `unknown vowel "${tok}"`);
    }
  }
  return tokens.join(' -> ');
};

const readVocalFormants = (
  s: Record<string, unknown>,
  path: string,
): { readonly formants?: readonly Control[]; readonly bandwidths?: readonly number[] } => {
  const formants =
    s.formants !== undefined
      ? list(s.formants, 3, 4, `${path}.formants`).map((v, i) =>
          readControl(v, 150, 7000, `${path}.formants[${i}]`),
        )
      : undefined;
  const bandwidths =
    s.bandwidths !== undefined
      ? list(s.bandwidths, 3, 4, `${path}.bandwidths`).map((v, i) =>
          number(v, 40, 1500, `${path}.bandwidths[${i}]`),
        )
      : undefined;
  if (formants && bandwidths && bandwidths.length !== formants.length) {
    fail(`${path}.bandwidths`, `expected ${formants.length} bandwidths to match formants`);
  }
  return { formants, bandwidths };
};

const readVocalSource = (s: Record<string, unknown>, path: string): VocalSource => {
  soundBlock(s, soundSchemas.vocal, path);
  const pitch = readControl(s.pitch, 50, 1200, `${path}.pitch`);
  const vowels =
    s.vowels !== undefined ? readVowelTrajectory(s.vowels, `${path}.vowels`) : undefined;
  const { formants, bandwidths } = readVocalFormants(s, path);
  if (!vowels && !formants) fail(path, 'vocal requires vowels or formants');
  return {
    kind: 'vocal',
    pitch,
    ...(vowels !== undefined ? { vowels } : {}),
    ...(formants !== undefined ? { formants } : {}),
    ...(bandwidths !== undefined ? { bandwidths } : {}),
    ...readOptNums(s, path, [
      ['breath', 0, 1],
      ['jitter', 0, 1],
      ['roughness', 0, 1],
      ['growl', 0, 1],
      ['chest', 0, 1],
      ['nasal', 0, 1],
      ['rattle', 0, 1],
      ['bite', 0, 1],
    ]),
  };
};

const readChirpSource = (s: Record<string, unknown>, path: string): ChirpSource => {
  soundBlock(s, soundSchemas.chirp, path);
  return {
    kind: 'chirp',
    pitch: readControl(s.pitch, 300, 8000, `${path}.pitch`),
    brightness: readControl(s.brightness, 0, 1, `${path}.brightness`, true),
    ...readOptNums(s, path, [
      ['trillHz', 0, 100],
      ['trillCents', 0, 300],
      ['trillDepth', 0, 1],
      ['breath', 0, 0.3],
      ['jitterCents', 0, 80],
    ]),
  };
};

const readNoiseSource = (s: Record<string, unknown>, path: string): NoiseSource => {
  soundBlock(s, soundSchemas.noise, path);
  const color = choice(s.color, ['white', 'pink', 'brown'], `${path}.color`);
  return { kind: 'noise', color };
};

const readMaterialSource = (s: Record<string, unknown>, path: string): MaterialSource => {
  soundBlock(s, soundSchemas.material, path);
  const material = readBank('modal', s.material, `${path}.material`);
  const pitch = readControl(s.pitch, 20, 4000, `${path}.pitch`);
  const head = readOptNums(s, path, [
    ['size', 0.25, 4],
    ['hardness', 0, 1],
    ['damping', 0, 1],
    ['brightness', 0, 1],
  ]);
  const modes = s.modes !== undefined ? number(s.modes, 4, 32, `${path}.modes`, true) : undefined;
  const strike =
    s.strike !== undefined
      ? choice(s.strike, ['mallet', 'scrape', 'bounce'], `${path}.strike`)
      : undefined;
  const bounces =
    s.bounces !== undefined ? number(s.bounces, 1, 6, `${path}.bounces`, true) : undefined;
  if (bounces !== undefined && strike !== 'bounce') {
    fail(`${path}.bounces`, 'bounces requires strike = bounce');
  }
  return {
    kind: 'material',
    material,
    pitch,
    ...head,
    ...(modes !== undefined ? { modes } : {}),
    ...(strike !== undefined ? { strike } : {}),
    ...(bounces !== undefined ? { bounces } : {}),
    ...readOptNums(s, path, [
      ['twinBeat', 0, 1],
      ['splash', 0, 1],
      ['stereoSpread', 0, 1],
    ]),
  };
};

const readGranularSource = (s: Record<string, unknown>, path: string): GranularSource => {
  soundBlock(s, soundSchemas.granular, path);
  const texture = readBank('grain', s.texture, `${path}.texture`);
  const density = readControl(s.density, 1, 500, `${path}.density`, true);
  const grainMs = readOptNum(s, 'grainMs', 3, 150, path);
  const pitch =
    s.pitch !== undefined ? readControl(s.pitch, 60, 12000, `${path}.pitch`) : undefined;
  return {
    kind: 'granular',
    texture,
    density,
    ...(grainMs !== undefined ? { grainMs } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    ...readOptNums(s, path, [
      ['spread', 0, 1],
      ['burstiness', 0, 1],
      ['turbulence', 0, 1],
      ['stereoWidth', 0, 1],
      ['itdMs', 0, 0.6],
    ]),
  };
};

const readOscSource = (s: Record<string, unknown>, path: string): OscSource => {
  soundBlock(s, soundSchemas.osc, path);
  const waveform = choice(
    s.waveform,
    ['sine', 'triangle', 'saw', 'square', 'pulse'],
    `${path}.waveform`,
  );
  const pitch = readControl(s.pitch, 20, 12000, `${path}.pitch`);
  let pulseWidth: Control | undefined;
  if (s.pulseWidth !== undefined) {
    if (waveform !== 'pulse') fail(`${path}.pulseWidth`, 'pulseWidth requires pulse waveform');
    pulseWidth = readControl(s.pulseWidth, 0.05, 0.95, `${path}.pulseWidth`, true);
  }
  const unison =
    s.unison !== undefined ? number(s.unison, 1, 4, `${path}.unison`, true) : undefined;
  const detuneCents = readOptNum(s, 'detuneCents', 0, 50, path);
  return {
    kind: 'osc',
    waveform,
    pitch,
    ...(pulseWidth !== undefined ? { pulseWidth } : {}),
    ...(unison !== undefined ? { unison } : {}),
    ...(detuneCents !== undefined ? { detuneCents } : {}),
  };
};

const readFmSource = (s: Record<string, unknown>, path: string): FmSource => {
  soundBlock(s, soundSchemas.fm, path);
  return {
    kind: 'fm',
    pitch: readControl(s.pitch, 40, 3000, `${path}.pitch`),
    ratio: number(s.ratio, 0.25, 8, `${path}.ratio`),
    index: readControl(s.index, 0, 6, `${path}.index`, true),
    ...readOptNums(s, path, [
      ['vibratoHz', 0, 25],
      ['vibratoCents', 0, 100],
    ]),
  };
};

const readWhooshSource = (s: Record<string, unknown>, path: string): WhooshSource => {
  soundBlock(s, soundSchemas.whoosh, path);
  const velocity = readControl(s.velocity, 0, 4, `${path}.velocity`, true);
  const head = readOptNums(s, path, [
    ['thickness', 0.005, 2],
    ['doppler', 0, 1],
  ]);
  const sweepPan =
    s.sweepPan !== undefined ? readControl(s.sweepPan, -1, 1, `${path}.sweepPan`, true) : undefined;
  const noiseTone = readOptNum(s, 'noiseTone', 0, 1, path);
  return {
    kind: 'whoosh',
    velocity,
    ...head,
    ...(sweepPan !== undefined ? { sweepPan } : {}),
    ...(noiseTone !== undefined ? { noiseTone } : {}),
  };
};

const readWaveguideSource = (s: Record<string, unknown>, path: string): WaveguideSource => {
  soundBlock(s, soundSchemas.waveguide, path);
  return {
    kind: 'waveguide',
    model: choice(s.model, WAVEGUIDE_MODELS, `${path}.model`),
    pitch: readControl(s.pitch, 20, 8000, `${path}.pitch`),
    ...readOptNums(s, path, [
      ['damping', 0, 1],
      ['stiffness', 0, 1],
      ['bowPressure', 0, 1],
      ['brightness', 0, 1],
    ]),
  };
};

const readShockwaveSource = (s: Record<string, unknown>, path: string): ShockwaveSource => {
  soundBlock(s, soundSchemas.shockwave, path);
  return {
    kind: 'shockwave',
    pitch: readControl(s.pitch, 20, 2000, `${path}.pitch`),
    ...readOptNums(s, path, [
      ['riseMs', 0.1, 2],
      ['durationMs', 1, 30],
      ['pitchDropMs', 0.5, 100],
      ['punchMs', 1, 300],
      ['crackMs', 0.2, 100],
      ['tailMs', 1, 1000],
      ['punch', 0, 1],
      ['crack', 0, 1],
      ['tail', 0, 1],
      ['drive', 0, 4],
      ['stereoSpread', 0, 1],
    ]),
  };
};

const readParticlesSource = (s: Record<string, unknown>, path: string): ParticlesSource => {
  soundBlock(s, soundSchemas.particles, path);
  const texture = readBank('impulse', s.texture, `${path}.texture`);
  const density = readControl(s.density, 10, 4000, `${path}.density`, true);
  const impulseMs = readOptNum(s, 'impulseMs', 0.2, 3.5, path);
  const pitch =
    s.pitch !== undefined ? readControl(s.pitch, 150, 12000, `${path}.pitch`) : undefined;
  return {
    kind: 'particles',
    texture,
    density,
    ...(s.burst !== undefined ? { burst: number(s.burst, 1, 256, path + '.burst', true) } : {}),
    ...(impulseMs !== undefined ? { impulseMs } : {}),
    ...(pitch !== undefined ? { pitch } : {}),
    ...readOptNums(s, path, [
      ['spread', 0, 1.5],
      ['burstiness', 0, 1],
      ['crispness', 0, 1],
      ['stereoWidth', 0, 1],
    ]),
  };
};

const SOURCE_READERS = {
  noise: readNoiseSource,
  osc: readOscSource,
  fm: readFmSource,
  vocal: readVocalSource,
  chirp: readChirpSource,
  material: readMaterialSource,
  granular: readGranularSource,
  whoosh: readWhooshSource,
  waveguide: readWaveguideSource,
  shockwave: readShockwaveSource,
  particles: readParticlesSource,
} satisfies {
  [K in SoundSource['kind']]: (
    s: Record<string, unknown>,
    path: string,
  ) => Extract<SoundSource, { kind: K }>;
};

export const SOUND_SOURCE_KINDS = Object.freeze(Object.keys(SOURCE_READERS));

export const readSource = (value: unknown, path: string): SoundSource => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'expected source');
  const s = value as Record<string, unknown>;
  const kind = s.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(SOURCE_READERS, kind))
    return fail(path + '.kind', `unsupported source ${String(kind)}`);
  return SOURCE_READERS[kind as SoundSource['kind']](s, path);
};
