import type { AssetValueType } from '../../../../project/program/asset/contract';

type RelationOperation =
  | { readonly operation: 'convertTexels' }
  | { readonly operation: 'alignBox' }
  | { readonly operation: 'reflect'; readonly axis: 0 | 1 | 2 };

type RelationDefinition = RelationOperation & {
  readonly inputs: readonly AssetValueType[];
  readonly type: AssetValueType;
  readonly contextual: boolean;
};

const mirrorInputs = Object.freeze(['vec3<unit>', 'unit'] as const);
const mirror = (axis: 0 | 1 | 2) =>
  Object.freeze({
    operation: 'reflect',
    axis,
    inputs: mirrorInputs,
    type: 'vec3<unit>',
    contextual: true,
  } as const);

const signatures = Object.freeze({
  texels: Object.freeze({
    operation: 'convertTexels',
    inputs: Object.freeze(['unit', 'integer'] as const),
    type: 'texel',
    contextual: false,
  }),
  mirror_x: mirror(0),
  mirror_y: mirror(1),
  mirror_z: mirror(2),
  box_origin: Object.freeze({
    operation: 'alignBox',
    inputs: Object.freeze(['vec3<unit>', 'vec3<unit>', 'vec3<ratio>'] as const),
    type: 'vec3<unit>',
    contextual: true,
  }),
} satisfies Readonly<Record<string, RelationDefinition>>);

export type DesignCallName = keyof typeof signatures;
export type DesignCallSignature = (typeof signatures)[DesignCallName];

export const isDesignCall = (name: string): name is DesignCallName =>
  Object.hasOwn(signatures, name);

export const designCallSignature = (name: DesignCallName): DesignCallSignature => signatures[name];

const nonEmpty = (count: number): boolean => count >= 1;
const numericArities = Object.freeze({
  abs: (count: number) => count === 1,
  clamp: (count: number) => count === 3,
  min: nonEmpty,
  max: nonEmpty,
});

export type NumericCallName = keyof typeof numericArities;

export const isNumericCall = (name: string): name is NumericCallName =>
  Object.hasOwn(numericArities, name);

export const hasValidNumericCallArity = (name: NumericCallName, count: number): boolean =>
  numericArities[name](count);
