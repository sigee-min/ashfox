import { floraForms, treeTiers } from '../../../../library/sdk/language/world';
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
  T_BOOL,
  T_RATIO,
  T_TAG,
  T_VEC2,
  enm,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const mod = { mod: 'grove', name: 'Sample' } as const;
const tagList = lst(T_TAG, 64);
const tags = req(tagList, 'Tags for world queries.');
const seedType = num(-2147483648, 2147483647, 'none', true);
const habitat = 'biome = wooded; weight = 1;';
const amount = opt(T_RATIO, 'Noise threshold.');

export const growthSchemas = {
  flora: modSchema(
    'flora',
    'Ground sprite',
    'tags = [wet]; form = cross; texture = plume;',
    {
      tags,
      form: req(enm(floraForms), 'Card arrangement.'),
      texture: req(T_ASSET, 'Sprite reference.'),
      upper: opt(T_TAG, 'Second sprite above the first.'),
      height: opt({ kind: 'vec2', unit: 'metre' }, 'Height range.'),
      card_width: opt(num(0.001, undefined, 'metre'), 'Card width.'),
      blades: opt(num(1, 16, 'none', true), 'Upright card count.'),
      bend: opt(T_RATIO, 'Tip deflection.'),
      emissive: opt(T_RATIO, 'Self illumination.'),
      wind: opt(T_RATIO, 'Wind response.'),
      tint: opt(T_BOOL, 'Tint by ground colour.'),
    },
    mod,
  ),
  flora_share: modSchema(
    'flora_share',
    'Relative weight',
    'plant = Plume; weight = 1;',
    {
      plant: req(T_ASSET, 'Plant design.'),
      weight: req(num(0.001), 'Positive weight.'),
    },
    mod,
  ),
  flora_patch: modSchema(
    'flora_patch',
    'First matching habitat',
    'habitats = [yard]; density = 1; species = [{ plant = Plume; weight = 1; }];',
    {
      habitats: req(tagList, 'Biomes or local habitats.'),
      density: req(T_RATIO, 'Coverage.'),
      shade: opt(T_BOOL, 'Require canopy shade.'),
      meadow_lt: amount,
      meadow_gt: amount,
      flower_lt: amount,
      flower_gt: amount,
      species: req(lst(rec('flora_share'), 64), 'Plant weights.'),
    },
    mod,
  ),
  tree_habitat: modSchema(
    'tree_habitat',
    'Relative weight',
    habitat,
    {
      biome: req(T_TAG, 'Biome identifier.'),
      weight: req(T_RATIO, 'Palette weight.'),
    },
    mod,
  ),
  tree_species: modSchema(
    'tree_species',
    'Growth and form',
    `tags = [tree]; tier = forest; branches = [high]; height = (10,16); crown = (4,8); trunk = (1,4); clearance = 3; bark = arch_oak_log; block = oak_log; leaves = oak; habitats = [{ ${habitat} }];`,
    {
      tags,
      seed_offset: opt(
        seedType,
        'Signed 32-bit value added to the terrain seed for tree variation. Defaults to zero and stays fixed across species renames.',
      ),
      tier: req(enm(treeTiers), 'Planting scale from the tree envelopes.'),
      branches: req(tagList, 'Branch designs in authored order.'),
      height: req(T_VEC2, 'Height range in metres.'),
      crown: req(T_VEC2, 'Crown spread in metres.'),
      trunk: req(T_VEC2, 'Trunk section in square metres.'),
      clearance: req(num(0), 'Minimum canopy clearance in metres.'),
      bark: req(T_TAG, 'Bark surface.'),
      block: req(T_TAG, 'Trunk block.'),
      leaves: opt(T_TAG, 'Leaf texture for leafy species.'),
      habitats: req(lst(rec('tree_habitat'), 64), 'Biome weights.'),
    },
    mod,
  ),
  tree_override: modSchema(
    'tree_override',
    'Species override',
    'species = std_species.urban_street_tree; height = (18, 18); leaves = custom_crown;',
    {
      species: req(T_ASSET, 'Tree species reference.'),
      height: opt(T_VEC2, 'Height range in metres.'),
      leaves: opt(T_ASSET, 'Foliage surface reference with a leaf_cluster recipe.'),
    },
    mod,
  ),
  natural_family: modSchema(
    'natural_family',
    'Collision group',
    'tags = [natural]; form = rock; variants = [stone];',
    {
      tags,
      seed_offset: opt(seedType, 'Offset the asset hash to preserve authored stamp variation.'),
      form: req(enm(['rock', 'log', 'shrub']), 'Collision class.'),
      variants: req(tagList, 'Authored design names.'),
    },
    mod,
  ),
} as const satisfies Record<string, RegisteredSchema>;
