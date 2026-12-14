import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { AMBIENT_STAGE_BITS } from '../../../../library/sdk/spec/ambient';
import { layerExample, presetExample } from '../../../../library/sdk/language/ambience';

const layerId = 'ambience_layer';
const presetId = 'ambience_preset';

const stages = Object.keys(AMBIENT_STAGE_BITS).filter((key) => key !== 'all');
export const ambienceLayer = {
  id: layerId,
  kinds: ['module', 'world'],
  example: layerExample(layerId),
  since: 1,
  doc: 'One imported ambient voice with spatial and temporal controls.',
  fields: {
    sound: {
      type: { kind: 'ref', target: 'export' },
      optional: false,
      doc: 'Imported voice.',
    },
    gain: {
      type: { kind: 'number', unit: 'none', min: Number.MIN_VALUE, max: 1 },
      optional: false,
      doc: 'Linear gain.',
    },
    radius: {
      type: { kind: 'vec2', unit: 'none' },
      optional: false,
      doc: 'Inner and outer radii in metres.',
    },
    stages: {
      type: {
        kind: 'list',
        of: {
          kind: 'enum',
          values: stages,
        },
        maxItems: stages.length,
      },
      optional: false,
      doc: 'Active time stages.',
    },
    weather: {
      type: { kind: 'vec2', unit: 'none' },
      optional: true,
      default: [0, 0],
      doc: 'Rain and wind coupling.',
    },
    interval: {
      type: { kind: 'vec2', unit: 'second' },
      optional: true,
      doc: 'Minimum and maximum delays. Omit to loop.',
    },
  },
} as const satisfies RegisteredSchema;

export const ambiencePreset = {
  id: presetId,
  kinds: ['module', 'world'],
  example: presetExample(presetId),
  since: 1,
  doc: 'Layers mixed for one world ambience preset.',
  fields: {
    layers: {
      type: {
        kind: 'list',
        of: { kind: 'record', schema: ambienceLayer.id },
        maxItems: 64,
      },
      optional: false,
      doc: 'Ordered sound layers.',
    },
  },
} as const satisfies RegisteredSchema;

const tags = (doc: string) =>
  ({
    type: { kind: 'list', of: { kind: 'tag' }, maxItems: 128 },
    optional: true,
    default: [],
    doc,
  }) as const;
const query = (doc: string) =>
  ({ type: { kind: 'record', schema: 'ambience_query' }, optional: true, doc }) as const;
const sample = (id: string, body: string) =>
  'ashfox 1 module example { export design Example : ' + id + ' { ' + body + ' } }';
const filter = 'any = [cold];';
const condition = 'biome = { ' + filter + ' };';
const rule = 'when = { ' + condition + ' }; preset = Wind; stages = [day];';
export const ambienceSelectionSchemas = {
  ambience_query: {
    id: 'ambience_query',
    kinds: ['module'],
    since: 1,
    doc: 'Match a set of environment tags.',
    example: sample('ambience_query', filter),
    fields: {
      all: tags('Require every tag.'),
      any: tags('Require at least one listed tag.'),
      none: tags('Exclude these tags.'),
    },
  },
  ambience_when: {
    id: 'ambience_when',
    kinds: ['module'],
    since: 1,
    doc: 'Select one kind of sound bed.',
    example: sample('ambience_when', condition),
    fields: {
      biome: query('Biome tags.'),
      settlement: query('Settlement regime tags.'),
      weather: query('Weather profile tags.'),
    },
  },
  ambience_rule: {
    id: 'ambience_rule',
    kinds: ['module'],
    since: 1,
    doc: 'Attach one preset under a condition.',
    example: sample('ambience_rule', rule),
    fields: {
      when: {
        type: { kind: 'record', schema: 'ambience_when' },
        optional: false,
        doc: 'Bed selection.',
      },
      preset: {
        type: { kind: 'asset' },
        optional: false,
        doc: 'Local or qualified ambience preset.',
      },
      stages: { ...ambienceLayer.fields.stages, optional: true },
    },
  },
  ambience_rules: {
    id: 'ambience_rules',
    kinds: ['module'],
    since: 1,
    doc: 'Ordered environment rules.',
    example: sample('ambience_rules', 'rules = [MountainWind];'),
    fields: {
      rules: {
        type: { kind: 'list', of: { kind: 'asset' }, maxItems: 256 },
        optional: false,
        doc: 'Rules applied in declaration order.',
      },
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
