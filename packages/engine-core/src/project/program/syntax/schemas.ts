import { vfxSchemas } from '../../vfx/schema';
import { spriteSchemas } from '../../sprite/schema';
import { modelSchemas, geometrySchemas } from './modelSchema';
import type { DeclSchema, FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import { ambienceLayer, ambiencePreset } from '../../world/ambienceSchema';

export const LANGUAGE_SCHEMAS = deepFreeze({
  [ambienceLayer.id]: ambienceLayer,
  [ambiencePreset.id]: ambiencePreset,
} satisfies Record<string, RegisteredSchema>);

// Model grammar blocks cannot be selected by user-defined design names.
export const declarationSchemas = deepFreeze({
  design: LANGUAGE_SCHEMAS,
  vfx: vfxSchemas,
  sprite: spriteSchemas,
  model: modelSchemas,
  geometry: geometrySchemas,
});
type Registry = typeof LANGUAGE_SCHEMAS;
export type FieldValue<T extends FieldType> = T extends {
  kind: 'enum';
  values: readonly (infer V)[];
}
  ? V
  : T extends { kind: 'number' }
    ? number
    : T extends { kind: 'bool' }
      ? boolean
      : T extends { kind: 'vec2' }
        ? readonly [number, number]
        : T extends { kind: 'vec3' }
          ? readonly [number, number, number]
          : T extends { kind: 'list'; of: infer E extends FieldType }
            ? readonly FieldValue<E>[]
            : T extends { kind: 'record'; schema: infer K extends keyof Registry }
              ? Fields<Registry[K]['fields']>
              : string;
type Fields<F extends DeclSchema['fields']> = {
  readonly [K in keyof F]: F[K] extends { optional: true; default?: never }
    ? FieldValue<F[K]['type']> | undefined
    : FieldValue<F[K]['type']>;
};
export type TypedDesign = {
  [K in keyof Registry]: {
    readonly schema: K;
    readonly value: Fields<Registry[K]['fields']>;
  };
}[keyof Registry];
