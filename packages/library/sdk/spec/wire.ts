/**
 * Shared fail-closed portable wire schema & traversal engine (Layer 1 spec SSOT).
 *
 * `worldManifest.ts`, `gameManifest.ts`, `lookWire.ts`, `waterWire.ts`,
 * `ambientWire.ts`, `ambienceWire.ts`, `camera.ts`, `playback.ts` and
 * `spriteAtlas.ts` declare their closed/open key tables with these rules, the
 * Three.js SDK inlines this module verbatim, and the Godot and Unity
 * generators project the same ordered schema registry into one host checker
 * per engine.
 *
 * Module has zero imports so Node, the SDK generators and the Three.js bundle
 * load it as-is.
 */

/**
 * Value kinds a wire field may take:
 * - `const` equals `value`
 * - `enum` matches one of `value[]`
 * - `text` is a non-empty string
 * - `hex` is a `#RRGGBB` color string
 * - `flag` is a boolean
 * - `positive`/`nonneg`/`finite` are finite numbers (`> 0`, `>= 0`, any)
 * - `count` is a safe integer >= 1
 * - `index` is a safe integer >= 0
 * - `vec3` is a 3-tuple of finite numbers
 * - `rgb8` is a 3-tuple of integer sRGB bytes in `0..255`
 * - `count3` is a 3-tuple of positive safe integers
 * - `record` is a plain object
 * - `list` is an array
 * - `texts` is an array of non-empty strings
 */
export type WireKind =
  | 'const'
  | 'enum'
  | 'text'
  | 'hex'
  | 'flag'
  | 'positive'
  | 'nonneg'
  | 'finite'
  | 'count'
  | 'index'
  | 'vec3'
  | 'rgb8'
  | 'count3'
  | 'record'
  | 'list'
  | 'texts';

export interface WireBindingTargets {
  readonly three?: string;
  readonly godot?: string;
  readonly unity?: string;
}

export interface WireRuleMeta {
  readonly nullable?: boolean;
  readonly min?: number;
  readonly max?: number;
  readonly ref?: string;
  readonly items?: string;
  readonly values?: string;
  readonly nonEmpty?: boolean;
  readonly uniqueBy?: string;
  readonly discriminant?: string;
  readonly variants?: Readonly<Record<string, string>>;
  readonly open?: boolean;
  readonly unit?: string;
  readonly default?: unknown;
  readonly fromLook?: readonly string[];
  readonly binding?: WireBindingTargets;
}

export interface WireRule extends WireRuleMeta {
  readonly kind: WireKind;
  readonly required: boolean;
  readonly value?: number | string | readonly (number | string)[];
}

/** One closed (or open) record schema: ordered field keys to their rules. */
export type WireTable = Readonly<Record<string, WireRule>>;

/** Ordered portable registry mapping canonical schema names to their tables. */
export type WireRegistry = Readonly<Record<string, WireTable>>;

const makeWireRule = (
  kind: WireKind,
  required: boolean,
  value?: number | string | readonly (number | string)[],
  meta?: WireRuleMeta,
): WireRule => ({
  kind,
  required,
  ...(value !== undefined ? { value } : {}),
  ...meta,
});

export const wireRequired = (
  kind: WireKind,
  value?: number | string | readonly (number | string)[],
  meta?: WireRuleMeta,
): WireRule => makeWireRule(kind, true, value, meta);

export const wireOptional = (
  kind: WireKind,
  value?: number | string | readonly (number | string)[],
  meta?: WireRuleMeta,
): WireRule => makeWireRule(kind, false, value, meta);

export const isWireRecord = (value: unknown): value is Readonly<Record<string, unknown>> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return false;
    if ('toJSON' in value) return false;
    return Reflect.ownKeys(value).every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return (
        typeof key === 'string' &&
        descriptor !== undefined &&
        descriptor.enumerable === true &&
        Object.hasOwn(descriptor, 'value')
      );
    });
  } catch {
    return false;
  }
};

export const isWireWhole = (value: unknown, min: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

const isWireVec3 = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((item) => typeof item === 'number' && Number.isFinite(item));

const isWireRgb8 = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length === 3 &&
  value.every((item) => isWireWhole(item, 0) && Number(item) <= 255);

const isWireCount3 = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 3 && value.every((item) => isWireWhole(item, 1));

export const isWireHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

const WIRE_KIND_CHECKS: Readonly<Record<WireKind, (value: unknown, rule: WireRule) => boolean>> = {
  const: (value, rule) => value === rule.value,
  enum: (value, rule) => Array.isArray(rule.value) && rule.value.some((opt) => value === opt),
  text: (value) => typeof value === 'string' && value.length > 0,
  hex: isWireHex,
  flag: (value) => typeof value === 'boolean',
  positive: (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
  nonneg: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
  finite: (value) => typeof value === 'number' && Number.isFinite(value),
  count: (value) => isWireWhole(value, 1),
  index: (value) => isWireWhole(value, 0),
  vec3: isWireVec3,
  rgb8: isWireRgb8,
  count3: isWireCount3,
  record: isWireRecord,
  list: (value) => Array.isArray(value),
  texts: (value) =>
    Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0),
};

const wireVariantError = (
  value: unknown,
  rule: WireRule,
  label: string,
  registry: WireRegistry,
): string | null => {
  const disc = rule.discriminant!;
  const variants = rule.variants!;
  if (!isWireRecord(value)) return `${label} must be an object`;
  const tag = value[disc];
  if (typeof tag !== 'string' || !Object.hasOwn(variants, tag)) {
    const allowed = Object.keys(variants)
      .map((k) => `'${k}'`)
      .join(' or ');
    return `${label}.${disc} must be ${allowed}`;
  }
  const target = registry[variants[tag]!];
  if (!target) return `${label} references unknown schema '${variants[tag]}'`;
  return wireRecordError(value, target, label, !rule.open, registry);
};

const wireListChildError = (
  items: readonly unknown[],
  rule: WireRule,
  path: string,
  registry?: WireRegistry,
): string | null => {
  if (rule.nonEmpty && items.length === 0) return `${path} must be a non-empty list`;
  const seen = rule.uniqueBy ? new Set<string>() : undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    const itemLabel = `${path}[${i}]`;
    let err: string | null = null;
    if (rule.discriminant && rule.variants && registry) {
      err = wireVariantError(item, rule, itemLabel, registry);
    } else if (rule.items && registry) {
      const table = registry[rule.items];
      err = table
        ? wireRecordError(item, table, itemLabel, !rule.open, registry)
        : `${itemLabel} references unknown schema '${rule.items}'`;
    }
    if (err !== null) return err;
    if (seen && isWireRecord(item)) {
      const id = String(item[rule.uniqueBy!]);
      if (seen.has(id)) return `${itemLabel} duplicates ${rule.uniqueBy} '${id}'`;
      seen.add(id);
    }
  }
  return null;
};

const wireFieldChildError = (
  fieldValue: unknown,
  rule: WireRule,
  path: string,
  registry?: WireRegistry,
): string | null => {
  if (typeof fieldValue === 'number') {
    if (rule.min !== undefined && fieldValue < rule.min) return `${path} must be >= ${rule.min}`;
    if (rule.max !== undefined && fieldValue > rule.max)
      return `${path} must not exceed ${rule.max}`;
  }
  if (rule.kind === 'list') {
    return wireListChildError(fieldValue as readonly unknown[], rule, path, registry);
  }
  if (rule.kind !== 'record' || !registry) return null;
  if (rule.discriminant && rule.variants) {
    return wireVariantError(fieldValue, rule, path, registry);
  }
  if (rule.ref) {
    const table = registry[rule.ref];
    return table
      ? wireRecordError(fieldValue, table, path, !rule.open, registry)
      : `${path} references unknown schema '${rule.ref}'`;
  }
  if (rule.values) {
    const table = registry[rule.values];
    if (!table) return `${path} references unknown schema '${rule.values}'`;
    for (const [k, v] of Object.entries(fieldValue as Readonly<Record<string, unknown>>)) {
      const err = wireRecordError(v, table, `${path}.${k}`, !rule.open, registry);
      if (err !== null) return err;
    }
  }
  return null;
};

/**
 * Checks `value` against `wire`, returning null when valid or the first
 * violation. A `closed` table also rejects keys it does not declare. When
 * `registry` is supplied, nested `ref`, `items`, `values`, `discriminant`,
 * `nonEmpty`, `uniqueBy`, `nullable`, and numeric `min`/`max` rules are
 * enforced recursively.
 */
export const wireRecordError = (
  value: unknown,
  wire: WireTable,
  label: string,
  closed: boolean,
  registry?: WireRegistry,
): string | null => {
  if (!isWireRecord(value)) return `${label} must be an object`;
  if (closed) {
    const unknown = Object.keys(value).find((key) => !Object.hasOwn(wire, key));
    if (unknown !== undefined) return `${label} has unknown field '${unknown}'`;
  }
  for (const [key, rule] of Object.entries(wire)) {
    if (!Object.hasOwn(value, key)) {
      if (rule.required) return `${label} is missing required field '${key}'`;
      continue;
    }
    const fieldValue = value[key];
    if (fieldValue === null && rule.nullable) continue;
    const path = `${label}.${key}`;
    if (!WIRE_KIND_CHECKS[rule.kind](fieldValue, rule)) {
      if (rule.kind === 'count3') return `${path} must be a 3-tuple of positive integers`;
      if (rule.kind === 'hex') return `${path} must be a #RRGGBB color`;
      if (rule.kind === 'rgb8') return `${path} must contain three sRGB bytes`;
      return `${path} is not a valid ${rule.kind}`;
    }
    const childErr = wireFieldChildError(fieldValue, rule, path, registry);
    if (childErr !== null) return childErr;
  }
  return null;
};

const NUMERIC_WIRE_KINDS: ReadonlySet<WireKind> = new Set([
  'positive',
  'nonneg',
  'finite',
  'count',
  'index',
]);

/** Validates completeness, reference integrity and rule combinations of a portable wire registry. */
export const wireRegistryError = (registry: WireRegistry): string | null => {
  for (const [name, table] of Object.entries(registry)) {
    if (name.length === 0) return 'Schema name must be non-empty';
    for (const [key, rule] of Object.entries(table)) {
      const path = `${name}.${key}`;
      if (!Object.hasOwn(WIRE_KIND_CHECKS, rule.kind)) {
        return `${path} has unsupported wire kind '${String(rule.kind)}'`;
      }
      if (rule.kind === 'const' && (rule.value === undefined || Array.isArray(rule.value))) {
        return `${path} const rule requires a scalar value`;
      }
      if (rule.kind === 'enum' && (!Array.isArray(rule.value) || rule.value.length === 0)) {
        return `${path} enum rule requires a non-empty value list`;
      }
      if (
        (rule.min !== undefined || rule.max !== undefined) &&
        !NUMERIC_WIRE_KINDS.has(rule.kind)
      ) {
        return `${path} numeric bounds are only valid on numeric kinds`;
      }
      if (rule.min !== undefined && rule.max !== undefined && rule.min > rule.max) {
        return `${path} min (${rule.min}) exceeds max (${rule.max})`;
      }
      if (rule.ref !== undefined) {
        if (rule.kind !== 'record') return `${path} ref requires kind 'record'`;
        if (!Object.hasOwn(registry, rule.ref)) return `${path} ref '${rule.ref}' not found`;
      }
      if (rule.values !== undefined) {
        if (rule.kind !== 'record') return `${path} values requires kind 'record'`;
        if (!Object.hasOwn(registry, rule.values))
          return `${path} values '${rule.values}' not found`;
      }
      if (rule.items !== undefined) {
        if (rule.kind !== 'list') return `${path} items requires kind 'list'`;
        if (!Object.hasOwn(registry, rule.items)) return `${path} items '${rule.items}' not found`;
      }
      if ((rule.nonEmpty || rule.uniqueBy) && rule.kind !== 'list') {
        return `${path} list constraints require kind 'list'`;
      }
      if (rule.discriminant !== undefined || rule.variants !== undefined) {
        if (!rule.discriminant || !rule.variants || Object.keys(rule.variants).length === 0) {
          return `${path} discriminant and non-empty variants must be paired`;
        }
        if (rule.kind !== 'record' && rule.kind !== 'list') {
          return `${path} discriminated union requires kind 'record' or 'list'`;
        }
        for (const [tag, target] of Object.entries(rule.variants)) {
          if (!Object.hasOwn(registry, target)) {
            return `${path} variant '${tag}' target '${target}' not found`;
          }
        }
      }
    }
  }
  return null;
};
