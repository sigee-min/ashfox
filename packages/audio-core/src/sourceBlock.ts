import { afterStatement, type ProgramToken } from '@ashfox/internal-contracts/program';
import { decimalTooLong, decimalLimitMessage, type SoundDecimal, isSoundDecimal } from './scalar';
import {
  numberParts,
  choices,
  type DiagnosticDetails,
  type LineTableSpan,
} from '@ashfox/internal-contracts';
import { MAX_CONTROL_POINTS, SOUND_DOCS_HINT, SoundError, SoundSyntaxError } from './validate';
import { convertUnitValue, type ParamValue, type UnitDim } from './soundUnits';

export class SoundParser {
  index = 0;
  private readonly spans = new Map<string, LineTableSpan['start']>();
  mark(path: string, index = this.index) {
    this.spans.set(path, this.tokens[index]!.span.start);
  }
  markAfter(path: string) {
    this.spans.set(path, this.tokens[this.index - 1]!.span.end);
  }
  readonly params = new Set<string>();
  constructor(
    readonly tokens: readonly ProgramToken[],
    readonly file: string,
  ) {}
  get current() {
    return this.tokens[this.index]!;
  }
  get word() {
    return this.current.kind === 'identifier' ? this.current.value : '';
  }
  get symbol() {
    return this.current.kind === 'symbol' ? this.current.value : undefined;
  }
  span(start: number): LineTableSpan {
    return {
      start: this.tokens[start]!.span.start,
      end: this.tokens[Math.max(start, this.index - 1)]!.span.end,
    };
  }
  failAt(span: LineTableSpan, message: string, details?: DiagnosticDetails): never {
    throw new SoundSyntaxError(this.file, span, message, SOUND_DOCS_HINT, details);
  }
  fail(
    message: string,
    hint: string | undefined = SOUND_DOCS_HINT,
    details?: DiagnosticDetails,
    code = 'sound.syntax',
    span?: LineTableSpan,
  ): never {
    const previous = this.tokens[this.index - 1];
    const token = details?.actual && previous?.value === details.actual ? previous : this.current;
    throw new SoundSyntaxError(this.file, span ?? token.span, message, hint, details, code);
  }
  statements(read: () => void): void {
    const failures: SoundSyntaxError[] = [];
    while (this.symbol !== '}' && this.current.kind !== 'eof') {
      const start = this.index;
      try {
        read();
      } catch (error) {
        if (!(error instanceof SoundSyntaxError)) throw error;
        failures.push(error);
        if (failures.length >= 20) break;
        this.index = afterStatement(this.tokens, start);
      }
    }
    const first = failures[0];
    if (first) {
      first.append(failures.slice(1));
      throw first;
    }
  }
  tryTake(symbol: string) {
    if (this.symbol !== symbol) return false;
    this.index++;
    return true;
  }
  take(symbol: string) {
    if (!this.tryTake(symbol)) this.fail('expected ' + symbol);
  }
  read(kind: ProgramToken['kind']) {
    if (this.current.kind !== kind) this.fail('expected ' + kind);
    return this.tokens[this.index++]!;
  }
  name() {
    return this.read('identifier').value;
  }
  field() {
    const token = this.read('identifier');
    if (!/^[a-z_][a-z0-9_]*$/.test(token.value))
      this.fail('expected lowercase field name', undefined, { actual: token.value });
    return token.value;
  }
  dotted() {
    let path = this.name();
    while (this.tryTake('.')) path += '.' + this.name();
    return path;
  }
  report(error: unknown): never {
    if (error instanceof SoundError) {
      let p = error.path;
      while (!this.spans.has(p) && p.includes('.'))
        p = p.slice(0, Math.max(p.lastIndexOf('.'), p.lastIndexOf('[')));
      const point = this.spans.get(p) ?? this.tokens[0]!.span.start;
      return this.fail(
        error.path + ': ' + error.detail,
        error.hint,
        error.details,
        'sound.invalid',
        { start: point, end: point },
      );
    }
    return this.fail(error instanceof Error ? error.message : 'invalid sound');
  }
}

export const readNumberAndUnit = (
  cursor: SoundParser,
): { readonly num: string; readonly unit?: string } => {
  const sign = cursor.tryTake('-') ? '-' : cursor.tryTake('+') ? '+' : '';
  const token = cursor.read('number');
  const { text, rawUnit: unit } = numberParts(token);
  if (/^(?:0\d|\.)/.test(text)) cursor.failAt(token.span, 'expected number');
  if (decimalTooLong(text)) cursor.failAt(token.span, decimalLimitMessage);
  return { num: sign + text, unit: unit || undefined };
};

export const parseUnitScalar = (
  cursor: SoundParser,
  dim: UnitDim,
): number | SoundDecimal | ParamValue => {
  if (cursor.current.kind === 'identifier') {
    const w = cursor.name();
    return cursor.params.has(w)
      ? { $param: w, $dim: dim }
      : cursor.fail(`unexpected identifier "${w}"`, undefined, { actual: w });
  }
  const start = cursor.index;
  const { num, unit } = readNumberAndUnit(cursor);
  return convertUnitValue(num, unit, dim, (m, d) => cursor.failAt(cursor.span(start), m, d));
};

export const parseBool = (cursor: SoundParser): boolean => {
  const b = cursor.name();
  if (b !== 'true' && b !== 'false') cursor.fail('expected boolean');
  return b === 'true';
};

export const parseEnumIdent = (cursor: SoundParser): string | ParamValue => {
  const w = cursor.dotted();
  return cursor.params.has(w) ? { $param: w, $dim: 'raw' } : w;
};

const EASINGS = new Set('linear smooth ease_in ease_out ease_in_out snap'.split(' '));
const SMOOTH_EASINGS = new Set('smooth ease_in ease_out ease_in_out'.split(' '));
const CURVE_MODES: Record<string, readonly ['linear' | 'log', 'linear' | 'smooth']> = {
  log: ['log', 'smooth'],
  lin: ['linear', 'linear'],
  smooth: ['linear', 'smooth'],
};
interface CurvePt {
  at?: number | SoundDecimal | ParamValue;
  value: number | SoundDecimal | ParamValue;
}

const parsePt = (cursor: SoundParser, dim: UnitDim): CurvePt => {
  const distance = cursor.symbol === '+' || cursor.symbol === '-' ? 2 : 1;
  const next = cursor.tokens[cursor.index + distance];
  if (next?.kind !== 'symbol' || next.value !== ':') return { value: parseUnitScalar(cursor, dim) };
  const at = parseUnitScalar(cursor, 'raw');
  cursor.take(':');
  return { at, value: parseUnitScalar(cursor, dim) };
};

const readParenInterp = (
  cursor: SoundParser,
  fallback: 'linear' | 'smooth',
): 'linear' | 'smooth' => {
  if (!cursor.tryTake(',')) return fallback;
  const e = cursor.name();
  if (!EASINGS.has(e)) cursor.fail('expected easing name');
  return SMOOTH_EASINGS.has(e) ? 'smooth' : 'linear';
};

const finishCurve = (
  cursor: SoundParser,
  pts: CurvePt[],
  easings: (string | undefined)[],
  domainOvr: 'linear' | 'log' | undefined,
  interp: 'linear' | 'smooth' | undefined,
  dim: UnitDim,
): Record<string, unknown> => {
  const hasAt = pts.some((p) => p.at !== undefined);
  if (hasAt && pts.some((p) => p.at === undefined)) cursor.fail('mixed curve knot times');
  if (!hasAt) pts.forEach((p, i) => (p.at = i / (pts.length - 1)));
  const isPos = pts.every((p) =>
    isSoundDecimal(p.value)
      ? p.value.expression.numerator > 0n
      : typeof p.value !== 'number' || p.value > 0,
  );
  const anySmooth = easings.some((e) => e !== undefined && SMOOTH_EASINGS.has(e));
  return {
    domain: domainOvr ?? (dim === 'hz' && isPos ? 'log' : 'linear'),
    interpolation: interp ?? (anySmooth ? 'smooth' : 'linear'),
    points: pts.map((p, i) => ({
      at: p.at!,
      value: p.value,
      ...(i < pts.length - 1 && easings[i] ? { easing: easings[i] } : {}),
    })),
  };
};

const readTransition = (
  cursor: SoundParser,
  dim: UnitDim,
  path: string,
  domainOvr?: 'linear' | 'log',
  interpOvr?: 'linear' | 'smooth',
  paren = false,
): unknown => {
  const pts: CurvePt[] = [],
    easings: (string | undefined)[] = [];
  do {
    if (pts.length >= MAX_CONTROL_POINTS) cursor.fail(`expected 2..${MAX_CONTROL_POINTS} entries`);
    cursor.mark(`${path}.points[${pts.length}].at`);
    pts.push(parsePt(cursor, dim));
    const w = cursor.word;
    easings.push(EASINGS.has(w) && !cursor.params.has(w) ? cursor.name() : undefined);
  } while (cursor.tryTake('->'));
  if (!paren && pts.length === 1) {
    if (pts[0]!.at !== undefined || easings[0]) cursor.fail('unexpected knot or easing without ->');
    return pts[0]!.value;
  }
  const interp = paren ? readParenInterp(cursor, interpOvr ?? 'linear') : undefined;
  if (paren) cursor.take(')');
  if (pts.length < 2) cursor.fail('curve transition requires at least 2 points');
  return finishCurve(cursor, pts, easings, domainOvr, interp, dim);
};

export const parseCurveOrScalar = (cursor: SoundParser, dim: UnitDim, path: string): unknown => {
  const next = cursor.symbol;
  if (next === '(')
    return (cursor.take('('), readTransition(cursor, dim, path, undefined, 'linear', true));
  const w = cursor.word,
    mode = CURVE_MODES[w];
  if (
    mode &&
    cursor.tokens[cursor.index + 1]?.kind === 'symbol' &&
    cursor.tokens[cursor.index + 1]?.value === '('
  ) {
    cursor.name();
    cursor.take('(');
    return readTransition(cursor, dim, path, mode[0], mode[1], true);
  }
  return readTransition(cursor, dim, path);
};

type Atom = UnitDim | 'enum' | 'bool' | 'voice' | { readonly range: UnitDim };
type AtomSpec = readonly [string, Atom];

const readAtom = (cursor: SoundParser, atom: Atom): unknown => {
  if (atom === 'bool') return parseBool(cursor);
  if (atom === 'enum') return parseEnumIdent(cursor);
  if (atom === 'voice') {
    const voice = cursor.dotted();
    return voice.includes('.') ? { $ref: voice } : voice;
  }
  if (typeof atom === 'string') return parseUnitScalar(cursor, atom);
  const min = parseUnitScalar(cursor, atom.range);
  cursor.take('..');
  return [min, parseUnitScalar(cursor, atom.range)];
};

const recordAssignment = (
  cursor: SoundParser,
  path: string | undefined,
  target: string,
  pos: number,
) => {
  if (!path) return;
  const field = target.startsWith('vary_')
    ? 'vary.' + (target === 'vary_pitch' ? 'pitchCents' : target.slice(5))
    : target;
  cursor.mark(`${path}.${field}`, pos);
};
export const soundAssignments = (
  cursor: SoundParser,
  id: string,
  atoms?: Record<string, AtomSpec>,
  path?: string,
): Record<string, unknown> => {
  cursor.take('{');
  const result: Record<string, unknown> = Object.create(null);
  cursor.statements(() => {
    const pos = cursor.index;
    const key = atoms ? cursor.name() : cursor.field();
    if (atoms && !Object.hasOwn(atoms, key))
      cursor.fail(`unknown ${id} field "${key}"`, undefined, choices(key, Object.keys(atoms)));
    const [target, atom]: AtomSpec = atoms?.[key] ?? [key, 'raw'];
    if (Object.hasOwn(result, target))
      cursor.fail(`duplicate ${id} field ${key}`, undefined, { actual: key });
    cursor.take('=');
    result[target] = readAtom(cursor, atom);
    cursor.take(';');
    recordAssignment(cursor, path, target, pos);
  });
  cursor.take('}');
  return { ...result };
};
