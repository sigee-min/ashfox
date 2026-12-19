import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_BOOL,
  T_COLOR,
  def,
  enm,
  lst,
  modSchema,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const kinds = ['module', 'world'] as const;
const scalar = (min: number, max: number, unit: 'none' | 'texel' = 'none', integer = false) =>
  ({ kind: 'number', unit, min, max, integer }) as const;

const layer = modSchema(
  'texture_layer',
  'Height operation',
  'kernel = fibers; scale = 4;',
  {
    kernel: req(
      enm([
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
        'turf',
        'overhang',
        'bevel_frame',
        'masonry_bevel',
        'micro_fracture',
        'plank_grain',
      ]),
      'Periodic pattern.',
    ),
    scale: def(scalar(1, 256, 'none', true), 6, 'Periods per tile.'),
    rows: opt(scalar(1, 256, 'none', true), 'Brick course count per tile.'),
    stagger: def(scalar(0, 1), 0.5, 'Horizontal brick row stagger in cells.'),
    octaves: def(scalar(1, 8, 'none', true), 3, 'Noise frequency bands.'),
    amount: def(scalar(0, 1), 1, 'Height weight.'),
    width: def(scalar(0, 256, 'texel'), 1, 'Line width at recipe resolution.'),
    phase: def(scalar(0, 1), 0, 'Stripe or blade orientation shift in periods.'),
    pattern: def(enm(['vertical', 'horizontal', 'dashed', 'rings']), 'vertical', 'Stripe layout.'),
    joint_depth: def(scalar(0, 1), 0.5, 'Joint or groove depth.'),
    lip: def(scalar(0.05, 0.8), 0.22, 'Mean overhang lip depth from the top edge.'),
    amplitude: def(scalar(0, 0.5), 0.08, 'Overhang lip wave amplitude in tile fraction.'),
    under_ramp: opt(lst(T_COLOR, 16), 'Substrate shadow-to-highlight colours for overhang.'),
    under_roughness: opt(rec('texture_roughness'), 'Substrate roughness for overhang.'),
    under_seed: opt(scalar(0, 2147483647, 'none', true), 'Substrate pattern seed for overhang.'),
    under_contrast: def(scalar(0.1, 8), 1.35, 'Substrate height contrast for overhang.'),
    border: def(scalar(0.02, 0.45), 0.14, 'Bevel frame border width in tile fraction.'),
    recess: def(scalar(0, 1), 0.42, 'Bevel frame inner panel recess depth.'),
    bevel: opt(scalar(0.01, 0.3), 'Chamfer width fraction per masonry block.'),
    fracture_density: opt(scalar(0, 1), 'Branching crack density in [0, 1].'),
    nails: opt(T_BOOL, 'Seat recessed nail heads along plank butt ends.'),
  },
  { kinds, name: 'grain' },
);

const roughness = modSchema(
  'texture_roughness',
  'Height response',
  'base = 0.9; from_height = -0.1;',
  {
    base: req(scalar(0, 1), 'Roughness at zero elevation.'),
    from_height: def(scalar(-1, 1), 0, 'Change across the height interval.'),
  },
  { kinds, name: 'finish' },
);

const texture = modSchema(
  'surface_texture',
  'Seamless maps',
  'size = 64px; seed = 7; ramp = [#1d1f24, #2b2e35, #3c4049]; layers = [{ kernel = voronoi; scale = 6; amount = 0.6; }, { kernel = fbm; scale = 18; octaves = 3; amount = 0.3; }, { kernel = cracks; width = 1px; joint_depth = 0.5; }]; roughness = { base = 0.9; from_height = -0.1; };',
  {
    size: req(scalar(1, 512, 'texel', true), 'Reference edge length.'),
    seed: req(scalar(0, 2147483647, 'none', true), 'Repeatable pattern seed.'),
    ramp: req(lst(T_COLOR, 16), 'Shadow to highlight colours.'),
    layers: req(lst(rec('texture_layer'), 16), 'Weighted height operations.'),
    roughness: req(rec('texture_roughness'), 'Roughness parameters.'),
    contrast: def(scalar(0.1, 8), 1, 'Height contrast around the midpoint.'),
    relief: def(scalar(0.0001, 0.05), 0.02, 'Relief in metres.'),
    metallic: def(scalar(0, 1), 0, 'Metal fraction.'),
  },
  { kinds, name: 'basalt' },
);

const leafCluster = modSchema(
  'leaf_cluster',
  'Species leaf cluster maps',
  'seed = 11; shape = lobed; ramp = [#284a1c, #3e6c2a, #568a36, #72a644]; roughness = { base = 0.82; from_height = -0.18; }; translucency = 0.34;',
  {
    seed: texture.fields.seed,
    shape: req(
      enm([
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
      ]),
      'Botanical cluster silhouette.',
    ),
    accent: def(enm(['none', 'berry', 'snow']), 'none', 'Optional cluster accent.'),
    accent_ramp: def(lst(T_COLOR, 4), [] as const, 'Optional accent colours.'),
    twig_color: opt(T_COLOR, 'Optional interior shoot and petiole colour.'),
    density: def(scalar(0.3, 1), 0.72, 'Target interior foliage coverage.'),
    leaf_scale: def(scalar(0.4, 2), 1, 'Relative leaf blade size.'),
    ramp: texture.fields.ramp,
    roughness: texture.fields.roughness,
    relief: texture.fields.relief,
    metallic: texture.fields.metallic,
    translucency: req(scalar(0, 1), 'Transmitted light fraction.'),
  },
  { kinds, name: 'crown' },
);

export const textureSchemas = {
  leaf_cluster: leafCluster,
  texture_layer: layer,
  texture_roughness: roughness,
  surface_texture: texture,
} as const satisfies Record<string, RegisteredSchema>;
