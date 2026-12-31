import {
  blockSchema,
  type DeclSchema,
  type DesignUnit,
  type FieldType,
} from '@ashfox/internal-contracts';
import { SOUND_BANDS } from './contract';
export const soundSchemas = Object.freeze({
  vary: blockSchema('sound.vary', [], ['timing', 'pitchCents', 'gain', 'duration']),
  step: blockSchema(
    'sound.step',
    ['id', 'voice', 'at', 'duration'],
    ['gain', 'pitchCents', 'vary'],
  ),
  sequence: blockSchema('sound.sequence', ['id', 'start', 'steps'], ['repeat', 'layer']),
  repeat: blockSchema('sound.repeat', ['count', 'period']),
  oneshot: blockSchema('sound.oneshot', ['kind']),
  loop: blockSchema('sound.loop', ['kind', 'start', 'end', 'crossfade']),
  eq: blockSchema('sound.eq', [], ['low', 'mid', 'high']),
  low: blockSchema('sound.low', ['hz', 'db']),
  mid: blockSchema('sound.mid', ['hz', 'db'], ['q']),
  high: blockSchema('sound.high', ['hz', 'db']),
  drive: blockSchema('sound.drive', ['amount', 'mode']),
  exciter: blockSchema('sound.exciter', ['amount'], ['freq', 'air']),
  body: blockSchema('sound.body', ['rate', 'left', 'wet'], ['right', 'attack', 'sustain']),
  duck: blockSchema('sound.duck', ['by', 'amount', 'releaseMs']),
  drift: blockSchema('sound.drift', ['depth', 'target'], ['rate', 'seed']),
  voice: blockSchema(
    'sound.voice',
    ['id', 'source', 'gain'],
    [
      'excitation',
      'highpass',
      'lowpass',
      'filter',
      'eq',
      'drive',
      'exciter',
      'body',
      'fx',
      'pan',
      'duck',
      'drift',
    ],
  ),
  space: blockSchema(
    'sound.space',
    [],
    ['preset', 'mix', 'decay', 'damping', 'size', 'preDelayMs', 'width'],
  ),
  master: blockSchema(
    'sound.master',
    ['gainDb', 'peakDb'],
    ['targetLufs', 'punch', 'warmth', 'air', 'glue', 'width', 'limit'],
  ),
  variant: blockSchema('sound.variant', ['id', 'seed']),
  recipe: blockSchema(
    'sound.recipe',
    [
      'id',
      'profile',
      'duration',
      'sample_rate',
      'seed',
      'variants',
      'output',
      'voices',
      'sequences',
      'playback',
    ],
    ['channels', 'space', 'scoring', 'sfx'],
  ),
  chorus: blockSchema('sound.chorus', ['kind', 'mix'], ['rate', 'depth']),
  phaser: blockSchema('sound.phaser', ['kind', 'mix'], ['rate', 'stages']),
  delay: blockSchema('sound.delay', ['kind', 'mix', 'timeMs'], ['feedback', 'damping', 'pingPong']),
  shimmer: blockSchema('sound.shimmer', ['kind', 'mix'], ['feedback', 'shiftSemitones']),
  point: blockSchema('sound.point', ['at', 'value'], ['easing']),
  control: blockSchema('sound.control', ['domain', 'interpolation', 'points']),
  ad: blockSchema('sound.ad', ['env', 'attack'], ['peak', 'curve']),
  adsr: blockSchema(
    'sound.adsr',
    ['env', 'attack', 'decay', 'sustain', 'release'],
    ['peak', 'curve'],
  ),
  filter: blockSchema('sound.filter', ['kind', 'cutoff'], ['q']),
  vocal: blockSchema(
    'sound.vocal',
    ['kind', 'pitch'],
    [
      'vowels',
      'formants',
      'bandwidths',
      'breath',
      'jitter',
      'roughness',
      'growl',
      'chest',
      'nasal',
      'rattle',
      'bite',
    ],
  ),
  chirp: blockSchema(
    'sound.chirp',
    ['kind', 'pitch', 'brightness'],
    ['trillHz', 'trillCents', 'trillDepth', 'breath', 'jitterCents'],
  ),
  noise: blockSchema('sound.noise', ['kind', 'color']),
  material: blockSchema(
    'sound.material',
    ['kind', 'material', 'pitch'],
    [
      'size',
      'hardness',
      'damping',
      'brightness',
      'modes',
      'strike',
      'bounces',
      'twinBeat',
      'splash',
      'stereoSpread',
    ],
  ),
  granular: blockSchema(
    'sound.granular',
    ['kind', 'texture', 'density'],
    ['grainMs', 'pitch', 'spread', 'burstiness', 'turbulence', 'stereoWidth', 'itdMs'],
  ),
  osc: blockSchema(
    'sound.osc',
    ['kind', 'waveform', 'pitch'],
    ['pulseWidth', 'unison', 'detuneCents'],
  ),
  fm: blockSchema('sound.fm', ['kind', 'pitch', 'ratio', 'index'], ['vibratoHz', 'vibratoCents']),
  whoosh: blockSchema(
    'sound.whoosh',
    ['kind', 'velocity'],
    ['thickness', 'doppler', 'sweepPan', 'noiseTone'],
  ),
  waveguide: blockSchema(
    'sound.waveguide',
    ['kind', 'model', 'pitch'],
    ['damping', 'stiffness', 'bowPressure', 'brightness'],
  ),
  shockwave: blockSchema(
    'sound.shockwave',
    ['kind', 'pitch'],
    [
      'riseMs',
      'durationMs',
      'pitchDropMs',
      'punchMs',
      'crackMs',
      'tailMs',
      'punch',
      'crack',
      'tail',
      'drive',
      'stereoSpread',
    ],
  ),
  particles: blockSchema(
    'sound.particles',
    ['kind', 'texture', 'density'],
    ['burst', 'impulseMs', 'pitch', 'spread', 'burstiness', 'crispness', 'stereoWidth'],
  ),
});

const num = (unit: DesignUnit, min: number, max: number) =>
  ({ kind: 'number', unit, min, max }) as const;
const span = (unit: DesignUnit, min: number, max: number) =>
  ({ kind: 'range', of: num(unit, min, max) }) as const;
type Field = DeclSchema['fields'][string];
const need = (type: FieldType, doc: string): Field => ({ type, doc, optional: false });
const may = (type: FieldType, doc: string, value?: unknown): Field => ({
  type,
  doc,
  optional: true,
  default: value,
});
const block = (id: string, doc: string, fields: Record<string, Field>): DeclSchema =>
  Object.freeze({ id: 'sound.' + id, doc, since: 1, fields: Object.freeze(fields) });

const GRAIN_KERNELS = ['click', 'band', 'tone', 'flow', 'fm', 'sine'] as const;
const share = { kind: 'record', schema: 'sound.share' } as const;

export const shareSchema = block('share', 'The energy share of a group of bands.', {
  bands: need(
    { kind: 'list', of: { kind: 'enum', values: SOUND_BANDS }, maxItems: 6 },
    'Spectrum bands whose energy is added.',
  ),
  range: need(span('ratio', 0, 1), 'Share where the effect starts and where it is complete.'),
});

/** The declarations a pack writes; a field name is the camel form of the authored name. */
const bands = { kind: 'list', of: num('ratio', 0, 1), maxItems: 3 } as const;
const coordinate = { kind: 'list', of: num('plain', -1e7, 1e7), maxItems: 3 } as const;
export const bankSchemas = Object.freeze({
  vowel: block('vowel', 'Four resonances of a vocal tract.', {
    formants: need(
      { kind: 'list', of: num('hertz', 150, 7000), maxItems: 4 },
      'Centre frequencies.',
    ),
    bandwidths: need(
      { kind: 'list', of: num('hertz', 40, 1500), maxItems: 4 },
      'Bandwidth of each resonance.',
    ),
  }),
  instrument: block('instrument', 'Physical parameters of a resonating delay line.', {
    damping: need(num('ratio', 0, 1), 'Loop loss.'),
    stiffness: may(num('ratio', 0, 1), 'Dispersion strength, required for burst and friction.'),
    brightness: need(num('ratio', 0, 1), 'High frequency transmission.'),
    burstMs: may(num('millisecond', 0.25, 100), 'Length of the initial noise excitation.'),
    coupling: may(num('ratio', 0.001, 1), 'Cross-feed between two struck modes.'),
    pressure: may(num('ratio', 0.1, 1), 'Sustained excitation pressure.'),
    friction: may(num('ratio', 0.01, 1), 'Friction force scale.'),
    jetDelay: may(num('ratio', 0.05, 1), 'Jet travel time relative to a half period.'),
  }),
  room_ir: block('room_ir', 'Wet stereo impulse program.', {
    mix: need(num('ratio', 0, 0.7), 'Baked mix.'),
    decay: need(num('second', 0.06, 2), 'Decay to -60 dB.'),
    damping: need(num('hertz', 800, 16000), 'Feedback low-pass cutoff.'),
    size: need(num('plain', 0.2, 3), 'Delay scale.'),
    preDelayMs: need(num('millisecond', 0, 80), 'First delay.'),
    width: need(num('ratio', 0, 1.5), 'Stereo side gain.'),
    erGain: need(num('ratio', 0, 1), 'Reflection gain.'),
    fdnGain: need(num('ratio', 0, 1), 'Diffuse gain.'),
  }),
  room: block('room', 'Overrides for a measured room.', {
    impulse: need({ kind: 'tag' }, 'Response bank.'),
    send: may(num('ratio', 0, 0.7), 'Return level.'),
    rt60: may(num('second', 0.06, 2), 'Decay to -60 dB.'),
    damping: may(num('hertz', 800, 16000), 'High frequency cutoff.'),
  }),
  boundary: block('boundary', 'Energy fractions by low, middle and high band.', {
    surfaces: need(
      { kind: 'list', of: { kind: 'string' }, maxItems: 128 },
      'Spatial surface identities.',
    ),
    absorption: need(bands, 'Absorbed energy.'),
    reflection: need(bands, 'Reflected energy.'),
    profile: may({ kind: 'tag' }, 'Room bank.'),
  }),
  zone: block('zone', 'World box in metres.', {
    min: need(coordinate, 'Lower corner.'),
    max: need(coordinate, 'Upper corner.'),
    profile: need({ kind: 'tag' }, 'Room bank.'),
    priority: may(num('plain', -1000, 1000), 'Higher wins.', 0),
    fade: may(num('plain', 0.01, 24), 'Boundary depth in metres.', 1),
  }),
  modal: block('modal', 'A struck or scraped body as a set of resonating partials.', {
    ratios: need(
      { kind: 'list', of: num('ratio', 0.1, 64), maxItems: 32 },
      'Partial frequencies as multiples of the voice pitch, lowest first.',
    ),
    q: need(num('plain', 1, 10000), 'Resonance quality: higher rings longer.'),
    highDamping: need(num('plain', 0, 2), 'How much faster high partials die away.'),
    inharmonicity: need(num('plain', 0, 0.5), 'Stretches upper partials above their ratios.'),
    strikeNoise: need(num('ratio', 0, 1), 'Strength of the noise and click of a strike.'),
    scrapeNoise: need(num('ratio', 0, 1), 'Strength of the friction noise of a scrape.'),
    compression: need(
      num('plain', 0, 0.1),
      'Pulls upper partials down: ratio / sqrt(1 + compression * ratio^2).',
    ),
    modeSpacing: need(num('ratio', 0, 32), 'Ratio added for each partial past the listed ones.'),
    pitchDrop: may(
      num('cent', 0, 2400),
      'Pitch starts this far above and falls after a strike.',
      0,
    ),
    pitchDropTime: may(num('second', 0.001, 0.5), 'How long the pitch drop takes.', 0.01),
  }),
  grain: block('grain', 'One grain of a granular cloud.', {
    kernel: need({ kind: 'enum', values: GRAIN_KERNELS }, 'How one grain is synthesized.'),
    pitch: need(num('hertz', 40, 12000), 'Centre pitch when the voice gives none.'),
    length: need(num('millisecond', 3, 150), 'Grain length when the voice gives none.'),
    spread: need(num('ratio', 0, 1), 'Random pitch spread in octaves when the voice gives none.'),
    q: need(span('plain', 0.5, 50), 'Range of the resonance quality of a grain.'),
    gain: need(num('ratio', 0, 2), 'Loudness of a grain.'),
    chirp: may(
      span('ratio', -0.9, 4),
      'Pitch change over a grain as a share of its pitch.',
      [0, 0],
    ),
    rise: may(span('hertz', -4000, 4000), 'Pitch change over a grain in hertz.', [0, 0]),
    lengthLimit: may(span('millisecond', 3, 150), 'Shortest and longest length of a grain.'),
  }),
  impulse: block('impulse', 'One micro impulse of a particle stream.', {
    pitch: need(num('hertz', 150, 12000), 'Centre pitch when the voice gives none.'),
    length: need(num('millisecond', 0.2, 3.5), 'Impulse length when the voice gives none.'),
    q: need(span('plain', 0.5, 50), 'Range of the resonance quality of an impulse.'),
    click: need(num('ratio', 0, 1), 'Share of the dry click at the start of an impulse.'),
  }),
  scoring: block('scoring', 'What the audit of a sound expects.', {
    crest: need(span('decibel', 2, 40), 'Wanted peak to average level.'),
    crestFloor: need(num('decibel', 0, 40), 'A one-shot below this crest fails.'),
    percussive: need({ kind: 'bool' }, 'Needs an immediate, punchy onset that then decays.'),
    attack: may(span('second', 0, 5), 'Attack time where its score starts to fall and ends.'),
    centroid: need(span('hertz', 20, 20000), 'Wanted spectral centroid.'),
    harshCap: need(num('ratio', 0, 1), 'Largest share of energy in the harsh band.'),
    highCap: need(num('ratio', 0, 1), 'Largest share of energy from 6 to 12 kHz.'),
    ultraHighCap: need(num('ratio', 0, 1), 'Largest share of energy above 12 kHz.'),
    screechCap: need(num('ratio', 0, 1), 'Strongest narrow tone allowed above 3 kHz.'),
    onset: need(span('second', 0, 5), 'Time to first signal at 2% of peak on a one-shot.'),
    presence: need(span('ratio', 0, 1), 'Share of energy above 3 kHz.'),
    decay: need(
      span('second', 0, 60),
      'Time from peak RMS through 95% of remaining one-shot energy.',
    ),
    flatness: need(span('ratio', 0, 1), 'Energy-weighted spectral flatness from 40 Hz to 16 kHz.'),
    periodicity: need(span('ratio', 0, 1), 'Loop repetition where its penalty starts and ends.'),
    fill: need({ kind: 'list', of: share, maxItems: 3 }, 'Band groups that should carry energy.'),
    limit: may(share, 'A band group that should not dominate.'),
  }),
});
