import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { layerExample, presetExample } from './ambienceExamples';
import { tagQueryFields } from '../program/syntax/tagQuery';
import {
  T_ASSET,
  T_TAG,
  T_VEC2,
  def,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

export const ambienceLayer = {
  id: 'ambience_layer',
  kinds: ['module'],
  example: layerExample('ambience_layer'),
  since: 1,
  doc: 'Spatial sound',
  fields: {
    sound: req({ kind: 'ref', target: 'export' }, 'Imported voice.'),
    gain: req(num(Number.MIN_VALUE, 1), 'Linear gain.'),
    radius: req(T_VEC2, 'Inner and outer radii in metres.'),
    stages: opt(lst(T_TAG, 256, 1), 'Active time stages.'),
    weather: def(T_VEC2, [0, 0] as const, 'Rain and wind coupling.'),
    interval: opt({ kind: 'vec2', unit: 'second' }, 'Minimum and maximum delays. Omit to loop.'),
  },
} as const satisfies RegisteredSchema;

export const ambiencePreset = {
  id: 'ambience_preset',
  kinds: ['module'],
  example: presetExample('ambience_preset'),
  since: 1,
  doc: 'Layer mix',
  fields: {
    layers: req(lst(rec('ambience_layer'), 64), 'Ordered sound layers.'),
  },
} as const satisfies RegisteredSchema;

const filter = 'any = [cold];';
const condition = `weather = { ${filter} };`;

export const ambienceSelectionSchemas = {
  ambience_query: modSchema('ambience_query', 'Weather tags', filter, tagQueryFields),
  ambience_when: modSchema('ambience_when', 'Weather filter', condition, {
    weather: req(rec('ambience_query'), 'Weather profile tags.'),
  }),
  ambience_rule: modSchema(
    'ambience_rule',
    'Preset trigger',
    `when = { ${condition} }; preset = Wind;`,
    {
      when: req(rec('ambience_when'), 'Weather that plays the preset.'),
      preset: req(T_ASSET, 'Local or qualified ambience preset.'),
    },
  ),
  ambience_rules: modSchema('ambience_rules', 'Rule priority', 'rules = [RainBed];', {
    rules: req(lst(T_ASSET, 256), 'Rules applied in declaration order.'),
  }),
} as const satisfies Record<string, RegisteredSchema>;
