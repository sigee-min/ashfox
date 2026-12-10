/**
 * Shared fail-closed wire rule engine for every host-neutral manifest schema
 * (Layer 1 spec SSOT): `worldManifest.ts`, `gameManifest.ts` and
 * `spriteAtlas.ts` declare their closed key tables with these rules, the
 * Three.js SDK inlines this module verbatim, and the Godot and Unity
 * generators project the same rule rows into one host checker per engine.
 *
 * Module has zero imports so Node, the SDK generators and the Three.js bundle
 * load it as-is.
 */

/**
 * Value kinds a wire field may take: `const` equals `value`, `text` is a
 * non-empty string, `flag` a boolean, `positive`/`finite` finite numbers,
 * `count` an integer >= 1, `index` an integer >= 0, `record` a plain object,
 * `list` an array and `texts` an array of non-empty strings.
 */
export type WireKind =
  | 'const'
  | 'text'
  | 'flag'
  | 'positive'
  | 'finite'
  | 'count'
  | 'index'
  | 'record'
  | 'list'
  | 'texts';

export interface WireRule {
  readonly kind: WireKind;
  readonly required: boolean;
  readonly value?: number | string;
}

/** One closed (or open) record schema: field key to its rule. */
export type WireTable = Readonly<Record<string, WireRule>>;

export const wireRequired = (kind: WireKind, value?: number | string): WireRule =>
  value === undefined ? { kind, required: true } : { kind, required: true, value };

export const wireOptional = (kind: WireKind): WireRule => ({ kind, required: false });

export const isWireRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isWireWhole = (value: unknown, min: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

const WIRE_KIND_CHECKS: Readonly<Record<WireKind, (value: unknown, rule: WireRule) => boolean>> = {
  const: (value, rule) => value === rule.value,
  text: (value) => typeof value === 'string' && value.length > 0,
  flag: (value) => typeof value === 'boolean',
  positive: (value) => typeof value === 'number' && Number.isFinite(value) && value > 0,
  finite: (value) => typeof value === 'number' && Number.isFinite(value),
  count: (value) => isWireWhole(value, 1),
  index: (value) => isWireWhole(value, 0),
  record: isWireRecord,
  list: (value) => Array.isArray(value),
  texts: (value) =>
    Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0),
};

/**
 * Checks `value` against `wire`, returning null when valid or the first
 * violation. A `closed` table also rejects keys it does not declare.
 */
export const wireRecordError = (
  value: unknown,
  wire: WireTable,
  label: string,
  closed: boolean,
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
    if (!WIRE_KIND_CHECKS[rule.kind](value[key], rule))
      return `${label}.${key} is not a valid ${rule.kind}`;
  }
  return null;
};
