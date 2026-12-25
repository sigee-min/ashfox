import type { AssetValueType } from './baseTypes';
type OptionName = 'axis' | 'slope' | 'placement';
export interface GeometryOption {
  readonly name: OptionName;
  readonly allowed: readonly string[];
}
interface Descriptor {
  readonly role: 'primitive' | 'node' | 'slot';
  readonly fields: Readonly<Record<string, AssetValueType>>;
  readonly required: readonly string[];
  readonly option: GeometryOption | null;
}

const transform = {
  at: 'vec3<unit>',
  rotate: 'vec3<degree>',
  visible: 'bool',
} as const;
const pivoted = { ...transform, pivot: 'vec3<unit>' } as const;

const solid = {
  ...pivoted,
  offset: 'vec3<unit>',
  grip_contact: 'bool',
  size: 'vec3<unit>',
  inflate: 'unit',
  mirror: 'bool',
} as const;
const planar = {
  ...pivoted,
  size: 'vec2<unit>',
  u_axis: 'vec3<unit>',
  v_axis: 'vec3<unit>',
} as const;
const axis: GeometryOption = { name: 'axis', allowed: ['x', 'y', 'z'] };

const descriptors = {
  bone: { role: 'node', fields: pivoted, required: [], option: null },
  locator: {
    role: 'node',
    fields: {
      ...transform,
      role: 'string',
      frame: 'string',
      capacity: 'vec3<unit>',
      load: 'vec3<unit>',
      entry: 'vec3<unit>',
      exit: 'vec3<unit>',
      lift: 'unit',
      clip: 'string',
      time: 'second',
    },
    required: [],
    option: null,
  },
  face: {
    role: 'node',
    fields: { enabled: 'bool', rotate: 'integer' },
    required: [],
    option: null,
  },
  cube: {
    role: 'primitive',
    fields: solid,
    required: ['at', 'size'],
    option: null,
  },
  plane: {
    role: 'primitive',
    fields: planar,
    required: ['at', 'size', 'u_axis', 'v_axis'],
    option: null,
  },
  taper: {
    role: 'primitive',
    fields: { ...solid, top_scale: 'vec2<ratio>' },
    required: ['at', 'size', 'top_scale'],
    option: axis,
  },
  wedge: {
    role: 'primitive',
    fields: solid,
    required: ['at', 'size'],
    option: { name: 'slope', allowed: ['north', 'south', 'east', 'west'] },
  },
  cylinder: {
    role: 'primitive',
    fields: {
      ...pivoted,
      offset: 'vec3<unit>',
      radius: 'unit',
      radius_top: 'unit',
      height: 'unit',
      sides: 'integer',
    },
    required: ['at', 'radius', 'height'],
    option: axis,
  },
  expression_slot: {
    role: 'slot',
    fields: { ...planar, offset: 'vec3<unit>' },
    required: ['size'],
    option: {
      name: 'placement',
      allowed: ['front', 'lateral_pair', 'corner_wrap'],
    },
  },
} satisfies Record<string, Descriptor>;
export const geometryKinds: Readonly<Record<keyof typeof descriptors, Descriptor>> =
  Object.freeze(descriptors);

const reservedOptions = new Set<string>(
  Object.values(geometryKinds).flatMap(({ option }) => (option ? [option.name] : [])),
);

export const isSlotField = (name: string): boolean =>
  Object.hasOwn(geometryKinds.expression_slot.fields, name) ||
  geometryKinds.expression_slot.option?.name === name;

export const isSlotVariant = (name: string): boolean =>
  !isSlotField(name) && name !== 'mirror_x' && !reservedOptions.has(name);
