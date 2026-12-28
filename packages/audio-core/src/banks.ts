import {
  choices,
  type DeclSchema,
  type DesignUnit,
  type FieldType,
} from '@ashfox/internal-contracts';
import { bankSchemas, shareSchema } from './schema';
import type { BankData, BankKind } from './contract';
import { type SoundParser, parseBool, parseUnitScalar } from './sourceBlock';
import type { UnitDim } from './soundUnits';
import { bool, choice, fail, freeze, id, list, number } from './validate';

export interface SoundBankDecl {
  readonly kind: BankKind;
  readonly id: string;
  readonly value: BankData[BankKind];
}

export type BankLookup = <K extends BankKind>(kind: K, name: string) => BankData[K] | undefined;

export const isBankKind = (word: string): word is BankKind => Object.hasOwn(bankSchemas, word);

const authored = (key: string): string => key.replace(/[A-Z]/gu, (c) => '_' + c.toLowerCase());

const readField = (type: FieldType, value: unknown, path: string): unknown => {
  if (type.kind === 'number') return number(value, type.min!, type.max!, path);
  if (type.kind === 'tag') return id(value, path);
  if (type.kind === 'string')
    return typeof value === 'string' && value.length > 0 && value.length <= 128
      ? value
      : fail(path, 'expected surface id');
  if (type.kind === 'bool') return bool(value, path);
  if (type.kind === 'enum') return choice(value, type.values, path);
  if (type.kind === 'list')
    return list(value, 1, type.maxItems, path).map((v, i) =>
      readField(type.of, v, `${path}[${i}]`),
    );
  if (type.kind !== 'range') return readRecord(shareSchema, value, path);
  const [low, high] = list(value, 2, 2, path).map((v) => readField(type.of, v, path) as number);
  if (low! > high!) fail(path, `minimum ${low} exceeds maximum ${high}`);
  return [low, high];
};

const readRecord = (schema: DeclSchema, raw: unknown, path: string): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(path, 'expected record');
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record))
    if (!Object.hasOwn(schema.fields, key)) fail(`${path}.${authored(key)}`, 'unknown field');
  return Object.fromEntries(
    Object.entries(schema.fields).flatMap(([key, field]) => {
      const value = record[key] ?? field.default;
      const at = `${path}.${authored(key)}`;
      if (value === undefined && !field.optional) fail(at, `missing field: ${field.doc}`);
      return value === undefined ? [] : [[key, readField(field.type, value, at)]];
    }),
  );
};

/** The one validator of bank data, for declarations, recipes and cached products alike. */
export const readBank = <K extends Exclude<BankKind, 'ambience'>>(
  kind: K,
  raw: unknown,
  path: string,
): BankData[K] => {
  if (typeof raw === 'string')
    fail(
      path,
      `unknown ${kind} bank "${raw}"; declare it, import it, or list it in the standard index`,
    );
  const data = readRecord(bankSchemas[kind], raw, path);
  if (
    kind === 'vowel' &&
    [data.formants, data.bandwidths].some((v) => (v as number[]).length !== 4)
  )
    fail(path, 'expected four formant centres and bandwidths');
  if (kind === 'instrument') {
    const sustained = Number(data.jetDelay !== undefined) + Number(data.friction !== undefined);
    if (sustained + Number(data.burstMs !== undefined) !== 1)
      fail(path, 'choose one excitation using burst_ms, friction or jet_delay');
    if ((data.stiffness !== undefined) !== (data.jetDelay === undefined))
      fail(`${path}.stiffness`, 'stiffness is required only for burst and friction excitation');
    if ((data.pressure !== undefined) !== Boolean(sustained))
      fail(`${path}.pressure`, 'pressure is required only for friction and jet excitation');
    if (sustained && data.coupling !== undefined)
      fail(`${path}.coupling`, 'coupling requires a burst');
  }
  if (kind === 'boundary') {
    const absorption = data.absorption as number[];
    const reflection = data.reflection as number[];
    if (
      absorption.length !== 3 ||
      reflection.length !== 3 ||
      absorption.some((v, i) => v + reflection[i]! > 1)
    )
      fail(path, 'expected three energy bands totalling at most one each');
  }
  if (kind === 'zone') {
    const min = data.min as number[],
      max = data.max as number[];
    if (min.length !== 3 || max.length !== 3 || min.some((v, i) => v >= max[i]!))
      fail(path, 'expected strictly ordered box corners');
  }
  return freeze(data) as BankData[K];
};

const DIMS: Partial<Record<DesignUnit, UnitDim>> = {
  hertz: 'hz',
  millisecond: 'ms',
  second: 'sec',
  decibel: 'db',
  cent: 'cents',
};

const parseValue = (cursor: SoundParser, type: FieldType): unknown => {
  if (type.kind === 'tag') return cursor.name();
  if (type.kind === 'string') return cursor.read('string').value;
  if (type.kind === 'bool') return parseBool(cursor);
  if (type.kind === 'enum') return cursor.name();
  if (type.kind === 'range') {
    const low = parseValue(cursor, type.of);
    cursor.take('..');
    return [low, parseValue(cursor, type.of)];
  }
  if (type.kind === 'list') {
    cursor.take('[');
    const items: unknown[] = [];
    while (cursor.symbol !== ']') {
      items.push(parseValue(cursor, type.of));
      if (!cursor.tryTake(',')) break;
    }
    cursor.take(']');
    return items;
  }
  return parseUnitScalar(
    cursor,
    (type.kind === 'number' && DIMS[type.unit as DesignUnit]) || 'raw',
  );
};

const parseFields = (cursor: SoundParser, schema: DeclSchema, path: string) => {
  const raw: Record<string, unknown> = {};
  const names = new Map(Object.keys(schema.fields).map((key) => [authored(key), key]));
  cursor.take('{');
  cursor.statements(() => {
    const at = cursor.index;
    const name = cursor.field();
    const key =
      names.get(name) ??
      cursor.fail(`unknown field "${name}"`, undefined, choices(name, [...names.keys()]));
    const type = schema.fields[key]!.type;
    const many = type.kind === 'list' && type.of.kind === 'record';
    if (Object.hasOwn(raw, key) && !many) cursor.fail(`duplicate field ${name}`);
    cursor.mark(`${path}.${name}`, at);
    if (many || type.kind === 'record') {
      const block = parseFields(cursor, shareSchema, `${path}.${name}`);
      raw[key] = many ? [...((raw[key] as unknown[] | undefined) ?? []), block] : block;
      return;
    }
    cursor.take('=');
    raw[key] = parseValue(cursor, type);
    cursor.take(';');
  });
  cursor.take('}');
  return raw;
};

/** Parses `<kind> <id> { ... }` after its keyword. Banks hold literals only. */
export const parseBank = (
  cursor: SoundParser,
  kind: Exclude<BankKind, 'ambience'>,
): SoundBankDecl => {
  cursor.mark(`${kind}`);
  const name = cursor.name();
  const path = `${kind}.${name}`;
  cursor.mark(path, cursor.index - 1);
  const raw = parseFields(cursor, bankSchemas[kind], path);
  try {
    return { kind, id: id(name, path), value: readBank(kind, raw, path) };
  } catch (error) {
    return cursor.report(error);
  }
};

/**
 * The banks any file can name. Two modules offering one name is an error, never an order.
 */
export const sharedBanks = (
  modules: readonly {
    readonly file: string;
    readonly banks: readonly SoundBankDecl[];
  }[],
): BankLookup => {
  const found = new Map<string, { readonly file: string; readonly value: BankData[BankKind] }>();
  for (const { file, banks } of modules) {
    for (const bank of banks) {
      const key = `${bank.kind} ${bank.id}`;
      const other = found.get(key);
      if (other) fail(`${bank.kind}.${bank.id}`, `offered by both ${other.file} and ${file}`);
      found.set(key, { file, value: bank.value });
    }
  }
  return <K extends BankKind>(kind: K, name: string) =>
    found.get(`${kind} ${name}`)?.value as BankData[K] | undefined;
};

export const findBank = <K extends BankKind>(
  banks: readonly SoundBankDecl[],
  kind: K,
  name: string,
): (SoundBankDecl & { readonly value: BankData[K] }) | undefined =>
  banks.find((bank) => bank.kind === kind && bank.id === name) as
    (SoundBankDecl & { readonly value: BankData[K] }) | undefined;

export const localBanks =
  (banks: readonly SoundBankDecl[], shared?: BankLookup): BankLookup =>
  (kind, name) =>
    findBank(banks, kind, name)?.value ?? shared?.(kind, name);

export function bindRoomResponse(space: unknown, lookup: BankLookup) {
  const block = space as Record<string, unknown> | undefined;
  if (typeof block?.preset !== 'string') return space;
  return {
    ...block,
    preset:
      lookup('room_ir', block.preset) ?? fail('space.preset', 'unknown response ' + block.preset),
  };
}

const SOURCE_BANKS: Readonly<Record<string, readonly [string, BankKind]>> = {
  vocal: ['vowels', 'vowel'],
  waveguide: ['model', 'instrument'],
  material: ['material', 'modal'],
  granular: ['texture', 'grain'],
  particles: ['texture', 'impulse'],
};

/** The same scoped references drive import accounting and binding. */
export const voiceBankReferences = (voice: Readonly<Record<string, unknown>>) => {
  const source = voice.source as Record<string, unknown> | undefined;
  const use = SOURCE_BANKS[String(source?.kind)];
  if (!source || !use) return undefined;
  const [field, kind] = use;
  const raw = source[field];
  if (raw === undefined) return undefined;
  return { source, field, kind, names: Array.isArray(raw) ? raw : [raw] };
};

/** An unknown name stays for the reader so it can report the exact source path. */
export const bindVoiceBank = (
  voice: Record<string, unknown>,
  lookup: BankLookup,
): Record<string, unknown> => {
  const refs = voiceBankReferences(voice);
  if (!refs) return voice;
  const { source, field, kind, names } = refs;
  const values = names.map((name) =>
    typeof name === 'string' ? (lookup(kind, name) ?? name) : name,
  );
  return { ...voice, source: { ...source, [field]: kind === 'vowel' ? values : values[0] } };
};
