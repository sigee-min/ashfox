import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { AMBIENT_STAGE_BITS } from '../../../../library/sdk/spec/ambient';
import { layerExample, presetExample } from '../../../../library/src/language/ambience';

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
