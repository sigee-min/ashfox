import type { RegisteredSchema } from '@ashfox/internal-contracts';
const kernels = [
  'fbm',
  'voronoi',
  'cracks',
  'planks',
  'bricks',
  'tiles',
  'strata',
  'speckle',
  'fibers',
  'bark',
  'ripples',
  'stripes',
  'blotch',
] as const;
const base = { since: 1, kinds: ['module', 'world'] } as const;
const scalar = (min: number, max: number, unit: 'none' | 'texel' = 'none', integer = false) =>
  ({ kind: 'number', unit, min, max, integer }) as const;
const layer = {
  ...base,
  id: 'texture_layer',
  doc: 'One periodic height operation.',
  example:
    'ashfox 1 module example { export design grain : texture_layer { kernel = fibers; scale = 4; } }',
  fields: {
    kernel: { type: { kind: 'enum', values: kernels }, optional: false, doc: 'Periodic pattern.' },
    scale: {
      type: scalar(1, 256, 'none', true),
      optional: true,
      default: 6,
      doc: 'Periods per tile.',
    },
    octaves: {
      type: scalar(1, 8, 'none', true),
      optional: true,
      default: 3,
      doc: 'Noise frequency bands.',
    },
    amount: { type: scalar(0, 1), optional: true, default: 1, doc: 'Height weight.' },
    width: {
      type: scalar(0, 256, 'texel'),
      optional: true,
      default: 1,
      doc: 'Line width at recipe resolution.',
    },
    phase: { type: scalar(0, 1), optional: true, default: 0, doc: 'Stripe shift in periods.' },
    pattern: {
      type: { kind: 'enum', values: ['vertical', 'horizontal', 'dashed', 'rings'] },
      optional: true,
      default: 'vertical',
      doc: 'Stripe layout.',
    },
    depth: { type: scalar(0, 1), optional: true, default: 0.5, doc: 'Joint depth.' },
  },
} as const satisfies RegisteredSchema;
const roughness = {
  ...base,
  id: 'texture_roughness',
  doc: 'Linear roughness response to normalized height.',
  example:
    'ashfox 1 module example { export design finish : texture_roughness { base = 0.9; from_height = -0.1; } }',
  fields: {
    base: { type: scalar(0, 1), optional: false, doc: 'Roughness at zero elevation.' },
    from_height: {
      type: scalar(-1, 1),
      optional: true,
      default: 0,
      doc: 'Change across the height interval.',
    },
  },
} as const satisfies RegisteredSchema;
const texture = {
  ...base,
  id: 'surface_texture',
  doc: 'Seamless height, albedo and roughness recipe.',
  example:
    'ashfox 1 module example { export design basalt : surface_texture { size = 64px; seed = 7; ramp = [#1d1f24, #2b2e35, #3c4049]; layers = [{ kernel = voronoi; scale = 6; amount = 0.6; }, { kernel = fbm; scale = 18; octaves = 3; amount = 0.3; }, { kernel = cracks; width = 1px; depth = 0.5; }]; roughness = { base = 0.9; from_height = -0.1; }; } }',
  fields: {
    size: { type: scalar(1, 512, 'texel', true), optional: false, doc: 'Reference edge length.' },
    seed: {
      type: scalar(0, 2147483647, 'none', true),
      optional: false,
      doc: 'Repeatable pattern seed.',
    },
    ramp: {
      type: { kind: 'list', of: { kind: 'color' }, maxItems: 16 },
      optional: false,
      doc: 'Shadow to highlight colours.',
    },
    layers: {
      type: { kind: 'list', of: { kind: 'record', schema: layer.id }, maxItems: 16 },
      optional: false,
      doc: 'Weighted height operations.',
    },
    roughness: {
      type: { kind: 'record', schema: roughness.id },
      optional: false,
      doc: 'Roughness parameters.',
    },
    contrast: {
      type: scalar(0.1, 8),
      optional: true,
      default: 1,
      doc: 'Height contrast around the midpoint.',
    },
    relief: { type: scalar(0.0001, 0.05), optional: true, default: 0.02, doc: 'Relief in metres.' },
    metallic: { type: scalar(0, 1), optional: true, default: 0, doc: 'Metal fraction.' },
  },
} as const satisfies RegisteredSchema;
const leaf = {
  ...base,
  id: 'leaf_texture',
  doc: 'A stamped leaf mask and periodic cluster layout.',
  example:
    'ashfox 1 module example { export design crown : leaf_texture { shape = rect; cluster_layout = ["dm", ".h"]; ramp = [#284a1c, #3e6c2a, #568a36, #72a644, #588831, #6c8834]; roughness = { base = 0.82; }; translucency = 0.34; } }',
  fields: {
    ramp: texture.fields.ramp,
    roughness: texture.fields.roughness,
    relief: texture.fields.relief,
    metallic: texture.fields.metallic,
    shape: {
      type: { kind: 'enum', values: ['rect', 'ellipse'] },
      optional: false,
      doc: 'Cell mask primitive.',
    },
    transform: {
      type: { kind: 'enum', values: ['none', 'mirror', 'flip', 'transpose'] },
      optional: true,
      default: 'none',
      doc: 'Lattice orientation.',
    },
    cluster_layout: {
      type: { kind: 'list', of: { kind: 'string' }, maxItems: 16 },
      optional: false,
      doc: 'Square grid with 1, 2, 4, 8 or 16 rows of d, m, l, h, g, b or a dot for air.',
    },
    translucency: { type: scalar(0, 1), optional: false, doc: 'Transmitted light fraction.' },
  },
} as const satisfies RegisteredSchema;
export const textureSchemas = {
  [leaf.id]: leaf,
  [layer.id]: layer,
  [roughness.id]: roughness,
  [texture.id]: texture,
} as const;
