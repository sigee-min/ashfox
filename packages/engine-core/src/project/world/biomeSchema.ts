import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
  T_COLOR,
  T_NUM,
  T_RATIO,
  T_TAG,
  T_VEC2,
  enm,
  lst,
  modSchema,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const metres = { kind: 'vec2', unit: 'metre' } as const;
const rules = lst(rec('terrain_rule'), 64, 1);

export const biomeSchemas = {
  terrain_catalog: modSchema(
    'terrain_catalog',
    'Grid order, then remaining IDs sorted',
    'biomes = [Meadow]; climates = [Mild]; primary = Mild;',
    {
      biomes: req(lst(T_ASSET, 256, 1), 'Biome grid order.'),
      climates: req(lst(T_ASSET, 256, 1), 'Climate grid order.'),
      primary: req(T_ASSET, 'Default region climate.'),
    },
  ),
  yard_band: modSchema('yard_band', 'Yard planting elevations', 'min = 12;', {
    min: opt(T_NUM, 'Inclusive lower bound.'),
    below: opt(T_NUM, 'Exclusive upper bound.'),
  }),
  biome_flora: modSchema(
    'biome_flora',
    'Dry ground cover',
    'query = { all = [flower]; }; density = 0.2;',
    {
      query: req(rec('asset_query'), 'Plant tags.'),
      density: req(T_RATIO, 'Coverage fraction.'),
    },
  ),
  biome_range: modSchema(
    'biome_range',
    'Inclusive climate bounds',
    'temperature = (0, 1); humidity = (0, 1);',
    {
      temperature: req(T_VEC2, 'Temperature interval.'),
      humidity: req(T_VEC2, 'Moisture interval.'),
    },
  ),
  climate_rule: modSchema('climate_rule', 'First matching ground cover', 'biome = Meadow;', {
    biome: req(T_ASSET, 'Biome reference.'),
    temperature_below: opt(T_NUM, 'Exclusive upper temperature bound.'),
    sediment_max: opt(T_NUM, 'Maximum sediment.'),
    sediment_above: opt(T_NUM, 'Exclusive lower sediment bound.'),
    fertility_above: opt(T_NUM, 'Exclusive lower moisture bound after sediment enrichment.'),
  }),
  climate_profile: modSchema(
    'climate_profile',
    'Terrain choices',
    'label = mild; temperature = 0.5; humidity = 0.5; exposed = Ridge; submerged = Deep; channel = Bed; cover = [{biome = Meadow;}];',
    {
      label: req(T_TAG, 'Region climate name.'),
      temperature: req(T_NUM, 'Base temperature.'),
      humidity: req(T_NUM, 'Base humidity.'),
      submerged: req(T_ASSET, 'Submerged ground.'),
      channel: req(T_ASSET, 'River channels.'),
      exposed: req(T_ASSET, 'Exposed substrate.'),
      shore: opt(T_ASSET, 'Low shoreline.'),
      frozen_cover: opt(T_ASSET, 'Frozen high ground.'),
      snow_line: opt(T_VEC2, 'Normal and cold snow lines.'),
      cover: req(
        lst(rec('climate_rule'), 64, 1),
        'Ordered choices ending with an unconditional biome.',
      ),
    },
  ),
  terrain_condition: modSchema('terrain_condition', 'Match all ranges', 'moisture = (0, 1);', {
    altitude_above: opt(T_NUM, 'Height above sea level strictly above this threshold.'),
    altitude_below: opt(T_NUM, 'Height above sea level strictly below this threshold.'),
    altitude_max: opt(T_NUM, 'Height above sea level at most this threshold.'),
    detail_above: opt(T_NUM, 'Fine noise strictly above this threshold.'),
    noise_above: opt(T_NUM, 'Broad noise strictly above this threshold.'),
    noise_below: opt(T_NUM, 'Broad noise strictly below this threshold.'),
    normal_below: opt(
      T_NUM,
      'Vertical component of the surface normal strictly below this threshold.',
    ),
    normal_min: opt(T_NUM, 'Vertical component of the surface normal at least this threshold.'),
    river_min: opt(T_NUM, 'River influence at least this threshold.'),
    strata_above: opt(T_NUM, 'Rock band signal strictly above this threshold.'),
    strata_below: opt(T_NUM, 'Rock band signal strictly below this threshold.'),
    slope: opt({ kind: 'vec2', unit: 'degree' }, 'Slope in degrees.'),
    height: opt(metres, 'Height above sea level.'),
    moisture: opt(T_VEC2, 'Soil moisture.'),
    distance_to_water: opt(metres, 'Distance to a wet cell.'),
    noise: opt(T_VEC2, 'Broad terrain noise.'),
  }),
  terrain_rule: modSchema('terrain_rule', 'First match wins', 'surface = Stone;', {
    surface: req(T_ASSET, 'Surface reference.'),
    when: opt(rec('terrain_condition'), 'Selection ranges.'),
  }),
  terrain_overlay: modSchema(
    'terrain_overlay',
    'Shared rules',
    'river = (0.1, 0.5); surfaces = [{surface = Stone; when = { river_min = 0.2; };}];',
    {
      river: req(T_VEC2, 'Open interval of river influence for the overlay.'),
      surfaces: req(rules, 'Rules evaluated first.'),
    },
  ),
  biome: modSchema(
    'biome',
    'Terrain cover',
    'surfaces = [{surface = Stone;}]; horizon = #ababab;',
    {
      yard: opt(rec('yard_band'), 'Include tree weights in yards within this elevation band.'),
      tags: opt(lst(T_TAG, 128), 'Biome traits.'),
      strata: opt(lst(T_ASSET, 2, 1), 'Rock surfaces from shallow to deep.'),
      flora: opt(lst(rec('biome_flora'), 64), 'Plant selections.'),
      climate: opt(rec('biome_range'), 'Select land in this temperature and humidity range.'),
      splat: opt(enm(['rock', 'frozen', 'vegetated', 'sand']), 'Terrain blend channel.'),
      overlay: opt(T_ASSET, 'Shared priority rules.'),
      surfaces: req(rules, 'End with an unconditional surface.'),
      base: opt(T_ASSET, 'Coarse terrain surface.'),
      slot: opt(T_ASSET, 'Variant atlas slot for the base material.'),
      horizon: req(T_COLOR, 'Far terrain colour.'),
    },
  ),
} as const satisfies Record<string, RegisteredSchema>;
