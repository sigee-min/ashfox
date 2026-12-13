import { MAX_SEQUENCE_STEPS } from './validate';
import { soundSchemas } from './schema';
import { choices, RETIRED_SYNTAX } from '@ashfox/internal-contracts';
import {
  convertUnitValue,
  parseUnitScalar,
  readNumberAndUnit,
  type ParamValue,
  type UnitDim,
} from './soundUnits';
import {
  SoundCursor,
  parseBool,
  parseCurveOrScalar,
  parseEnumIdent,
  soundAssignments,
} from './sourceBlock';

const parseVowels = (cursor: SoundCursor): string | ParamValue => {
  if (cursor.peek() === '"')
    cursor.fail('vowels must be unquoted in ashfox 1', undefined, undefined, 'sound.legacy-syntax');
  const first = cursor.name();
  if (!cursor.tryTake('->'))
    return cursor.params.has(first) ? { $param: first, $dim: 'raw' } : first;
  const tokens = [first];
  do tokens.push(cursor.name());
  while (cursor.tryTake('->'));
  return tokens.join(' -> ');
};

const parseBracketList = (
  cursor: SoundCursor,
  key: 'formants' | 'bandwidths',
  curvePath: string | undefined,
): unknown[] => {
  cursor.take('[');
  const items: unknown[] = [];
  while (cursor.peek() !== ']') {
    items.push(
      key === 'formants' && curvePath
        ? parseCurveOrScalar(cursor, 'hz', `${curvePath}[${items.length}]`)
        : parseUnitScalar(cursor, 'hz'),
    );
    if (!cursor.tryTake(',')) break;
  }
  cursor.take(']');
  return items;
};

const pairs = (s: string): Record<string, string> =>
  Object.fromEntries(s.split(' ').map((p) => p.split(':') as [string, string]));
const KEY_MAP = pairs(
  'pulse_width:pulseWidth detune_cents:detuneCents vibrato_hz:vibratoHz vibrato_cents:vibratoCents trill_hz:trillHz trill_cents:trillCents trill_depth:trillDepth jitter_cents:jitterCents twin_beat:twinBeat stereo_spread:stereoSpread grain_ms:grainMs impulse_ms:impulseMs rise_ms:riseMs duration_ms:durationMs stereo_width:stereoWidth itd_ms:itdMs sweep_pan:sweepPan noise_tone:noiseTone bow_pressure:bowPressure time_ms:timeMs ping_pong:pingPong shift_semitones:shiftSemitones release_ms:releaseMs',
);
const FIELD_DIMS = pairs(
  'pitch:hz freq:hz trillHz:hz vibratoHz:hz detuneCents:cents trillCents:cents vibratoCents:cents jitterCents:cents grainMs:ms impulseMs:ms riseMs:ms durationMs:ms itdMs:ms cutoff:hz rate:hz timeMs:ms releaseMs:ms attack:sec decay:sec release:sec',
) as Record<string, UnitDim>;
const IDENT_FIELDS = new Set(
  'strike waveform color material texture model env curve kind mode target'.split(' '),
);
const CURVE_FIELDS = new Set(
  'pitch pulseWidth index brightness density velocity sweepPan cutoff q'.split(' '),
);

const parseAttrVal = (
  cursor: SoundCursor,
  key: string,
  curvePath: string | undefined,
  extraDims: Record<string, UnitDim>,
): unknown => {
  if (key === 'vowels') return parseVowels(cursor);
  if (key === 'formants' || key === 'bandwidths') return parseBracketList(cursor, key, curvePath);
  if (IDENT_FIELDS.has(key)) return parseEnumIdent(cursor);
  if (key === 'pingPong') return parseBool(cursor);
  if (key === 'by') {
    const ref = cursor.dotted();
    return ref.includes('.') ? { $ref: ref } : ref;
  }
  if (key === 'shiftSemitones') {
    const { num, unit } = readNumberAndUnit(cursor);
    return convertUnitValue(num, unit, unit ? 'st' : 'raw', (m, d) => cursor.fail(m, undefined, d));
  }
  const dim = extraDims[key] ?? FIELD_DIMS[key] ?? 'raw';
  return curvePath && CURVE_FIELDS.has(key)
    ? parseCurveOrScalar(cursor, dim, curvePath)
    : parseUnitScalar(cursor, dim);
};

const HDR_FIELD: Record<string, string> = { drive: 'mode', filter: 'kind', fx: 'kind' };
const parseSubBlock = (
  cursor: SoundCursor,
  key: string,
  extraDims: Record<string, UnitDim> = {},
  path?: string,
): Record<string, unknown> => {
  const hdrField = HDR_FIELD[key];
  let hdrVal: string | undefined;
  if (hdrField) {
    if (!cursor.tryTake(':'))
      cursor.fail(
        `${key} requires ": <type> { ... }" in ashfox 1`,
        undefined,
        undefined,
        'sound.legacy-syntax',
      );
    hdrVal = cursor.name();
  }
  if (cursor.peek() !== '{')
    cursor.fail(`${key} requires { ... } block`, undefined, undefined, 'sound.legacy-syntax');
  cursor.take('{');
  const obj: Record<string, unknown> = hdrVal && hdrField ? { [hdrField]: hdrVal } : {};
  cursor.statements(() => {
    const keyOffset = cursor.offset;
    const rawKey = cursor.name();
    if (/[A-Z]/.test(rawKey)) {
      const known = [...Object.keys(KEY_MAP), ...Object.keys(FIELD_DIMS), ...IDENT_FIELDS];
      cursor.fail(
        `camelCase "${rawKey}" removed`,
        undefined,
        choices(rawKey, known),
        'sound.legacy-syntax',
      );
    }
    const k = KEY_MAP[rawKey] ?? rawKey;
    if (Object.hasOwn(obj, k)) cursor.fail(`duplicate field ${rawKey}`);
    if (path !== undefined) cursor.spans.set(`${path}.${k}`, keyOffset);
    cursor.take('=');
    obj[k] = parseAttrVal(cursor, k, key === 'filter' ? `${path}.${k}` : undefined, extraDims);
    cursor.take(';');
  });
  cursor.take('}');
  return obj;
};

const parseEqBlock = (cursor: SoundCursor): Record<string, unknown> => {
  cursor.take('{');
  const eq: Record<string, unknown> = {};
  cursor.statements(() => {
    const band = cursor.name();
    if (!Object.hasOwn(soundSchemas.eq.fields, band))
      cursor.fail(
        `unknown eq band ${band}`,
        undefined,
        choices(band, Object.keys(soundSchemas.eq.fields)),
      );
    if (Object.hasOwn(eq, band)) cursor.fail(`duplicate eq band ${band}`);
    if (!cursor.tryTake('='))
      cursor.fail(
        'eq band requires tuple syntax "= (hz, db);" in ashfox 1',
        undefined,
        undefined,
        'sound.legacy-syntax',
      );
    cursor.take('(');
    const hz = parseUnitScalar(cursor, 'hz'),
      db = (cursor.take(','), parseUnitScalar(cursor, 'db'));
    const q = band === 'mid' && cursor.tryTake(',') ? parseUnitScalar(cursor, 'raw') : undefined;
    cursor.take(')');
    cursor.take(';');
    eq[band] = q !== undefined ? { hz, db, q } : { hz, db };
  });
  cursor.take('}');
  return eq;
};

interface VoiceDraft {
  readonly voice: Record<string, unknown>;
  readonly source: Record<string, unknown>;
  readonly fxList: Record<string, unknown>[];
  readonly fields: ReadonlySet<string>;
  readonly path: string;
}

const VOICE_ASSIGN = new Set('highpass lowpass pan'.split(' '));
const setOnce = (cursor: SoundCursor, obj: Record<string, unknown>, key: string, val: unknown) => {
  if (Object.hasOwn(obj, key)) cursor.fail(`duplicate field ${key}`);
  obj[key] = val;
};

const parseVoiceAssign = (cursor: SoundCursor, rawKey: string, d: VoiceDraft): void => {
  cursor.take('=');
  if (VOICE_ASSIGN.has(rawKey))
    setOnce(
      cursor,
      d.voice,
      rawKey,
      parseCurveOrScalar(cursor, rawKey === 'pan' ? 'raw' : 'hz', `${d.path}.${rawKey}`),
    );
  else {
    const key = KEY_MAP[rawKey] ?? rawKey;
    setOnce(cursor, d.source, key, parseAttrVal(cursor, key, `${d.path}.source.${key}`, {}));
  }
  cursor.take(';');
};

const parseGainStmt = (cursor: SoundCursor, d: VoiceDraft): void => {
  if (d.voice.gain !== undefined) cursor.fail('duplicate gain');
  if (cursor.peek() === '{') {
    d.voice.gain = parseSubBlock(cursor, 'gain');
    return;
  }
  cursor.take('=');
  d.voice.gain = parseCurveOrScalar(cursor, 'raw', `${d.path}.gain`);
  cursor.take(';');
};

const parseDriveStmt = (cursor: SoundCursor, d: VoiceDraft): void => {
  if (d.voice.drive !== undefined) cursor.fail('duplicate drive');
  if (!cursor.tryTake('=')) {
    d.voice.drive = parseSubBlock(cursor, 'drive');
    return;
  }
  d.voice.drive = parseUnitScalar(cursor, 'raw');
  cursor.take(';');
};

const parseExciterStmt = (cursor: SoundCursor, d: VoiceDraft): void => {
  if (d.voice.exciter !== undefined) cursor.fail('duplicate exciter');
  if (cursor.peek() === '=')
    cursor.fail(
      'scalar exciter = <num> removed; use ' + RETIRED_SYNTAX.exciter,
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  d.voice.exciter = parseSubBlock(cursor, 'exciter', { freq: 'hz' });
};

const authoredNames = new Map(Object.entries(KEY_MAP).map(([key, value]) => [value, key]));
const voiceFields = (kind: string) => {
  const schema = soundSchemas[kind as keyof typeof soundSchemas];
  return new Set(
    [...Object.keys(soundSchemas.voice.fields), ...Object.keys(schema.fields)]
      .filter((name) => name !== 'id' && name !== 'kind' && name !== 'source')
      .map((name) => authoredNames.get(name) ?? name),
  );
};

const parseVoiceStmt = (cursor: SoundCursor, rawKey: string, d: VoiceDraft): void => {
  if (/[A-Z]/.test(rawKey)) {
    cursor.fail(
      `camelCase "${rawKey}" removed`,
      undefined,
      choices(rawKey, d.fields),
      'sound.legacy-syntax',
    );
  }
  if (rawKey === 'source')
    cursor.fail(
      'source = { ... } removed in ashfox 1; use ' + RETIRED_SYNTAX.source,
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  if (rawKey === 'cutoff' || rawKey === 'q')
    cursor.fail(
      `inline "${rawKey}" removed; use filter : bandpass { cutoff = ...; }`,
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  if (!d.fields.has(rawKey))
    cursor.fail(`voice.${rawKey}: unknown field`, undefined, choices(rawKey, d.fields, 'voice'));
  if (rawKey === 'gain') parseGainStmt(cursor, d);
  else if (rawKey === 'eq') setOnce(cursor, d.voice, 'eq', parseEqBlock(cursor));
  else if (rawKey === 'drive' && !(d.source.kind === 'shockwave' && cursor.peek() === '='))
    parseDriveStmt(cursor, d);
  else if (rawKey === 'exciter') parseExciterStmt(cursor, d);
  else if (rawKey === 'fx')
    d.fxList.push(
      parseSubBlock(cursor, 'fx', { damping: 'hz' }, `${d.path}.fx[${d.fxList.length}]`),
    );
  else if (rawKey === 'filter' || rawKey === 'duck' || rawKey === 'drift')
    setOnce(cursor, d.voice, rawKey, parseSubBlock(cursor, rawKey, {}, `${d.path}.${rawKey}`));
  else parseVoiceAssign(cursor, rawKey, d);
};

/** Lower a `voice <id>: <type> { ... }` block into a raw voice record. */
export const parseVoiceBlock = (
  cursor: SoundCursor,
  path: string,
  sourceKind: string,
  voiceIndex: number,
): Record<string, unknown> => {
  cursor.take('{');
  const d: VoiceDraft = {
    fields: voiceFields(sourceKind),
    voice: {},
    source: { kind: sourceKind },
    fxList: [],
    path: `recipe.voices[${voiceIndex}]`,
  };
  cursor.statements(() => {
    const keyOffset = (cursor.space(), cursor.offset),
      rawKey = cursor.name();
    cursor.spans.set(`${path}.${rawKey}`, keyOffset);
    parseVoiceStmt(cursor, rawKey, d);
    const key = KEY_MAP[rawKey] ?? rawKey;
    const prefix = d.path;
    const owner = Object.hasOwn(d.source, key) ? prefix + '.source' : prefix;
    cursor.spans.set(`${owner}.${key}`, keyOffset);
  });
  cursor.take('}');
  if (sourceKind === 'whoosh' && d.source.velocity === undefined) {
    cursor.fail('missing field velocity: `: whoosh` requires velocity');
  }
  if (d.fxList.length > 0) d.voice.fx = d.fxList;
  d.voice.source = d.source;
  return d.voice;
};

const parseSeqStep = (cursor: SoundCursor, id: string, path: string): Record<string, unknown> => {
  const {
    vary_timing: timing,
    vary_pitch: pitchCents,
    vary_gain: gain,
    vary_duration: duration,
    ...fields
  } = soundAssignments(
    cursor,
    'step',
    {
      voice: ['voice', 'voice'],
      at: ['at', 'sec'],
      duration: ['duration', 'sec'],
      gain: ['gain', 'raw'],
      pitch: ['pitchCents', 'cents'],
      vary_timing: ['vary_timing', { range: 'sec' }],
      vary_pitch: ['vary_pitch', { range: 'cents' }],
      vary_gain: ['vary_gain', { range: 'raw' }],
      vary_duration: ['vary_duration', { range: 'raw' }],
    },
    path,
  );
  const vary = Object.fromEntries(
    Object.entries({ timing, pitchCents, gain, duration }).filter(
      ([, value]) => value !== undefined,
    ),
  );
  return { id, at: 0, ...fields, ...(Object.keys(vary).length ? { vary } : {}) };
};
const checkStepCount = (cursor: SoundCursor, indexed: string, count: number): void => {
  if (count >= MAX_SEQUENCE_STEPS)
    cursor.fail(
      `${indexed}.steps: expected 1..${MAX_SEQUENCE_STEPS} entries; received ${count + 1}`,
      undefined,
      { actual: 'step' },
      'sound.invalid',
    );
};

/** Lower a `seq <id> { ... }` block into a raw sequence record. */
export const parseSeqDecl = (
  cursor: SoundCursor,
  path: string,
  indexed: string,
): Record<string, unknown> => {
  if (cursor.peek() !== '{')
    cursor.fail('seq header attributes removed', undefined, undefined, 'sound.legacy-syntax');
  cursor.take('{');
  let start: unknown = 0,
    repeat: Record<string, unknown> | undefined,
    sawStart = false;
  const steps: Record<string, unknown>[] = [];
  cursor.statements(() => {
    const pos = cursor.offset;
    const stmt = cursor.name();
    cursor.spans.set(`${indexed}.${stmt}`, pos);
    if (stmt === 'start') {
      if (sawStart) cursor.fail('duplicate start in seq');
      sawStart = true;
      cursor.take('=');
      start = parseUnitScalar(cursor, 'sec');
      cursor.take(';');
    } else if (stmt === 'repeat') {
      if (repeat) cursor.fail('duplicate repeat in seq');
      repeat = soundAssignments(
        cursor,
        'repeat',
        {
          count: ['count', 'raw'],
          period: ['period', 'sec'],
        },
        indexed + '.repeat',
      );
    } else if (stmt === 'step') {
      checkStepCount(cursor, indexed, steps.length);
      const stepId = cursor.name();
      cursor.spans.set(`${path}.steps[${steps.length}]`, cursor.offset);
      const stepPath = `${indexed}.steps[${steps.length}]`;
      cursor.spans.set(stepPath, pos);
      steps.push(parseSeqStep(cursor, stepId, stepPath));
    } else {
      cursor.fail(
        `unknown seq statement "${stmt}"`,
        undefined,
        choices(stmt, ['start', 'repeat', 'step']),
      );
    }
  });
  cursor.take('}');
  return { start, ...(repeat ? { repeat } : {}), steps };
};

/** Lower a `loop { ... }` block; an omitted crossfade is derived after parameter resolution. */
export const parseLoopBlock = (cursor: SoundCursor): Record<string, unknown> => {
  const raw = soundAssignments(cursor, 'loop', {
    at: ['at', { range: 'sec' }],
    xfade: ['xfade', 'sec'],
  });
  if (!Array.isArray(raw.at)) cursor.fail('loop requires at = <start>..<end>');
  const [start, end] = raw.at as [unknown, unknown];
  return { kind: 'loop', start, end, ...(raw.xfade !== undefined ? { crossfade: raw.xfade } : {}) };
};

/** Lower a `space { ... }` block into a raw space record. */
export const parseSpaceBlock = (cursor: SoundCursor): Record<string, unknown> =>
  soundAssignments(cursor, 'space', {
    preset: ['preset', 'enum'],
    mix: ['mix', 'raw'],
    decay: ['decay', 'sec'],
    damping: ['damping', 'hz'],
    size: ['size', 'raw'],
    pre_delay_ms: ['preDelayMs', 'ms'],
    width: ['width', 'raw'],
  });

/** Lower a `master { ... }` block into a raw master output record. */
export const parseMasterBlock = (cursor: SoundCursor): Record<string, unknown> => ({
  gainDb: 0,
  ...soundAssignments(cursor, 'master', {
    gain: ['gainDb', 'db'],
    target: ['targetLufs', 'lufs'],
    peak: ['peakDb', 'db'],
    punch: ['punch', 'raw'],
    warmth: ['warmth', 'raw'],
    air: ['air', 'raw'],
    glue: ['glue', 'raw'],
    width: ['width', 'raw'],
    limit: ['limit', 'bool'],
  }),
});
