import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { AMBIENT_STAGE_BITS } from '../../../../library/sdk/spec/ambient';
import { layerExample, presetExample } from '../../../../library/sdk/language/ambience';
import { tagQueryFields } from '../program/syntax/tagQuery';
import {
  T_ASSET,
  T_VEC2,
  def,
  enm,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const stages = Object.keys(AMBIENT_STAGE_BITS).filter((key) => key !== 'all');
const stageList = lst(enm(stages), stages.length);

export const ambienceLayer = {
  id: 'ambience_layer',
  kinds: ['module', 'world'],
  example: layerExample('ambience_layer'),
  since: 1,
  doc: 'Spatial sound',
  fields: {
    sound: req({ kind: 'ref', target: 'export' }, 'Imported voice.'),
    gain: req(num(Number.MIN_VALUE, 1), 'Linear gain.'),
    radius: req(T_VEC2, 'Inner and outer radii in metres.'),
    stages: req(stageList, 'Active time stages.'),
    weather: def(T_VEC2, [0, 0] as const, 'Rain and wind coupling.'),
    interval: opt({ kind: 'vec2', unit: 'second' }, 'Minimum and maximum delays. Omit to loop.'),
  },
} as const satisfies RegisteredSchema;

export const ambiencePreset = {
  id: 'ambience_preset',
  kinds: ['module', 'world'],
  example: presetExample('ambience_preset'),
  since: 1,
  doc: 'Layer mix',
  fields: {
    layers: req(lst(rec('ambience_layer'), 64), 'Ordered sound layers.'),
  },
} as const satisfies RegisteredSchema;

const query = (doc: string) => opt(rec('ambience_query'), doc);
const filter = 'any = [cold];';
const condition = `biome = { ${filter} };`;

export const ambienceSelectionSchemas = {
  ambience_query: modSchema('ambience_query', 'Environment tags', filter, tagQueryFields),
  ambience_when: modSchema('ambience_when', 'Sound bed filter', condition, {
    biome: query('Biome tags.'),
    settlement: query('Settlement regime tags.'),
    weather: query('Weather profile tags.'),
  }),
  ambience_rule: modSchema(
    'ambience_rule',
    'Preset trigger',
    `when = { ${condition} }; preset = Wind; stages = [day];`,
    {
      when: req(rec('ambience_when'), 'Bed selection.'),
      preset: req(T_ASSET, 'Local or qualified ambience preset.'),
      stages: opt(stageList, 'Active time stages.'),
    },
  ),
  ambience_rules: modSchema('ambience_rules', 'Rule priority', 'rules = [MountainWind];', {
    rules: req(lst(T_ASSET, 256), 'Rules applied in declaration order.'),
  }),
} as const satisfies Record<string, RegisteredSchema>;
