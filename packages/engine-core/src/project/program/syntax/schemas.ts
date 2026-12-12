import { readDeclaration, type DeclSchema, type FieldType } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import { ambienceLayer, ambiencePreset } from '../../world/ambienceSchema';
import type { AshfoxBlock, AshfoxMapEntry } from './blockAst';
import type { BlockParserState } from './blockCursor';

const LANGUAGE_SCHEMAS = deepFreeze({
  [ambienceLayer.id]: ambienceLayer,
  [ambiencePreset.id]: ambiencePreset,
} satisfies Record<string, DeclSchema>);

type Registry = typeof LANGUAGE_SCHEMAS;
type Value<T extends FieldType> = T extends { kind: 'number' }
  ? number
  : T extends { kind: 'bool' }
    ? boolean
    : T extends { kind: 'vec2' }
      ? readonly [number, number]
      : T extends { kind: 'vec3' }
        ? readonly [number, number, number]
        : T extends { kind: 'list'; of: infer E extends FieldType }
          ? readonly Value<E>[]
          : T extends { kind: 'record'; schema: infer K extends keyof Registry }
            ? Fields<Registry[K]['fields']>
            : string;
type Fields<F extends DeclSchema['fields']> = {
  readonly [K in keyof F]: F[K] extends { optional: true; default?: never }
    ? Value<F[K]['type']> | undefined
    : Value<F[K]['type']>;
};
export type TypedDesign = {
  [K in keyof Registry]: {
    readonly schema: K;
    readonly value: Fields<Registry[K]['fields']>;
  };
}[keyof Registry];

export const readTypedDesign = (
  state: BlockParserState,
  schema: string,
  block: AshfoxBlock,
): TypedDesign | null => {
  const entries: AshfoxMapEntry[] = [];
  for (const stmt of block.statements) {
    if (stmt.kind === 'assign' && !stmt.easing)
      entries.push({ key: stmt.path, value: stmt.value, span: stmt.span });
    else if (stmt.kind !== 'bare' || stmt.stmtKind !== 'check') {
      state.diagnostics.push({
        code: 'design.invalid-field',
        severity: 'error',
        path: state.path,
        span: stmt.span,
        message: 'Expected a schema field assignment.',
        expected: { type: 'assignment' },
        actual: stmt.kind,
      });
    }
  }
  const result = readDeclaration(
    schema,
    { entries, span: block.span },
    { schemas: LANGUAGE_SCHEMAS, imports: state.imports },
  );
  for (const diagnostic of result.diagnostics)
    state.diagnostics.push({ ...diagnostic, path: state.path });
  return result.value ? (Object.freeze({ schema, value: result.value }) as TypedDesign) : null;
};
