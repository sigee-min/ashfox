import type { AssetGeometryBlock } from '../../../project/program/asset/contract';
import type { AssetExpectedType } from './value/contract';
import type { TypedGeometryStatement } from './contract';

type GeometryKind = AssetGeometryBlock['keyword'];
type OptionName = Extract<TypedGeometryStatement, { kind: 'typed-geometry-option' }>['name'];
export interface GeometryOption {
  readonly name: OptionName;
  readonly allowed: readonly string[];
}
interface Descriptor {
  readonly role: 'primitive' | 'node' | 'slot';
  readonly fields: Readonly<Record<string, AssetExpectedType>>;
  readonly required: readonly string[];
  readonly option: GeometryOption | null;
}

const transform = {
  position: 'vec3<unit>',
  rotation: 'vec3<degree>',
  visible: 'bool',
} as const;
const pivoted = { ...transform, pivot: 'vec3<unit>' } as const;
const positioned = { ...pivoted, origin: 'vec3<unit>' } as const;
const solid = {
  ...positioned,
  size: 'vec3<unit>',
  inflate: 'unit',
  mirror: 'bool',
} as const;
const planar = {
  ...positioned,
  size: 'vec2<unit>',
  u_axis: 'vec3<unit>',
  v_axis: 'vec3<unit>',
} as const;
const axis: GeometryOption = { name: 'axis', allowed: ['x', 'y', 'z'] };

export const geometryKinds: Readonly<Record<GeometryKind, Descriptor>> = Object.freeze({
  bone: { role: 'node', fields: pivoted, required: [], option: null },
  locator: { role: 'node', fields: transform, required: [], option: null },
  face: {
    role: 'node',
    fields: { enabled: 'bool', rotation: 'integer' },
    required: [],
    option: null,
  },
  cube: {
    role: 'primitive',
    fields: solid,
    required: ['origin', 'size'],
    option: null,
  },
  plane: {
    role: 'primitive',
    fields: planar,
    required: ['origin', 'size', 'u_axis', 'v_axis'],
    option: null,
  },
  taper: {
    role: 'primitive',
    fields: { ...solid, top_scale: 'vec2<ratio>' },
    required: ['origin', 'size', 'top_scale'],
    option: axis,
  },
  wedge: {
    role: 'primitive',
    fields: solid,
    required: ['origin', 'size'],
    option: { name: 'slope', allowed: ['north', 'south', 'east', 'west'] },
  },
  cylinder: {
    role: 'primitive',
    fields: {
      ...positioned,
      radius: 'unit',
      radius_top: 'unit',
      height: 'unit',
      sides: 'integer',
    },
    required: ['origin', 'radius', 'height'],
    option: axis,
  },
  expression_slot: {
    role: 'slot',
    fields: planar,
    required: ['size'],
    option: {
      name: 'placement',
      allowed: ['front', 'lateral_pair', 'corner_wrap'],
    },
  },
});

const reservedOptions = new Set<string>(
  Object.values(geometryKinds).flatMap(({ option }) => (option ? [option.name] : [])),
);

export const isSlotField = (name: string): boolean =>
  Object.hasOwn(geometryKinds.expression_slot.fields, name) ||
  geometryKinds.expression_slot.option?.name === name;

export const isSlotVariant = (name: string): boolean =>
  !isSlotField(name) && name !== 'mirror_x' && !reservedOptions.has(name);
