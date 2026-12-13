import { SoundDecimal, isSoundDecimal } from './scalar';
import {
  ashfoxNumberRatio,
  createLineTable,
  spanInLineTable,
  readDeclaration,
  readLiteral,
  blockSchema,
  type DeclarationExpression,
  type DeclSchema,
  choices,
  type DiagnosticDetails,
  readAshfoxIdent,
  readAshfoxString,
  skipAshfoxSpace,
  type LineTable,
} from '@ashfox/internal-contracts';
import { MAX_CONTROL_POINTS, SOUND_DOCS_HINT, SoundError, SoundSyntaxError } from './validate';
import {
  convertUnitValue,
  parseUnitScalar,
  readNumberAndUnit,
  type ParamValue,
  type UnitDim,
} from './soundUnits';

export class SoundCursor {
  offset = 0;
  private count = 0;
  private readonly lineTable: LineTable;
  readonly spans = new Map<string, number>();
  readonly params = new Set<string>();
  constructor(
    readonly source: string,
    readonly file: string,
  ) {
    this.lineTable = createLineTable(source);
  }
  span(start: number) {
    return spanInLineTable(this.lineTable, start, this.offset);
  }
  fail(
    message: string,
    hint: string | undefined = SOUND_DOCS_HINT,
    details?: DiagnosticDetails,
    code = 'sound.syntax',
  ): never {
    const raw = details?.actual;
    const start =
      raw && this.source.slice(this.offset - raw.length, this.offset) === raw
        ? this.offset - raw.length
        : this.offset;
    throw new SoundSyntaxError(this.file, this.span(start), message, hint, details, code);
  }
  statements(read: () => void): void {
    const failures: SoundSyntaxError[] = [];
    while (this.peek() !== '}' && this.offset < this.source.length) {
      const start = this.offset;
      try {
        read();
      } catch (error) {
        if (!(error instanceof SoundSyntaxError)) throw error;
        failures.push(error);
        if (failures.length >= 20) break;
        this.offset = start;
        this.skipStatement();
      }
    }
    const first = failures[0];
    if (first) {
      first.append(failures.slice(1));
      throw first;
    }
  }
  private skipString(symbol: string) {
    if (symbol !== '"') return false;
    const quoted = readAshfoxString(this.source, this.offset);
    if (!quoted) return false;
    this.offset = quoted.next;
    return true;
  }
  private skipStatement() {
    let depth = 0;
    while (this.offset < this.source.length) {
      const symbol = this.peek();
      if (!symbol) return;
      if (this.skipString(symbol)) continue;
      if (symbol === '}' && !depth) return;
      this.offset++;
      if (symbol === '{') depth++;
      if (symbol === '}') depth--;
      if (!depth && ';}'.includes(symbol)) return;
    }
  }
  space(): void {
    const res = skipAshfoxSpace(this.source, this.offset);
    this.offset = res.next;
    if (res.unclosedComment) this.fail('unclosed block comment');
  }
  peek(): string {
    this.space();
    return this.source[this.offset] ?? '';
  }
  peekWord(): string {
    this.space();
    return readAshfoxIdent(this.source, this.offset) ?? '';
  }
  tryTake(text: string): boolean {
    this.space();
    if (!this.source.startsWith(text, this.offset)) return false;
    this.offset += text.length;
    if (++this.count > 16000) this.fail('token budget exceeded');
    return true;
  }
  take(text: string): void {
    if (!this.tryTake(text)) this.fail(`expected ${text}`);
  }
  match(re: RegExp, msg: string): string {
    this.space();
    const m = re.exec(this.source.slice(this.offset));
    if (!m) return this.fail(msg);
    this.take(m[0]);
    return m[0];
  }
  name(): string {
    this.space();
    const ident = readAshfoxIdent(this.source, this.offset);
    if (!ident) return this.fail('expected identifier');
    this.take(ident);
    return ident;
  }
  stringWithSpan() {
    this.space();
    const start = this.offset;
    const value = this.stringLiteral();
    return { value, span: spanInLineTable(this.lineTable, start, this.offset) };
  }
  stringLiteral(): string {
    this.space();
    const str = readAshfoxString(this.source, this.offset);
    if (!str) return this.fail('expected string');
    this.offset = str.next;
    if (++this.count > 16000) this.fail('token budget exceeded');
    return str.value;
  }
  dotted(): string {
    let r = this.name();
    while (this.peek() === '.' && !this.source.slice(this.offset).startsWith('..')) {
      this.take('.');
      r += '.' + this.name();
    }
    return r;
  }
  report(error: unknown): never {
    if (error instanceof SoundError) {
      let p = error.path;
      while (!this.spans.has(p) && p.includes('.'))
        p = p.slice(0, Math.max(p.lastIndexOf('.'), p.lastIndexOf('[')));
      this.offset = this.spans.get(p) ?? 0;
    }
    const hint = error instanceof SoundError ? (error.hint ?? SOUND_DOCS_HINT) : SOUND_DOCS_HINT;
    if (error instanceof SoundError)
      return this.fail(error.path + ': ' + error.detail, hint, error.details, 'sound.invalid');
    return this.fail(error instanceof Error ? error.message : 'invalid sound', hint);
  }
}

export const parseBool = (cursor: SoundCursor): boolean => {
  const b = cursor.name();
  if (b !== 'true' && b !== 'false') cursor.fail('expected boolean');
  return b === 'true';
};

export const parseEnumIdent = (cursor: SoundCursor): string | ParamValue => {
  if (cursor.peek() === '"')
    cursor.fail('enums must be unquoted in ashfox 1', undefined, undefined, 'sound.legacy-syntax');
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

const parsePt = (cursor: SoundCursor, dim: UnitDim): CurvePt => {
  const start = cursor.offset;
  if (/^[0-9+-]/.test(cursor.peek())) {
    const { num, unit } = readNumberAndUnit(cursor);
    if (cursor.tryTake(':')) {
      return {
        at: convertUnitValue(num, unit, 'raw', (m, d) => cursor.fail(m, undefined, d)),
        value: parseUnitScalar(cursor, dim),
      };
    }
    cursor.offset = start;
  }
  const value = parseUnitScalar(cursor, dim);
  if (typeof value === 'object' && '$param' in value && cursor.tryTake(':')) {
    return { at: { ...value, $dim: 'raw' }, value: parseUnitScalar(cursor, dim) };
  }
  return { value };
};

const readParenInterp = (
  cursor: SoundCursor,
  fallback: 'linear' | 'smooth',
): 'linear' | 'smooth' => {
  if (!cursor.tryTake(',')) return fallback;
  const e = cursor.name();
  if (!EASINGS.has(e)) cursor.fail('expected easing name');
  return SMOOTH_EASINGS.has(e) ? 'smooth' : 'linear';
};

const curveValues = (cursor: SoundCursor, pts: readonly CurvePt[]) => {
  const span = cursor.span(cursor.offset);
  const transition = readLiteral(
    { kind: 'transition', of: { kind: 'expression' } },
    {
      kind: 'transition',
      span,
      steps: pts.map(({ value }) => ({
        value: isSoundDecimal(value)
          ? { ...value.expression, span }
          : typeof value === 'number'
            ? { kind: 'scalar', value, span }
            : { kind: 'path', value: value.$param, span },
      })),
    },
  );
  if (!transition.value) return cursor.fail('curve transition requires at least 2 points');
  return transition.value.value as readonly DeclarationExpression[];
};
const finishCurve = (
  cursor: SoundCursor,
  pts: CurvePt[],
  easings: (string | undefined)[],
  domainOvr: 'linear' | 'log' | undefined,
  interp: 'linear' | 'smooth' | undefined,
  dim: UnitDim,
): Record<string, unknown> => {
  const hasAt = pts.some((p) => p.at !== undefined);
  if (hasAt && pts.some((p) => p.at === undefined)) cursor.fail('mixed curve knot times');
  if (!hasAt) pts.forEach((p, i) => (p.at = i / (pts.length - 1)));
  const values = curveValues(cursor, pts);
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
      value: bindAtom(values[i]!, dim),
      ...(i < pts.length - 1 && easings[i] ? { easing: easings[i] } : {}),
    })),
  };
};

const readTransition = (
  cursor: SoundCursor,
  dim: UnitDim,
  path: string,
  domainOvr?: 'linear' | 'log',
  interpOvr?: 'linear' | 'smooth',
  paren = false,
): unknown => {
  const pts: CurvePt[] = [],
    easings: (string | undefined)[] = [];
  do {
    cursor.space();
    if (pts.length >= MAX_CONTROL_POINTS) cursor.fail(`expected 2..${MAX_CONTROL_POINTS} entries`);
    cursor.spans.set(`${path}.points[${pts.length}].at`, cursor.offset);
    pts.push(parsePt(cursor, dim));
    const w = cursor.peekWord();
    easings.push(EASINGS.has(w) && !cursor.params.has(w) ? cursor.name() : undefined);
  } while (cursor.tryTake('->'));
  if (!paren && pts.length === 1) {
    if (pts[0]!.at !== undefined || easings[0]) cursor.fail('unexpected knot or easing without ->');
    return pts[0]!.value;
  }
  const interp = paren ? readParenInterp(cursor, interpOvr ?? 'linear') : undefined;
  if (paren) cursor.take(')');
  return finishCurve(cursor, pts, easings, domainOvr, interp, dim);
};

export const parseCurveOrScalar = (cursor: SoundCursor, dim: UnitDim, path: string): unknown => {
  const next = cursor.peek();
  if (next === '{')
    cursor.fail(
      'bracketed { domain = ... } removed in ashfox 1',
      undefined,
      undefined,
      'sound.legacy-syntax',
    );
  if (next === '(')
    return (cursor.take('('), readTransition(cursor, dim, path, undefined, 'linear', true));
  const w = cursor.peekWord(),
    mode = CURVE_MODES[w];
  if (mode && /^\w+\s*\(/.test(cursor.source.slice(cursor.offset))) {
    cursor.name();
    cursor.take('(');
    return readTransition(cursor, dim, path, mode[0], mode[1], true);
  }
  return readTransition(cursor, dim, path);
};

type Atom = UnitDim | 'enum' | 'bool' | 'voice' | { readonly range: UnitDim };
type AtomSpec = readonly [string, Atom];

const literal = (cursor: SoundCursor, dim: UnitDim): DeclarationExpression => {
  const start = cursor.offset;
  const value = parseUnitScalar(cursor, dim);
  const span = cursor.span(start);
  return isSoundDecimal(value)
    ? { ...value.expression, span }
    : typeof value === 'number'
      ? { kind: 'scalar', value, span }
      : { kind: 'path', value: value.$param, span };
};

const tokenValue = (cursor: SoundCursor, atom: Atom): DeclarationExpression => {
  const start = cursor.offset;
  if (atom === 'bool')
    return { kind: 'boolean', value: parseBool(cursor), span: cursor.span(start) };
  if (atom === 'enum') {
    const value = parseEnumIdent(cursor);
    return typeof value === 'string'
      ? { kind: 'string', value, span: cursor.span(start) }
      : { kind: 'path', value: value.$param, span: cursor.span(start) };
  }
  if (atom === 'voice') return { kind: 'string', value: cursor.dotted(), span: cursor.span(start) };
  if (typeof atom === 'string') return literal(cursor, atom);
  const min = literal(cursor, atom.range);
  cursor.take('..');
  const max = literal(cursor, atom.range);
  return { kind: 'range', min, max, span: cursor.span(start) };
};

const bindAtom = (value: DeclarationExpression, atom: Atom): unknown => {
  if (atom === 'voice' && value.kind === 'string' && value.value.includes('.'))
    return { $ref: value.value };
  if (value.kind === 'number') return new SoundDecimal(value, ashfoxNumberRatio(value));
  if (value.kind === 'path') return { $param: value.value, $dim: atom === 'enum' ? 'raw' : atom };
  if (value.kind === 'boolean' || value.kind === 'scalar' || value.kind === 'string')
    return value.value;
  throw new Error('Invalid sound literal');
};

const sourceSchema = (id: string, atoms: Record<string, AtomSpec>) => {
  const fields = Object.fromEntries(
    Object.entries(atoms).map(([key, [, atom]]) => {
      const type =
        typeof atom === 'object'
          ? { kind: 'range' as const, of: { kind: 'expression' as const } }
          : { kind: 'expression' as const };
      return [key, { type, optional: true, doc: key }];
    }),
  );
  return { id, doc: 'sound', since: 1, fields } as const satisfies DeclSchema;
};

const lookupAtom = (
  cursor: SoundCursor,
  atoms: Record<string, AtomSpec>,
  id: string,
  key: string,
): Atom => {
  if (Object.hasOwn(atoms, key)) return atoms[key]![1];
  return cursor.fail(`unknown ${id} field "${key}"`, undefined, choices(key, Object.keys(atoms)));
};
const recordAssignment = (
  cursor: SoundCursor,
  path: string | undefined,
  target: string,
  pos: number,
) => {
  if (!path) return;
  const field = target.startsWith('vary_')
    ? 'vary.' + (target === 'vary_pitch' ? 'pitchCents' : target.slice(5))
    : target;
  cursor.spans.set(`${path}.${field}`, pos);
};
export const soundAssignments = (
  cursor: SoundCursor,
  id: string,
  atoms?: Record<string, AtomSpec>,
  path?: string,
): Record<string, unknown> => {
  const start = cursor.offset;
  if (cursor.peek() !== '{')
    cursor.fail(`${id} requires { ... } block`, undefined, undefined, 'sound.legacy-syntax');
  cursor.take('{');
  const entries: Parameters<typeof readDeclaration>[1]['entries'][number][] = [];
  const known = atoms ? Object.keys(atoms) : [];
  cursor.statements(() => {
    const pos = cursor.offset;
    const key = cursor.name();

    if (/[A-Z]/.test(key))
      cursor.fail(
        `camelCase "${key}" removed`,
        undefined,
        choices(key, known),
        'sound.legacy-syntax',
      );
    const atom = atoms ? lookupAtom(cursor, atoms, id, key) : 'raw';
    cursor.take('=');
    const value = tokenValue(cursor, atom);
    cursor.take(';');
    recordAssignment(cursor, path, atoms?.[key]?.[0] ?? key, pos);
    entries.push({ key, value, span: cursor.span(pos) });
  });
  cursor.take('}');
  const schema = atoms
    ? sourceSchema(id, atoms)
    : blockSchema(
        id,
        [],
        entries.map((e) => e.key),
      );
  const result = readDeclaration(
    schema,
    { entries, span: cursor.span(start) },
    { schemas: {}, imports: new Set() },
  );
  const error = result.diagnostics[0];
  if (error) {
    cursor.offset = error.span.start.offset;
    return cursor.fail(`duplicate ${id} field ${error.actual}`);
  }
  return Object.fromEntries(
    Object.entries(result.value!).map(([key, value]) => {
      const [target, atom] = atoms?.[key] ?? [key, 'raw'];
      return [
        target,
        typeof atom === 'object'
          ? (value as DeclarationExpression[]).map((v) => bindAtom(v, atom.range))
          : bindAtom(value as DeclarationExpression, atom),
      ];
    }),
  );
};
