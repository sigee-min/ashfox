import type { DeclSchema, FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
import { deepFreeze } from '../../../immutable';
import { ambienceLayer, ambiencePreset } from '../../world/ambienceSchema';

export const LANGUAGE_SCHEMAS = deepFreeze({
  [ambienceLayer.id]: ambienceLayer,
  [ambiencePreset.id]: ambiencePreset,
} satisfies Record<string, RegisteredSchema>);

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
