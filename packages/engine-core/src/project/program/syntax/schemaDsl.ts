import type { DeclSchema, DesignUnit, FieldType, LanguageUnit } from '@ashfox/internal-contracts';

export const T_BOOL = { kind: 'bool' } as const;
export const T_TAG = { kind: 'tag' } as const;
export const T_COLOR = { kind: 'color' } as const;
export const T_ASSET = { kind: 'asset' } as const;
export const T_STR = { kind: 'string' } as const;
export const T_NUM = { kind: 'number', unit: 'none' } as const;
export const T_RATIO = { kind: 'number', unit: 'none', min: 0, max: 1 } as const;
export const T_POS = { kind: 'number', unit: 'none', min: Number.MIN_VALUE } as const;
export const T_METRE = { kind: 'number', unit: 'metre', min: 0 } as const;
export const T_VEC2 = { kind: 'vec2', unit: 'none' } as const;
export const T_VEC3 = { kind: 'vec3', unit: 'none' } as const;

export const req = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: false, doc }) as const;

export const opt = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: true, doc }) as const;

export const def = <const T extends FieldType, const D>(type: T, value: D, doc: string) =>
  ({ type, optional: true, default: value, doc }) as const;

export const flag = (doc: string, value = false) =>
  ({ type: T_BOOL, optional: true, default: value, doc }) as const;

export const enm = <const V extends readonly string[]>(values: V) =>
  ({ kind: 'enum', values }) as const;

export const rec = <const S extends string>(schema: S) => ({ kind: 'record', schema }) as const;

export const lst = <const T extends FieldType>(of: T, maxItems: number, minItems?: number) =>
  ({
    kind: 'list',
    of,
    ...(minItems !== undefined ? { minItems } : {}),
    maxItems,
  }) as const;

export const num = (
  min?: number,
  max?: number,
  unit: DesignUnit | 'none' = 'none',
  integer?: boolean,
) =>
  ({
    kind: 'number',
    unit,
    ...(integer ? { integer: true } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
  }) as const;

export const int = (min: number, max: number, unit: DesignUnit | 'none' = 'none') =>
  ({ kind: 'number', integer: true, unit, min, max }) as const;

const modExample = (id: string, body: string, mod = 'example', name = 'Example') =>
  `ashfox 1 module ${mod} { export design ${name} : ${id} { ${body} } }`;

export const modSchema = <
  const Id extends string,
  const F extends DeclSchema['fields'],
  const K extends readonly LanguageUnit[] = readonly ['module'],
>(
  id: Id,
  doc: string,
  body: string,
  fields: F,
  opts?: { readonly kinds?: K; readonly mod?: string; readonly name?: string },
) =>
  ({
    id,
    kinds: (opts?.kinds ?? (['module'] as const)) as K,
    since: 1 as const,
    doc,
    example: modExample(id, body, opts?.mod, opts?.name),
    fields,
  }) as const;
