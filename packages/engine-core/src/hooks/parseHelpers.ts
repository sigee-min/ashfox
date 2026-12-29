import { afterStatement } from '@ashfox/internal-contracts/program';
import type { DiagnosticDetails } from '@ashfox/internal-contracts';
import type { Vec2, Vec3 } from '../model/identity';
import { docsHint } from '../project/source/suggest';
import {
  createHookDiagnostic,
  profileType,
  type SeatProfile,
  type HookAnchorDecl,
  type HookAstValue,
  type HookCapability,
  type HookCueDecl,
  type HookDiagnostic,
  type HookFieldType,
  type HookImportDecl,
  type HookMcBlockDecl,
  type HookMetaDecl,
  type HookNumberUnit,
  type HookParentRef,
  type HookSchemaDecl,
  type HookSchemaField,
  type HookSourceSpan,
  type HookTargetKind,
  type HookUnitKind,
  type HookVolumeDecl,
  type HookZoneDecl,
} from './contract';
import { convertHookNumber } from './units';
import type { ProgramToken } from '../project/program/syntax/lex';
import type { SourceSpan } from '../project/source/contract';

export interface ParseState {
  readonly file: string;
  readonly tokens: readonly ProgramToken[];
  readonly diagnostics: HookDiagnostic[];
  readonly allowHostStatements: boolean;
  readonly parentStack: HookParentRef[];
  offset: number;
  header: string | null;
  unitKind: HookUnitKind;
  unitId: string;
  readonly imports: HookImportDecl[];
  readonly schemas: HookSchemaDecl[];
  readonly anchors: HookAnchorDecl[];
  readonly volumes: HookVolumeDecl[];
  readonly cues: HookCueDecl[];
  readonly meta: HookMetaDecl[];
  readonly zones: HookZoneDecl[];
  readonly mcBlocks: HookMcBlockDecl[];
}

export class ParseRecoveryError extends Error {}

const TARGET_KINDS = new Set<string>(['anchor', 'volume', 'cue', 'meta']);

const NUMBER_UNIT_MAP: Readonly<Record<string, HookNumberUnit>> = {
  '': 'plain',
  s: 'second',
  ms: 'ms',
  deg: 'degree',
  px: 'texel',
  u: 'unit',
  b: 'block',
  hz: 'hz',
  khz: 'khz',
  db: 'db',
  lufs: 'lufs',
  st: 'st',
  cents: 'cents',
  '%': 'percent',
};

const FLOAT_TYPE_UNITS: Readonly<Record<string, HookNumberUnit | undefined>> = {
  float: undefined,
  number: undefined,
  second: 'second',
  ms: 'ms',
  unit: 'unit',
  deg: 'degree',
  px: 'texel',
  b: 'block',
  hz: 'hz',
  khz: 'khz',
  db: 'db',
  lufs: 'lufs',
  st: 'st',
  cents: 'cents',
  percent: 'percent',
};

export const peek = (state: ParseState, delta = 0): ProgramToken =>
  state.tokens[state.offset + delta] ?? state.tokens[state.tokens.length - 1]!;

export const toHookSpan = (file: string, span: SourceSpan): HookSourceSpan =>
  Object.freeze({ file, start: span.start, end: span.end });

export const spanFrom = (
  state: ParseState,
  start: ProgramToken,
  end: ProgramToken,
): HookSourceSpan =>
  Object.freeze({ file: state.file, start: start.span.start, end: end.span.end });

export const fail = (
  state: ParseState,
  code: string,
  message: string,
  token = peek(state),
  hint?: string,
  details?: DiagnosticDetails,
): never => {
  state.diagnostics.push(
    createHookDiagnostic(code, message, toHookSpan(state.file, token.span), token.value || 'EOF', {
      ...(hint !== undefined ? { hint } : {}),
      ...(details !== undefined ? { details } : {}),
    }),
  );
  throw new ParseRecoveryError(message);
};

export const take = (state: ParseState, expected?: string): ProgramToken => {
  const token = peek(state);
  if (expected !== undefined && token.value !== expected) {
    return fail(
      state,
      'hooks.syntax',
      `Expected "${expected}", got "${token.value || 'EOF'}".`,
      token,
    );
  }
  if (token.kind === 'eof') {
    return fail(
      state,
      'hooks.syntax',
      `Unexpected end of file while expecting ${expected ?? 'token'}.`,
      token,
    );
  }
  state.offset += 1;
  return token;
};

export const readIdent = (state: ParseState, label: string): ProgramToken => {
  const token = peek(state);
  if (token.kind !== 'identifier') return fail(state, 'hooks.syntax', `Expected ${label}.`, token);
  return take(state);
};

export const readQualified = (
  state: ParseState,
  label: string,
): { readonly value: string; readonly token: ProgramToken } => {
  const first = readIdent(state, label);
  let value = first.value;
  let last = first;
  while (peek(state).value === '.') {
    take(state, '.');
    last = readIdent(state, `${label} segment`);
    value += `.${last.value}`;
  }
  return {
    value,
    token: { ...first, value, span: { start: first.span.start, end: last.span.end } },
  };
};

const readNumberValue = (
  state: ParseState,
): {
  readonly value: number;
  readonly raw: string;
  readonly unit: HookNumberUnit;
  readonly token: ProgramToken;
} => {
  let negative = false;
  const start = peek(state);
  if (start.value === '-' || start.value === '+') negative = take(state).value === '-';
  const numTok = peek(state);
  if (numTok.kind !== 'number') {
    return fail(state, 'hooks.syntax', 'Expected number literal.', numTok);
  }
  take(state);
  const match = /^(\d+(?:\.\d+)?)([A-Za-z%]*)$/.exec(numTok.value);
  if (!match) return fail(state, 'hooks.syntax', `Invalid number "${numTok.value}".`, numTok);
  const digits = match[1]!;
  const num = (negative ? -1 : 1) * Number(digits);
  const suffix = match[2] ?? '';
  const unit = NUMBER_UNIT_MAP[suffix];
  if (!unit) {
    return fail(
      state,
      'hooks.syntax',
      `Unsupported unit "${suffix}" on number "${numTok.value}".`,
      numTok,
    );
  }
  return {
    value: num === 0 ? 0 : num,
    raw: negative ? `-${digits}` : digits,
    unit,
    token: { ...numTok, span: { start: start.span.start, end: numTok.span.end } },
  };
};

/** One explicit unit per vector: plain components adopt it, two distinct units are rejected. */
const readParenVec = (state: ParseState): HookAstValue => {
  const start = take(state, '(');
  const parts = [readNumberValue(state)];
  take(state, ',');
  parts.push(readNumberValue(state));
  if (peek(state).value === ',') {
    take(state, ',');
    parts.push(readNumberValue(state));
  }
  const end = take(state, ')');
  let unit: HookNumberUnit = 'plain';
  for (const part of parts) {
    if (part.unit === 'plain' || part.unit === unit) continue;
    if (unit !== 'plain') {
      return fail(
        state,
        'hooks.mixed-unit',
        `Vector mixes units "${unit}" and "${part.unit}"; write every component in one unit.`,
        part.token,
      );
    }
    unit = part.unit;
  }
  const span = spanFrom(state, start, end);
  if (parts.length === 3) {
    const value: Vec3 = Object.freeze([parts[0]!.value, parts[1]!.value, parts[2]!.value]);
    return Object.freeze({ kind: 'vec3', value, unit, span });
  }
  const value: Vec2 = Object.freeze([parts[0]!.value, parts[1]!.value]);
  return Object.freeze({ kind: 'vec2', value, unit, span });
};

export const readAstValue = (state: ParseState): HookAstValue => {
  const token = peek(state);
  if (token.kind === 'string' || token.kind === 'color') {
    take(state);
    return Object.freeze({
      kind: 'string',
      value: token.value,
      span: toHookSpan(state.file, token.span),
    });
  }
  if (token.value === '(') return readParenVec(state);
  if (token.kind === 'number' || token.value === '-' || token.value === '+') {
    const num = readNumberValue(state);
    return Object.freeze({
      kind: 'number',
      value: num.value,
      raw: num.raw,
      unit: num.unit,
      span: toHookSpan(state.file, num.token.span),
    });
  }
  if (token.kind === 'identifier') {
    if (token.value === 'true' || token.value === 'false') {
      take(state);
      return Object.freeze({
        kind: 'bool',
        value: token.value === 'true',
        span: toHookSpan(state.file, token.span),
      });
    }
    const q = readQualified(state, 'identifier');
    return Object.freeze({
      kind: 'ref',
      value: q.value,
      span: toHookSpan(state.file, q.token.span),
    });
  }
  return fail(state, 'hooks.syntax', `Unexpected value token "${token.value || 'EOF'}".`, token);
};

const readEnumType = (state: ParseState): HookFieldType => {
  take(state, '(');
  const values: string[] = [readIdent(state, 'enum literal').value];
  while (peek(state).value === ',') {
    take(state, ',');
    values.push(readIdent(state, 'enum literal').value);
  }
  take(state, ')');
  return Object.freeze({ kind: 'union', values: Object.freeze(values) });
};

/** Read a range bound in the field's declared unit. */
const readRangeBound = (state: ParseState, unit: HookNumberUnit | undefined): number => {
  const bound = readNumberValue(state);
  const value = unit ? convertHookNumber(bound.raw, bound.unit, unit) : bound.value;
  if (value === undefined) {
    return fail(
      state,
      'hooks.invalid-unit',
      `Range bound uses unit "${bound.unit}"; expected ${unit}.`,
      bound.token,
      docsHint('hooks'),
    );
  }
  if (!Number.isFinite(value)) {
    return fail(
      state,
      'hooks.out-of-range',
      `Range bound "${bound.token.value}" overflows a finite number${unit ? ` in ${unit}` : ''}.`,
      bound.token,
      docsHint('hooks'),
    );
  }
  return value;
};

/** Read a default in the field's declared unit; validation rejects incompatible units. */
const readFieldDefault = (state: ParseState, unit: HookNumberUnit | undefined): HookAstValue => {
  const authored = readAstValue(state);
  if (authored.kind !== 'number') return authored;
  const value = unit
    ? convertHookNumber(authored.raw ?? authored.value, authored.unit, unit)
    : authored.value;
  if (value === undefined) return authored;
  if (!Number.isFinite(value)) {
    const token = {
      ...peek(state, -1),
      span: { start: authored.span.start, end: authored.span.end },
    };
    return fail(
      state,
      'hooks.out-of-range',
      `Field default "${token.value}" overflows a finite number${unit ? ` in ${unit}` : ''}.`,
      token,
      docsHint('hooks'),
    );
  }
  if (!unit) return authored;
  return Object.freeze({ kind: 'number', value, unit, span: authored.span });
};

const profileVector = (state: ParseState, unit: 'block' | 'degree'): Vec3 => {
  const v = readParenVec(state);
  if (v.kind !== 'vec3' || v.unit !== unit || !v.value.every(Number.isFinite))
    return fail(state, 'hooks.invalid-unit', 'Expected a finite 3D ' + unit + ' vector.');
  return v.value;
};

function readProfiles(state: ParseState): HookFieldType {
  take(state, '(');
  const profiles: SeatProfile[] = [];
  do {
    if (profiles.length) take(state, ',');
    const name = readIdent(state, 'pose profile');
    take(state, '=');
    take(state, '{');
    take(state, 'offset');
    take(state, '=');
    const offsetBlocks = profileVector(state, 'block');
    take(state, ';');
    if (offsetBlocks[1] < -2 || offsetBlocks[1] > 4)
      return fail(state, 'hooks.out-of-range', 'Seat height must be between -2b and 4b.', name);
    take(state, 'rotation');
    take(state, '=');
    const rotationDegrees = profileVector(state, 'degree');
    take(state, ';');
    take(state, '}');
    profiles.push({ id: name.value, offsetBlocks, rotationDegrees });
  } while (peek(state).value === ',');
  take(state, ')');
  return profileType(profiles);
}

const readFieldType = (
  state: ParseState,
): { readonly type: HookFieldType; readonly unit?: HookNumberUnit } => {
  const kw = readIdent(state, 'field type');
  if (kw.value === 'profile') return { type: readProfiles(state) };
  if (kw.value === 'enum') return { type: readEnumType(state) };
  if (
    kw.value === 'string' ||
    kw.value === 'bool' ||
    kw.value === 'vec2' ||
    kw.value === 'vec3' ||
    kw.value === 'asset'
  ) {
    return { type: Object.freeze({ kind: kw.value }) };
  }
  if (kw.value === 'int' || kw.value in FLOAT_TYPE_UNITS) {
    const kind = kw.value === 'int' ? 'int' : 'float';
    const unit = FLOAT_TYPE_UNITS[kw.value];
    if (peek(state).value !== '(')
      return { type: Object.freeze({ kind }), ...(unit ? { unit } : {}) };
    take(state, '(');
    const min = readRangeBound(state, unit);
    take(state, '..');
    const max = readRangeBound(state, unit);
    take(state, ')');
    return { type: Object.freeze({ kind, min, max }), ...(unit ? { unit } : {}) };
  }
  return fail(state, 'hooks.syntax', `Unknown schema field type "${kw.value}".`, kw);
};

const readSchemaTargets = (state: ParseState): readonly HookTargetKind[] => {
  if (peek(state).value !== ':') return Object.freeze(['anchor', 'volume', 'cue', 'meta']);
  take(state, ':');
  const readOne = (): HookTargetKind => {
    const tok = readIdent(state, 'hook target');
    if (!TARGET_KINDS.has(tok.value)) {
      return fail(state, 'hooks.syntax', `Invalid schema target "${tok.value}".`, tok);
    }
    return tok.value as HookTargetKind;
  };
  const targets: HookTargetKind[] = [readOne()];
  while (peek(state).value === '|') {
    take(state, '|');
    targets.push(readOne());
  }
  return Object.freeze(targets);
};

const readSchemaField = (state: ParseState): HookSchemaField => {
  const start = take(state, 'field');
  const nameTok = readIdent(state, 'field name');
  let optional = false;
  if (peek(state).value === '?') {
    take(state, '?');
    optional = true;
  }
  take(state, ':');
  const parsedType = readFieldType(state);
  let defaultValue: HookAstValue | undefined;
  if (peek(state).value === '=') {
    take(state, '=');
    defaultValue = readFieldDefault(state, parsedType.unit);
  }
  const endTok = take(state, ';');
  return Object.freeze({
    name: nameTok.value,
    type: parsedType.type,
    optional,
    ...(parsedType.unit ? { unit: parsedType.unit } : {}),
    ...(defaultValue !== undefined ? { defaultValue } : {}),
    span: spanFrom(state, start, endTok),
  });
};

export const readMinecraftTarget = (state: ParseState, previous?: string): string => {
  if (previous !== undefined) fail(state, 'hooks.syntax', 'Duplicate target block.');
  take(state, '{');
  take(state, 'minecraft');
  take(state, '=');
  const value = take(state);
  if (value.kind !== 'string')
    fail(state, 'hooks.syntax', 'Expected Minecraft block state string.', value);
  take(state, ';');
  take(state, '}');
  return value.value;
};

const resolveSchemaNames = (raw: string, unitKind: HookUnitKind, unitId: string) => {
  const dot = raw.lastIndexOf('.');
  if (dot >= 0) return { id: raw, namespace: raw.slice(0, dot), name: raw.slice(dot + 1) };
  const namespace = unitKind === 'module' ? unitId : '';
  return { id: namespace ? `${namespace}.${raw}` : raw, namespace, name: raw };
};

function readCapability(state: ParseState): HookCapability {
  take(state, 'capability');
  const kind = readIdent(state, 'capability kind').value;
  if (kind !== 'hinge' && kind !== 'slide' && kind !== 'seat' && kind !== 'entry')
    return fail(state, 'hooks.syntax', 'Unknown hook capability ' + kind);
  take(state, '{');
  const fields = new Map<string, string>();
  while (peek(state).value !== '}') {
    const key = readIdent(state, 'binding').value;
    if (fields.has(key)) return fail(state, 'hooks.duplicate-field', 'Duplicate binding ' + key);
    take(state, '=');
    fields.set(key, readIdent(state, 'field name').value);
    take(state, ';');
  }
  take(state, '}');
  const target = fields.get('target');
  if (kind === 'entry') {
    const wall = fields.get('wall');
    if (!wall || target !== 'socket' || fields.get('transform') !== 'at' || fields.size !== 3)
      return fail(state, 'hooks.syntax', 'Expected transform = at, target = socket and wall.');
    return { kind, transform: 'at', target, wall };
  }
  if (kind === 'seat') {
    const pose = fields.get('pose');
    if (!pose || target !== 'placement' || fields.get('transform') !== 'at' || fields.size !== 3)
      return fail(state, 'hooks.syntax', 'Expected transform = at, target = placement and pose.');
    return { kind, transform: 'at', target, pose };
  }
  const distance = fields.get(kind === 'hinge' ? 'swing' : 'travel');
  if (!target || !distance || fields.get('pivot') !== 'at' || fields.size !== 3)
    return fail(
      state,
      'hooks.syntax',
      'Expected pivot = at, target and ' + (kind === 'hinge' ? 'swing' : 'travel'),
    );
  return kind === 'hinge'
    ? { kind, pivot: 'at', target, swing: distance }
    : { kind, pivot: 'at', target, travel: distance };
}

export const parseSchemaDecl = (state: ParseState, exported: boolean): void => {
  const startTok = take(state, 'schema');
  const raw = readQualified(state, 'schema name').value;
  const targets = readSchemaTargets(state);
  take(state, '{');
  const fields: HookSchemaField[] = [];
  let capability: HookCapability | undefined;
  let mcBlock: string | undefined;
  while (peek(state).value !== '}' && peek(state).kind !== 'eof') {
    readHookStatement(state, () => {
      if (peek(state).value === 'capability') {
        if (capability) fail(state, 'hooks.syntax', 'Duplicate schema capability.');
        capability = readCapability(state);
      } else if (peek(state).value === 'target') {
        take(state);
        mcBlock = readMinecraftTarget(state, mcBlock);
      } else fields.push(readSchemaField(state));
    });
  }
  const endTok = take(state, '}');
  const names = resolveSchemaNames(raw, state.unitKind, state.unitId);
  state.schemas.push(
    Object.freeze({
      id: names.id,
      namespace: names.namespace,
      name: names.name,
      exported,
      inline: state.unitKind !== 'module',
      targets,
      ...(capability ? { capability } : {}),
      fields: Object.freeze(fields),
      ...(mcBlock !== undefined ? { mcBlock } : {}),
      span: spanFrom(state, startTok, endTok),
    }),
  );
};

export const readHookStatement = (state: ParseState, read: () => void): void => {
  const start = state.offset;
  try {
    read();
  } catch (error) {
    if (!(error instanceof ParseRecoveryError)) throw error;
    state.offset = afterStatement(state.tokens, start);
  }
  if (state.offset === start && peek(state).kind !== 'eof') take(state);
};
