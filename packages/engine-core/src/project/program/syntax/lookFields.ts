import {
  ashfoxNumberRatio,
  declFailure,
  readDeclaration,
  type FieldType,
} from '@ashfox/internal-contracts';
import { presetSchemas } from '../../world/presetSchema';

import type { AshfoxMapEntry } from './blockAst';
import { isLookHex } from '../../../../../../packages/library/sdk/spec/lookWire';

export const opaqueLookColor = 'opaque #RRGGBB or #RRGGBBFF color';
export const normalizeLookColor = (value: string) => {
  const hex = value.toLowerCase();
  const rgb = hex.length === 9 && hex.endsWith('ff') ? hex.slice(0, 7) : hex;
  return isLookHex(rgb) ? rgb : undefined;
};

const fields: Record<string, { type: FieldType }> = presetSchemas.look_preset.fields;
function expectedField(name: string, type: FieldType, unit?: string, n?: number) {
  if (type.kind === 'color') return name + ' ' + opaqueLookColor;
  if (n !== undefined && !Number.isFinite(n)) return name + ' finite number';
  if (type.kind !== 'number') return name + ' ' + type.kind;
  if (unit && unit !== 'plain' && unit !== type.unit) return name + ' unit ' + type.unit;
  if (type.min !== undefined)
    return (
      name +
      (type.max === undefined ? ' >= ' + type.min : ' in [' + type.min + ', ' + type.max + ']')
    );
  return name + ' finite number';
}

function numberValue({ value }: AshfoxMapEntry) {
  if (value.kind === 'number') return ashfoxNumberRatio(value);
  if (value.kind === 'unary' && value.operand.kind === 'number')
    return ashfoxNumberRatio(value.operand) * (value.operator === '-' ? -1 : 1);
  return undefined;
}

function normalize(entry: AshfoxMapEntry): AshfoxMapEntry {
  const { value, key } = entry;
  if (fields[key]?.type?.kind !== 'color' || (value.kind !== 'color' && value.kind !== 'string'))
    return entry;
  const rgb = normalizeLookColor(value.value);
  return {
    ...entry,
    value: { kind: rgb ? 'color' : 'string', value: rgb ?? value.value, span: value.span },
  };
}

export function readLookFields(
  id: string,
  entries: readonly AshfoxMapEntry[],
  span: AshfoxMapEntry['span'],
): ReturnType<typeof readDeclaration> {
  const result = readDeclaration(
    'look_preset',
    { entries: entries.map(normalize), span },
    { schemas: presetSchemas, imports: new Set<string>() },
  );
  if (!result.diagnostics.length) return result;
  const diagnostics = result.diagnostics.map((d) => {
    const entry = entries.find((e) => e.value.span.start.offset === d.span.start.offset);
    const type = entry && fields[entry.key]?.type;
    if (!entry || !type) return d;
    const name = id + '.' + entry.key;
    const value = entry.value;
    const n = numberValue(entry);
    const actual = n === undefined ? (d.actual ?? value.kind) : String(n);
    const expected = expectedField(name, type, value.kind === 'number' ? value.unit : undefined, n);
    return declFailure(d.code, undefined, d.span, {
      ...d,
      expected: { ...d.expected, type: expected },
      actual,
    });
  });
  return { ...result, diagnostics };
}
