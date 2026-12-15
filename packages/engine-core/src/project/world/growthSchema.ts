import { floraForms, treeTiers } from '../../../../library/sdk/language/world';
import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: false }) as const;
const tag = { kind: 'tag' } as const;
const list = { kind: 'list', of: tag, maxItems: 64 } as const;
const pair = { kind: 'vec2', unit: 'none' } as const;
const base = { since: 1, kinds: ['module'] } as const;
const example = (id: string, text: string) =>
  'ashfox 1 module grove { export design Sample : ' + id + ' { ' + text + ' } }';
const habitat = 'biome = temperate_forest; weight = 1;';
const seed_offset = {
  type: { kind: 'number', unit: 'none', integer: true, min: -2147483648, max: 2147483647 },
  optional: true,
  doc: 'Offset the asset hash to preserve authored stamp variation.',
} as const;
const tags = field(list, 'Tags for world queries.');
const optional = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: true, doc }) as const;
const ratio = { kind: 'number', unit: 'none', min: 0, max: 1 } as const;
const amount = optional(ratio, 'Noise threshold.');
export const growthSchemas = {
  flora: {
    ...base,
    id: 'flora',
    doc: 'Ground cover with a registered sprite.',
    example: example('flora', 'tags = [wet]; form = cross; texture = plume;'),
    fields: {
      tags,
      form: field({ kind: 'enum', values: floraForms }, 'Card arrangement.'),
      texture: field({ kind: 'asset' }, 'Sprite reference.'),
      upper: optional(tag, 'Second sprite above the first.'),
      height: optional({ kind: 'vec2', unit: 'metre' }, 'Height range.'),
      width: optional({ kind: 'number', unit: 'metre', min: 0.001 }, 'Card width.'),
      blades: optional(
        { kind: 'number', unit: 'none', integer: true, min: 1, max: 16 },
        'Upright card count.',
      ),
      bend: optional(ratio, 'Tip deflection.'),
      emissive: optional(ratio, 'Self illumination.'),
      wind: optional(ratio, 'Wind response.'),
      tint: optional({ kind: 'bool' }, 'Tint by ground colour.'),
    },
  },
  flora_share: {
    ...base,
    id: 'flora_share',
    doc: 'Relative abundance.',
    example: example('flora_share', 'plant = Plume; weight = 1;'),
    fields: {
      plant: field({ kind: 'asset' }, 'Plant design.'),
      weight: field({ kind: 'number', unit: 'none', min: 0.001 }, 'Positive weight.'),
    },
  },
  flora_patch: {
    ...base,
    id: 'flora_patch',
    doc: 'First matching habitat rule in declaration order.',
    example: example(
      'flora_patch',
      'habitats = [yard]; density = 1; species = [{ plant = Plume; weight = 1; }];',
    ),
    fields: {
      habitats: field(list, 'Biomes or local habitats.'),
      density: field(ratio, 'Coverage.'),
      shade: optional({ kind: 'bool' }, 'Require canopy shade.'),
      meadow_lt: amount,
      meadow_gt: amount,
      flower_lt: amount,
      flower_gt: amount,
      species: field(
        { kind: 'list', of: { kind: 'record', schema: 'flora_share' }, maxItems: 64 },
        'Plant weights.',
      ),
    },
  },

  tree_habitat: {
    ...base,
    id: 'tree_habitat',
    doc: 'Relative abundance in a biome.',
    example: example('tree_habitat', habitat),
    fields: {
      biome: field(tag, 'Biome identifier.'),
      weight: field({ kind: 'number', unit: 'none', min: 0, max: 1 }, 'Palette weight.'),
    },
  },
  tree_species: {
    ...base,
    id: 'tree_species',
    doc: 'Measured growth limits and authored branching designs for an imported tree.',
    example: example(
      'tree_species',
      'tags = [tree]; tier = forest; branches = [high]; height = (10,16); crown = (4,8); trunk = (1,4); clearance = 3; bark = arch_oak_log; block = oak_log; leaves = oak; habitats = [{ ' +
        habitat +
        ' }];',
    ),
    fields: {
      tags,
      seed_offset,
      tier: field({ kind: 'enum', values: treeTiers }, 'Planting scale from the tree envelopes.'),
      branches: field(list, 'Branch designs in authored order.'),
      height: field(pair, 'Height range in metres.'),
      crown: field(pair, 'Crown spread in metres.'),
      trunk: field(pair, 'Trunk section in square metres.'),
      clearance: field(
        { kind: 'number', unit: 'none', min: 0 },
        'Minimum canopy clearance in metres.',
      ),
      bark: field(tag, 'Bark surface.'),
      block: field(tag, 'Trunk block.'),
      leaves: { type: tag, optional: true, doc: 'Leaf texture for leafy species.' },
      habitats: field(
        { kind: 'list', of: { kind: 'record', schema: 'tree_habitat' }, maxItems: 64 },
        'Biome weights.',
      ),
    },
  },
  natural_family: {
    ...base,
    id: 'natural_family',
    doc: 'Designs and collision class of an imported natural structure.',
    example: example('natural_family', 'tags = [natural]; form = rock; variants = [stone];'),
    fields: {
      tags,
      seed_offset,
      form: field({ kind: 'enum', values: ['rock', 'log', 'shrub'] }, 'Collision class.'),
      variants: field(list, 'Authored design names.'),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
