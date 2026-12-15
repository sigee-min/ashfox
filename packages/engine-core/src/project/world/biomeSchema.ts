import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: false }) as const;
const optional = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: true }) as const;
const base = { since: 1, kinds: ['module'] } as const;
const sample = (id: string, body: string) =>
  'ashfox 1 module example { export design Example : ' + id + ' { ' + body + ' } }';
const number = { kind: 'number', unit: 'none' } as const;
const asset = { kind: 'asset' } as const;
const pair = { kind: 'vec2', unit: 'none' } as const;
const metres = { kind: 'vec2', unit: 'metre' } as const;
const rules = {
  kind: 'list',
  of: { kind: 'record', schema: 'terrain_rule' },
  minItems: 1,
  maxItems: 64,
} as const;
export const biomeSchemas = {
  terrain_catalog: {
    ...base,
    id: 'terrain_catalog',
    doc: 'Stable grid order. Additional records follow in identifier order.',
    example: sample('terrain_catalog', 'biomes = [Meadow]; climates = [Mild]; primary = Mild;'),
    fields: {
      biomes: field({ kind: 'list', of: asset, minItems: 1, maxItems: 256 }, 'Biome grid order.'),
      climates: field(
        { kind: 'list', of: asset, minItems: 1, maxItems: 256 },
        'Climate grid order.',
      ),
      primary: field(asset, 'Default region climate.'),
    },
  },
  yard_band: {
    ...base,
    id: 'yard_band',
    doc: 'Elevations where trees in this habitat contribute to yard planting.',
    example: sample('yard_band', 'min = 12;'),
    fields: {
      min: optional(number, 'Inclusive lower bound.'),
      below: optional(number, 'Exclusive upper bound.'),
    },
  },
  biome_flora: {
    ...base,
    id: 'biome_flora',
    doc: 'Ground cover on dry terrain.',
    example: sample('biome_flora', 'query = { all = [flower]; }; density = 0.2;'),
    fields: {
      query: field({ kind: 'record', schema: 'asset_query' }, 'Plant tags.'),
      density: field({ ...number, min: 0, max: 1 }, 'Coverage fraction.'),
    },
  },
  biome_range: {
    ...base,
    id: 'biome_range',
    doc: 'Inclusive local climate bounds.',
    example: sample('biome_range', 'temperature = (0, 1); humidity = (0, 1);'),
    fields: {
      temperature: field(pair, 'Temperature interval.'),
      humidity: field(pair, 'Moisture interval.'),
    },
  },
  climate_rule: {
    ...base,
    id: 'climate_rule',
    doc: 'First matching ground cover.',
    example: sample('climate_rule', 'biome = Meadow;'),
    fields: {
      biome: field(asset, 'Biome reference.'),
      temperature_below: optional(number, 'Exclusive upper temperature bound.'),
      sediment_max: optional(number, 'Maximum sediment.'),
      sediment_above: optional(number, 'Exclusive lower sediment bound.'),
      fertility_above: optional(
        number,
        'Exclusive lower moisture bound after sediment enrichment.',
      ),
    },
  },
  climate_profile: {
    ...base,
    id: 'climate_profile',
    doc: 'Region climate and ordered terrain choices.',
    example: sample(
      'climate_profile',
      'label = mild; temperature = 0.5; humidity = 0.5; exposed = Ridge; submerged = Deep; channel = Bed; cover = [{biome = Meadow;}];',
    ),
    fields: {
      label: field({ kind: 'tag' }, 'Region climate name.'),
      temperature: field(number, 'Base temperature.'),
      humidity: field(number, 'Base humidity.'),
      submerged: field(asset, 'Submerged ground.'),
      channel: field(asset, 'River channels.'),
      exposed: field(asset, 'Exposed substrate.'),
      shore: optional(asset, 'Low shoreline.'),
      frozen_cover: optional(asset, 'Frozen high ground.'),
      snow_line: optional(pair, 'Normal and cold snow lines.'),
      cover: field(
        { kind: 'list', of: { kind: 'record', schema: 'climate_rule' }, minItems: 1, maxItems: 64 },
        'Ordered choices ending with an unconditional biome.',
      ),
    },
  },
  terrain_condition: {
    ...base,
    id: 'terrain_condition',
    doc: 'All specified intervals must match.',
    example: sample('terrain_condition', 'moisture = (0, 1);'),
    fields: {
      altitude_above: optional(number, 'Height above sea level strictly above this threshold.'),
      altitude_below: optional(number, 'Height above sea level strictly below this threshold.'),
      altitude_max: optional(number, 'Height above sea level at most this threshold.'),
      detail_above: optional(number, 'Fine noise strictly above this threshold.'),
      noise_above: optional(number, 'Broad noise strictly above this threshold.'),
      noise_below: optional(number, 'Broad noise strictly below this threshold.'),
      normal_below: optional(
        number,
        'Vertical component of the surface normal strictly below this threshold.',
      ),
      normal_min: optional(
        number,
        'Vertical component of the surface normal at least this threshold.',
      ),
      river_min: optional(number, 'River influence at least this threshold.'),
      strata_above: optional(number, 'Rock band signal strictly above this threshold.'),
      strata_below: optional(number, 'Rock band signal strictly below this threshold.'),
      slope: optional({ kind: 'vec2', unit: 'degree' }, 'Slope in degrees.'),
      height: optional(metres, 'Height above sea level.'),
      moisture: optional(pair, 'Soil moisture.'),
      distance_to_water: optional(metres, 'Distance to a wet cell.'),
      noise: optional(pair, 'Broad terrain noise.'),
    },
  },
  terrain_rule: {
    ...base,
    id: 'terrain_rule',
    doc: 'First matching surface wins.',
    example: sample('terrain_rule', 'surface = Stone;'),
    fields: {
      surface: field(asset, 'Surface reference.'),
      when: optional({ kind: 'record', schema: 'terrain_condition' }, 'Selection ranges.'),
    },
  },
  terrain_overlay: {
    ...base,
    id: 'terrain_overlay',
    doc: 'Shared priority rules.',
    example: sample(
      'terrain_overlay',
      'river = (0.1, 0.5); surfaces = [{surface = Stone; when = { river_min = 0.2; };}];',
    ),
    fields: {
      river: field(pair, 'Open interval of river influence for the overlay.'),
      surfaces: field(rules, 'Rules evaluated first.'),
    },
  },
  biome: {
    ...base,
    id: 'biome',
    doc: 'Terrain surface distribution.',
    example: sample('biome', 'surfaces = [{surface = Stone;}]; horizon = #ababab;'),
    fields: {
      yard: optional(
        { kind: 'record', schema: 'yard_band' },
        'Include tree weights in yards within this elevation band.',
      ),
      tags: optional({ kind: 'list', of: { kind: 'tag' }, maxItems: 128 }, 'Biome traits.'),
      strata: optional(
        { kind: 'list', of: asset, minItems: 1, maxItems: 2 },
        'Rock surfaces from shallow to deep.',
      ),
      flora: optional(
        { kind: 'list', of: { kind: 'record', schema: 'biome_flora' }, maxItems: 64 },
        'Plant selections.',
      ),
      climate: optional(
        { kind: 'record', schema: 'biome_range' },
        'Select land in this temperature and humidity range.',
      ),
      splat: optional(
        { kind: 'enum', values: ['rock', 'frozen', 'vegetated', 'sand'] },
        'Terrain blend channel.',
      ),
      overlay: optional(asset, 'Shared priority rules.'),
      surfaces: field(rules, 'End with an unconditional surface.'),
      base: optional(asset, 'Coarse terrain surface.'),
      slot: optional(asset, 'Variant atlas slot for the base material.'),
      horizon: field({ kind: 'color' }, 'Far terrain colour.'),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
