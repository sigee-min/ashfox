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
  doc: 'Height operation',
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
    joint_depth: {
      type: scalar(0, 1),
      optional: true,
      default: 0.5,
      doc: 'Joint depth.',
    },
  },
} as const satisfies RegisteredSchema;
const roughness = {
  ...base,
  id: 'texture_roughness',
  doc: 'Height response',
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
  doc: 'Seamless maps',
  example:
    'ashfox 1 module example { export design basalt : surface_texture { size = 64px; seed = 7; ramp = [#1d1f24, #2b2e35, #3c4049]; layers = [{ kernel = voronoi; scale = 6; amount = 0.6; }, { kernel = fbm; scale = 18; octaves = 3; amount = 0.3; }, { kernel = cracks; width = 1px; joint_depth = 0.5; }]; roughness = { base = 0.9; from_height = -0.1; }; } }',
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
const leafCluster = {
  ...base,
  id: 'leaf_cluster',
  doc: 'Species leaf cluster maps',
  example:
    'ashfox 1 module example { export design crown : leaf_cluster { seed = 11; shape = lobed; ramp = [#284a1c, #3e6c2a, #568a36, #72a644]; roughness = { base = 0.82; from_height = -0.18; }; translucency = 0.34; } }',
  fields: {
    seed: texture.fields.seed,
    shape: {
      type: {
        kind: 'enum',
        values: [
          'lobed',
          'ovate',
          'needle',
          'frond',
          'lanceolate',
          'blossom',
          'palmate',
          'cordate',
          'scale',
          'bipinnate',
          'fan',
          'vine',
        ],
      },
      optional: false,
      doc: 'Botanical cluster silhouette.',
    },
    accent: {
      type: { kind: 'enum', values: ['none', 'berry', 'snow'] },
      optional: true,
      default: 'none',
      doc: 'Optional cluster accent.',
    },
    accent_ramp: {
      type: { kind: 'list', of: { kind: 'color' }, maxItems: 4 },
      optional: true,
      default: [],
      doc: 'Optional accent colours.',
    },
    twig_color: {
      type: { kind: 'color' },
      optional: true,
      doc: 'Optional interior shoot and petiole colour.',
    },
    density: {
      type: scalar(0.3, 1),
      optional: true,
      default: 0.72,
      doc: 'Target interior foliage coverage.',
    },
    leaf_scale: {
      type: scalar(0.4, 2),
      optional: true,
      default: 1,
      doc: 'Relative leaf blade size.',
    },
    ramp: texture.fields.ramp,
    roughness: texture.fields.roughness,
    relief: texture.fields.relief,
    metallic: texture.fields.metallic,
    translucency: { type: scalar(0, 1), optional: false, doc: 'Transmitted light fraction.' },
  },
} as const satisfies RegisteredSchema;
export const textureSchemas = {
  [leafCluster.id]: leafCluster,
  [layer.id]: layer,
  [roughness.id]: roughness,
  [texture.id]: texture,
} as const;
