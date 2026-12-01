export type DesignCheckVal =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number; readonly unit: string }
  | { readonly kind: 'tuple'; readonly items: readonly DesignCheckVal[] };

interface Token {
  readonly kind: 'num' | 'str' | 'color' | 'ident' | 'op' | 'eof';
  readonly text: string;
  readonly num?: number;
  readonly unit?: string;
}

const UNIT_SCALE: Readonly<Record<string, readonly [string, number]>> = {
  ms: ['s', 0.001],
  s: ['s', 1],
  khz: ['hz', 1000],
  hz: ['hz', 1],
  cents: ['st', 0.01],
  st: ['st', 1],
  '%': ['ratio', 0.01],
};

export const SOUND_DESIGN_TYPE_UNITS: Readonly<Record<string, string>> = {
  ratio: 'ratio',
  second: 's',
  millisecond: 'ms',
  hertz: 'hz',
  frequency: 'hz',
  semitone: 'st',
  cent: 'cents',
  decibel: 'db',
  lufs: 'lufs',
  unit: 'u',
  texel: 'px',
  degree: 'deg',
};

const normalizeNum = (value: number, rawUnit: string): DesignCheckVal => {
  const scaled = UNIT_SCALE[rawUnit];
  return scaled
    ? { kind: 'number', value: value * scaled[1], unit: scaled[0] }
    : { kind: 'number', value, unit: rawUnit };
};

const readCheckNum = (
  src: string,
  pos: number,
): { readonly token: Token; readonly next: number } => {
  const m = /^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(pos));
  if (!m) return { token: { kind: 'op', text: src[pos]! }, next: pos + 1 };
  const afterNum = pos + m[0].length;
  const u = /^(lufs|cents|ms|khz|hz|db|st|deg|px|s|u|b|%)(?![a-zA-Z0-9_])/i.exec(
    src.slice(afterNum),
  );
  const unit = u ? u[1]!.toLowerCase() : '';
  return {
    token: { kind: 'num', text: m[0], num: Number(m[0]), unit },
    next: afterNum + (u ? u[1]!.length : 0),
  };
};

const nextCheckToken = (
  src: string,
  i: number,
): { readonly token: Token; readonly next: number } | null => {
  const ch = src[i]!;
  if (ch === '"') {
    const m = /^"(?:[^"\\\x00-\x1f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/.exec(src.slice(i));
    return m
      ? { token: { kind: 'str', text: JSON.parse(m[0]) as string }, next: i + m[0].length }
      : null;
  }
  if (ch === '#') {
    const m = /^#[0-9a-fA-F]{6}/.exec(src.slice(i));
    return m ? { token: { kind: 'color', text: m[0] }, next: i + m[0].length } : null;
  }
  if (/[0-9]/.test(ch)) return readCheckNum(src, i);
  if (/[a-zA-Z_]/.test(ch)) {
    const m = /^[a-zA-Z_][a-zA-Z0-9_.]*/.exec(src.slice(i))!;
    return { token: { kind: 'ident', text: m[0] }, next: i + m[0].length };
  }
  const two = src.slice(i, i + 2);
  if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
    return { token: { kind: 'op', text: two }, next: i + 2 };
  }
  return { token: { kind: 'op', text: ch }, next: i + 1 };
};

export const tokenizeCheck = (src: string): Token[] => {
  const tokens: Token[] = [];
  let i = 0;
  while (i < src.length) {
    if (/\s/.test(src[i]!)) {
      i += 1;
      continue;
    }
    const step = nextCheckToken(src, i);
    if (!step) return [];
    tokens.push(step.token);
    i = step.next;
  }
  tokens.push({ kind: 'eof', text: '' });
  return tokens;
};

const sameCheckVal = (a: DesignCheckVal, b: DesignCheckVal): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'number' && b.kind === 'number') {
    return a.unit === b.unit && Math.abs(a.value - b.value) <= 1e-12;
  }
  if (a.kind === 'tuple' && b.kind === 'tuple') {
    return (
      a.items.length === b.items.length && a.items.every((v, i) => sameCheckVal(v, b.items[i]!))
    );
  }
  return a.kind !== 'tuple' && b.kind !== 'tuple' && a.value === b.value;
};

type NumCheckVal = Extract<DesignCheckVal, { readonly kind: 'number' }>;

const applyRem = (left: NumCheckVal, right: NumCheckVal): NumCheckVal | null => {
  if (left.unit !== '' || right.unit !== '' || right.value === 0) return null;
  if (!Number.isInteger(left.value) || !Number.isInteger(right.value)) return null;
  return { kind: 'number', value: left.value % right.value, unit: '' };
};

const applyMulDiv = (op: string, left: NumCheckVal, right: NumCheckVal): NumCheckVal | null => {
  if (op === '%') return applyRem(left, right);
  if (op === '*') {
    const unit = left.unit === '' ? right.unit : right.unit === '' ? left.unit : null;
    return unit === null ? null : { kind: 'number', value: left.value * right.value, unit };
  }
  if (right.value === 0) return null;
  const unit = right.unit === '' ? left.unit : left.unit === right.unit ? '' : null;
  return unit === null ? null : { kind: 'number', value: left.value / right.value, unit };
};

const compareNumbers = (
  op: string,
  left: NumCheckVal,
  right: NumCheckVal,
): DesignCheckVal | null => {
  if (left.unit !== right.unit) return null;
  const diff = left.value - right.value;
  if (op === '<') return { kind: 'bool', value: diff < 0 };
  if (op === '<=') return { kind: 'bool', value: diff <= 0 };
  if (op === '>') return { kind: 'bool', value: diff > 0 };
  return { kind: 'bool', value: diff >= 0 };
};

const evalCheckNumericCall = (
  name: string,
  args: readonly DesignCheckVal[],
): DesignCheckVal | null => {
  const valid =
    name === 'abs'
      ? args.length === 1
      : name === 'clamp'
        ? args.length === 3
        : (name === 'min' || name === 'max') && args.length >= 1;
  if (!valid || args.some((a) => a.kind !== 'number')) return null;
  const nums = args as readonly NumCheckVal[];
  const unit = nums[0]!.unit;
  if (nums.some((n) => n.unit !== unit)) return null;
  if (name === 'abs') return { kind: 'number', value: Math.abs(nums[0]!.value), unit };
  if (name === 'min') return { kind: 'number', value: Math.min(...nums.map((n) => n.value)), unit };
  if (name === 'max') return { kind: 'number', value: Math.max(...nums.map((n) => n.value)), unit };
  return {
    kind: 'number',
    value: Math.min(Math.max(nums[0]!.value, nums[1]!.value), nums[2]!.value),
    unit,
  };
};

const isTuple3Of = (
  val: DesignCheckVal | undefined,
  unit: string,
): val is Extract<DesignCheckVal, { readonly kind: 'tuple' }> & {
  readonly items: readonly NumCheckVal[];
} =>
  val?.kind === 'tuple' &&
  val.items.length === 3 &&
  val.items.every((x) => x.kind === 'number' && x.unit === unit);

const evalCheckTexels = (args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  const [point, ppu] = args;
  if (args.length !== 2 || point?.kind !== 'number' || ppu?.kind !== 'number') return null;
  if (
    point.unit !== 'u' ||
    point.value < 0 ||
    ppu.unit !== '' ||
    !Number.isInteger(ppu.value) ||
    ppu.value <= 0
  ) {
    return null;
  }
  const scaled = point.value * ppu.value;
  const rounded = Math.round(scaled);
  return Math.abs(scaled - rounded) <= 1e-12
    ? { kind: 'number', value: rounded, unit: 'px' }
    : null;
};

const evalCheckVec = (arity: 2 | 3, args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  if (args.length !== arity || args.some((a) => a.kind !== 'number')) return null;
  const nums = args as readonly NumCheckVal[];
  const unit = nums[0]!.unit;
  return unit === '' || nums.some((n) => n.unit !== unit) ? null : { kind: 'tuple', items: nums };
};

const evalCheckMirror = (
  axis: 0 | 1 | 2,
  args: readonly DesignCheckVal[],
): DesignCheckVal | null => {
  const [point, plane] = args;
  if (
    args.length !== 2 ||
    !isTuple3Of(point, 'u') ||
    plane?.kind !== 'number' ||
    plane.unit !== 'u'
  ) {
    return null;
  }
  const items = (point.items as readonly NumCheckVal[]).map((p, i) =>
    i === axis ? { kind: 'number' as const, value: 2 * plane.value - p.value, unit: 'u' } : p,
  );
  return { kind: 'tuple', items };
};

const evalCheckBoxOrigin = (args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  const [point, size, align] = args;
  if (
    args.length !== 3 ||
    !isTuple3Of(point, 'u') ||
    !isTuple3Of(size, 'u') ||
    !isTuple3Of(align, 'ratio')
  ) {
    return null;
  }
  const items: NumCheckVal[] = [];
  for (let i = 0; i < 3; i += 1) {
    const [p, s, a] = [point.items[i]!, size.items[i]!, align.items[i]!];
    if (s.value <= 0 || a.value < 0 || a.value > 1) return null;
    items.push({ kind: 'number', value: p.value - s.value * a.value, unit: 'u' });
  }
  return { kind: 'tuple', items };
};

const evalCheckCall = (name: string, args: readonly DesignCheckVal[]): DesignCheckVal | null => {
  if (name === 'abs' || name === 'min' || name === 'max' || name === 'clamp')
    return evalCheckNumericCall(name, args);
  if (name === 'vec2' || name === 'vec3') return evalCheckVec(name === 'vec2' ? 2 : 3, args);
  if (name === 'texels') return evalCheckTexels(args);
  if (name === 'mirror_x' || name === 'mirror_y' || name === 'mirror_z') {
    return evalCheckMirror(name === 'mirror_x' ? 0 : name === 'mirror_y' ? 1 : 2, args);
  }
  return name === 'box_origin' ? evalCheckBoxOrigin(args) : null;
};

const resolveCheckAxis = (val: DesignCheckVal, member: string): DesignCheckVal | null => {
  if (val.kind !== 'tuple') return null;
  const idx = member === 'x' ? 0 : member === 'y' ? 1 : member === 'z' ? 2 : -1;
  return idx >= 0 && idx < val.items.length ? val.items[idx]! : null;
};

export class CheckParser {
  idx = 0;
  constructor(
    private readonly tokens: readonly Token[],
    private readonly designId: string,
    private readonly allDesigns: Readonly<Record<string, Readonly<Record<string, DesignCheckVal>>>>,
    private readonly resolveExternal?: (path: string) => DesignCheckVal | null,
  ) {}
  private peek(): Token {
    return this.tokens[this.idx] ?? { kind: 'eof', text: '' };
  }
  private take(text: string): boolean {
    if (this.peek().text !== text || this.peek().kind !== 'op') return false;
    this.idx += 1;
    return true;
  }
  evalAll(): DesignCheckVal | null {
    if (this.tokens.length === 0) return null;
    const val = this.parseEq();
    return this.peek().kind === 'eof' ? val : null;
  }
  private parseEq(): DesignCheckVal | null {
    let left = this.parseRel();
    while (left && (this.peek().text === '==' || this.peek().text === '!=')) {
      const op = this.tokens[this.idx++]!.text;
      const right = this.parseRel();
      if (!right) return null;
      const eq = sameCheckVal(left, right);
      left = { kind: 'bool', value: op === '==' ? eq : !eq };
    }
    return left;
  }
  private parseRel(): DesignCheckVal | null {
    let left = this.parseAdd();
    while (left && ['<', '<=', '>', '>='].includes(this.peek().text)) {
      const op = this.tokens[this.idx++]!.text;
      const right = this.parseAdd();
      if (left.kind !== 'number' || right?.kind !== 'number') return null;
      left = compareNumbers(op, left, right);
    }
    return left;
  }
  private parseAdd(): DesignCheckVal | null {
    let left = this.parseMul();
    while (left && (this.peek().text === '+' || this.peek().text === '-')) {
      const op = this.tokens[this.idx++]!.text;
      const right = this.parseMul();
      if (left.kind !== 'number' || right?.kind !== 'number' || left.unit !== right.unit) {
        return null;
      }
      left = {
        kind: 'number',
        value: op === '+' ? left.value + right.value : left.value - right.value,
        unit: left.unit,
      };
    }
    return left;
  }
  private parseMul(): DesignCheckVal | null {
    let left = this.parseUnary();
    while (
      left &&
      (this.peek().text === '*' || this.peek().text === '/' || this.peek().text === '%')
    ) {
      const op = this.tokens[this.idx++]!.text;
      const right = this.parseUnary();
      if (left.kind !== 'number' || right?.kind !== 'number') return null;
      left = applyMulDiv(op, left, right);
    }
    return left;
  }
  private parseUnary(): DesignCheckVal | null {
    if (this.take('-')) {
      const inner = this.parseUnary();
      return inner?.kind === 'number' ? { ...inner, value: -inner.value } : null;
    }
    if (this.take('+')) return this.parseUnary();
    return this.parsePrimary();
  }
  private parsePrimary(): DesignCheckVal | null {
    let val = this.parseAtom();
    while (val && this.take('.')) {
      const mem = this.peek();
      if (mem.kind !== 'ident') return null;
      this.idx += 1;
      val = resolveCheckAxis(val, mem.text);
    }
    return val;
  }
  private parseAtom(): DesignCheckVal | null {
    const tok = this.peek();
    if (this.take('(')) return this.parseParenOrTuple();
    if (tok.kind === 'num') {
      this.idx += 1;
      return normalizeNum(tok.num!, tok.unit ?? '');
    }
    if (tok.kind === 'str' || tok.kind === 'color') {
      this.idx += 1;
      return { kind: tok.kind === 'str' ? 'string' : 'color', value: tok.text };
    }
    if (tok.kind !== 'ident') return null;
    return this.parseIdent(tok.text);
  }
  private parseParenOrTuple(): DesignCheckVal | null {
    const first = this.parseEq();
    if (!first) return null;
    if (!this.take(',')) return this.take(')') ? first : null;
    const items: DesignCheckVal[] = [first];
    while (true) {
      const next = this.parseEq();
      if (!next) return null;
      items.push(next);
      if (this.take(',')) continue;
      return this.take(')') ? { kind: 'tuple', items } : null;
    }
  }
  private parseIdent(text: string): DesignCheckVal | null {
    this.idx += 1;
    if (this.take('(')) return this.parseCall(text);
    if (text === 'true' || text === 'false') return { kind: 'bool', value: text === 'true' };
    const parts = text.split('.');
    if (parts.some((p) => !p) || parts.length > 3) return null;
    if (parts.length === 1) return this.allDesigns[this.designId]?.[text] ?? null;
    if (parts.length === 2) return this.allDesigns[parts[0]!]?.[parts[1]!] ?? null;
    return this.resolveExternal ? this.resolveExternal(text) : null;
  }
  private parseCall(name: string): DesignCheckVal | null {
    const args: DesignCheckVal[] = [];
    if (!this.take(')')) {
      while (true) {
        const arg = this.parseEq();
        if (!arg) return null;
        args.push(arg);
        if (this.take(',')) continue;
        if (!this.take(')')) return null;
        break;
      }
    }
    return evalCheckCall(name, args);
  }
}

export interface PendingSoundDesign {
  readonly designId: string;
  readonly fields: Record<
    string,
    { readonly value: number | string | boolean; readonly unit?: string }
  >;
  readonly checkFields: Record<string, DesignCheckVal>;
  readonly pendingFields: readonly { readonly field: string; readonly raw: string }[];
  readonly checks: readonly {
    readonly name: string;
    readonly rawExpr: string;
    readonly offset: number;
  }[];
}

export const toDesignCheckVal = (value: number | string | boolean, unit = ''): DesignCheckVal => {
  if (typeof value === 'boolean') return { kind: 'bool', value };
  if (typeof value === 'number') return normalizeNum(value, unit);
  return /^#[0-9a-fA-F]{6}$/.test(value) ? { kind: 'color', value } : { kind: 'string', value };
};

export const designCheckValToParam = (
  val: DesignCheckVal,
): { readonly value: number | string | boolean; readonly unit?: string } => {
  if (val.kind === 'tuple') return { value: '' };
  return val.kind === 'number' && val.unit && val.unit !== 'ratio'
    ? { value: val.value, unit: val.unit }
    : { value: val.value };
};

const resolvePendingPass = (
  pending: readonly PendingSoundDesign[],
  allDesigns: Record<string, Record<string, DesignCheckVal>>,
): boolean => {
  let progress = false;
  for (const design of pending) {
    const map = allDesigns[design.designId]!;
    for (const item of design.pendingFields) {
      if (item.field in map) continue;
      const val = new CheckParser(tokenizeCheck(item.raw), design.designId, allDesigns).evalAll();
      if (!val) continue;
      map[item.field] = val;
      if (val.kind !== 'tuple') {
        design.fields[item.field] = designCheckValToParam(val);
      }
      progress = true;
    }
  }
  return progress;
};

export const resolvePendingSoundDesigns = (
  pending: readonly PendingSoundDesign[],
  designsOut: Record<
    string,
    Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
  >,
  failAt: (offset: number, msg: string) => never,
  hasExternalImports = false,
): void => {
  if (pending.length === 0) return;
  const allDesigns: Record<string, Record<string, DesignCheckVal>> = {};
  for (const design of pending) allDesigns[design.designId] = { ...design.checkFields };
  while (resolvePendingPass(pending, allDesigns)) {
    // fixed-point over intra-module design field references
  }
  for (const design of pending) {
    for (const check of design.checks) {
      const res = new CheckParser(
        tokenizeCheck(check.rawExpr),
        design.designId,
        allDesigns,
      ).evalAll();
      const deferCross = hasExternalImports && res === null;
      if (!deferCross && (res?.kind !== 'bool' || !res.value)) {
        failAt(
          check.offset,
          `asset.design-check: Design check "${design.designId}.${check.name}" failed.`,
        );
      }
    }
    Object.assign(design.checkFields, allDesigns[design.designId]!);
    designsOut[design.designId] = design.fields;
  }
};
