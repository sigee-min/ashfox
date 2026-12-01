export type DesignCheckVal =
  | { readonly kind: 'bool'; readonly value: boolean }
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'color'; readonly value: string }
  | { readonly kind: 'number'; readonly value: number; readonly unit: string };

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

const tokenizeCheck = (src: string): Token[] => {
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
  return a.value === b.value;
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

class CheckParser {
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
    const tok = this.peek();
    if (this.take('(')) {
      const inner = this.parseEq();
      return this.take(')') ? inner : null;
    }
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
  private parseIdent(text: string): DesignCheckVal | null {
    this.idx += 1;
    if (this.peek().text === '(') return null;
    if (text === 'true' || text === 'false') return { kind: 'bool', value: text === 'true' };
    const parts = text.split('.');
    if (parts.some((p) => !p) || parts.length > 3) return null;
    if (parts.length === 1) return this.allDesigns[this.designId]?.[text] ?? null;
    if (parts.length === 2) return this.allDesigns[parts[0]!]?.[parts[1]!] ?? null;
    return this.resolveExternal ? this.resolveExternal(text) : null;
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
): { readonly value: number | string | boolean; readonly unit?: string } =>
  val.kind === 'number' && val.unit && val.unit !== 'ratio'
    ? { value: val.value, unit: val.unit }
    : { value: val.value };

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
      design.fields[item.field] = designCheckValToParam(val);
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

export interface CrossSoundDesignUnit {
  readonly imports: readonly { readonly path: string; readonly alias: string }[];
  readonly designs?: Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
      >
    >
  >;
  readonly pendingDesigns?: readonly PendingSoundDesign[];
}

type SoundParamRecord = Record<
  string,
  { readonly value: number | string | boolean; readonly unit?: string }
>;

const cloneDesignsForUnit = (
  unit: CrossSoundDesignUnit,
): {
  readonly checkMap: Record<string, Record<string, DesignCheckVal>>;
  readonly outMap: Record<string, SoundParamRecord>;
} => {
  const checkMap: Record<string, Record<string, DesignCheckVal>> = {};
  const outMap: Record<string, SoundParamRecord> = {};
  for (const [designId, fields] of Object.entries(unit.designs ?? {})) {
    checkMap[designId] = {};
    outMap[designId] = { ...fields };
    for (const [f, entry] of Object.entries(fields)) {
      checkMap[designId]![f] = toDesignCheckVal(entry.value, entry.unit);
    }
  }
  for (const pending of unit.pendingDesigns ?? []) {
    checkMap[pending.designId] = { ...(checkMap[pending.designId] ?? {}), ...pending.checkFields };
    outMap[pending.designId] = { ...(outMap[pending.designId] ?? {}), ...pending.fields };
  }
  return { checkMap, outMap };
};

interface SoundCrossState {
  readonly units: ReadonlyMap<string, CrossSoundDesignUnit>;
  readonly relativePath: (owner: string, specifier: string) => string;
  readonly onImportUsed: (owner: string, alias: string) => void;
  readonly checkByUnit: ReadonlyMap<string, Record<string, Record<string, DesignCheckVal>>>;
  readonly outByUnit: ReadonlyMap<string, Record<string, SoundParamRecord>>;
  readonly active: Set<string>;
}

const makeExternalLookup =
  (ownerPath: string, state: SoundCrossState) =>
  (rawPath: string): DesignCheckVal | null => {
    const [alias, designId, field] = rawPath.split('.');
    if (!alias || !designId || !field) return null;
    const imp = state.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
    if (!imp) return null;
    state.onImportUsed(ownerPath, alias);
    return evalSoundCrossField(state.relativePath(ownerPath, imp.path), designId, field, state);
  };

const evalSoundCrossField = (
  ownerPath: string,
  designId: string,
  field: string,
  state: SoundCrossState,
): DesignCheckVal | null => {
  const existing = state.checkByUnit.get(ownerPath)?.[designId]?.[field];
  if (existing) return existing;
  const pending = state.units.get(ownerPath)?.pendingDesigns?.find((d) => d.designId === designId);
  const item = pending?.pendingFields.find((p) => p.field === field);
  if (!item) return null;
  const key = `${ownerPath}\u0000${designId}.${field}`;
  if (state.active.has(key)) return null;
  state.active.add(key);
  const val = new CheckParser(
    tokenizeCheck(item.raw),
    designId,
    state.checkByUnit.get(ownerPath)!,
    makeExternalLookup(ownerPath, state),
  ).evalAll();
  state.active.delete(key);
  if (val) {
    state.checkByUnit.get(ownerPath)![designId]![field] = val;
    state.outByUnit.get(ownerPath)![designId]![field] = designCheckValToParam(val);
  }
  return val;
};

const verifySoundCrossChecks = (
  unitPath: string,
  pending: PendingSoundDesign,
  state: SoundCrossState,
  failAt: (file: string, offset: number, msg: string) => never,
): void => {
  const external = makeExternalLookup(unitPath, state);
  const designs = state.checkByUnit.get(unitPath)!;
  for (const check of pending.checks) {
    const res = new CheckParser(
      tokenizeCheck(check.rawExpr),
      pending.designId,
      designs,
      external,
    ).evalAll();
    if (res?.kind !== 'bool' || !res.value) {
      failAt(
        unitPath,
        check.offset,
        `asset.design-check: Design check "${pending.designId}.${check.name}" failed.`,
      );
    }
  }
};

/** Resolves cross-module `alias.Design.field` references across imported sound units. */
export const resolveCrossModuleSoundDesigns = (
  units: ReadonlyMap<string, CrossSoundDesignUnit>,
  relativePath: (owner: string, specifier: string) => string,
  onImportUsed: (owner: string, alias: string) => void,
  failAt: (file: string, offset: number, msg: string) => never,
): ReadonlyMap<
  string,
  Readonly<
    Record<
      string,
      Readonly<
        Record<string, { readonly value: number | string | boolean; readonly unit?: string }>
      >
    >
  >
> => {
  const checkByUnit = new Map<string, Record<string, Record<string, DesignCheckVal>>>();
  const outByUnit = new Map<string, Record<string, SoundParamRecord>>();
  for (const [unitPath, unit] of units) {
    const cloned = cloneDesignsForUnit(unit);
    checkByUnit.set(unitPath, cloned.checkMap);
    outByUnit.set(unitPath, cloned.outMap);
  }
  const state: SoundCrossState = {
    units,
    relativePath,
    onImportUsed,
    checkByUnit,
    outByUnit,
    active: new Set(),
  };
  for (const [unitPath, unit] of units) {
    for (const pending of unit.pendingDesigns ?? []) {
      for (const item of pending.pendingFields)
        evalSoundCrossField(unitPath, pending.designId, item.field, state);
      verifySoundCrossChecks(unitPath, pending, state, failAt);
    }
  }
  return outByUnit;
};
