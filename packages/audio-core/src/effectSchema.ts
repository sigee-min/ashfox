import { blockSchema, type RegisteredSchema } from '@ashfox/internal-contracts';
export const MATERIAL_ACTIONS = ['mallet', 'scrape', 'bounce'] as const;
export const LAYERS = ['whoosh', 'transient', 'body'] as const;
export type Layer = (typeof LAYERS)[number];
export const materials = [
  'flesh',
  'metal',
  'stone',
  'wood',
  'shell',
  'jelly',
  'bone',
  'energy_membrane',
  'glass',
] as const;

// Each target increases linearly over the normalized author range.
export const effectControls = {
  intensity: { target: 'step.gain', low: 0.1, initial: 0.5, high: 1 },
  size: { target: 'material.size', low: 0.5, initial: 0.5, high: 2 },
  hardness: { target: 'material.hardness', low: 0, initial: 0.5, high: 1 },
  damping: { target: 'material.damping', low: 0, initial: 0.5, high: 1 },
  variation: { target: 'vary_pitch (± cents)', low: 0, initial: 0.5, high: 100 },
} as const;
export type Control = keyof typeof effectControls;
export type EffectControls = Readonly<Record<Control, number>>;
export const keys = Object.keys(effectControls) as Control[];
export const controlsSchema = blockSchema('sound.sfx', [], keys);
export const layerFields = {
  at: ['at', 'sec'],
  duration: ['duration', 'sec'],
  sweetener: ['sweetener', 'voice'],
} as const;

export const effectSchemas: readonly RegisteredSchema[] = [
  {
    id: 'sfx',
    kinds: ['sound'],
    example: 'sfx { whoosh { duration = 400ms; } }',
    since: 1,
    doc: 'Choose one or more procedural layers. Each target increases linearly from 0 to 1.',
    fields: {
      ...Object.fromEntries(
        keys.map((key) => {
          const { target, low, high, initial } = effectControls[key];
          return [
            key,
            {
              type: { kind: 'number', unit: 'ratio', min: 0, max: 1 },
              optional: true,
              default: initial,
              doc: target + ' increases from ' + low + ' to ' + high + '.',
            },
          ];
        }),
      ),
      material: {
        type: { kind: 'enum', values: materials },
        optional: true,
        doc: 'Physical role, required for body.',
      },
      action: {
        type: { kind: 'enum', values: MATERIAL_ACTIONS },
        optional: true,
        default: 'mallet',
        doc: 'Excitation of the body.',
      },
      bank: {
        type: { kind: 'string' },
        optional: true,
        doc: 'Modal profile name or alias.name. Defaults to the material role.',
      },
      ...Object.fromEntries(
        LAYERS.map((layer) => [
          layer,
          {
            type: { kind: 'record', schema: 'sfx_layer' },
            optional: true,
            doc: 'The ' + layer + ' layer.',
          },
        ]),
      ),
    },
  },
  {
    id: 'sfx_layer',
    kinds: ['sound'],
    example: 'transient { duration = 30ms; }',
    since: 1,
    doc: 'One timed voice and an optional accent.',
    fields: {
      at: {
        type: { kind: 'number', unit: 'second', min: 0, max: 30 },
        optional: true,
        default: 0,
        doc: 'Start time.',
      },
      duration: {
        type: { kind: 'number', unit: 'second', min: 0.02, max: 30 },
        optional: false,
        doc: 'Duration of both steps.',
      },
      sweetener: {
        type: { kind: 'string' },
        optional: true,
        doc: 'Local or imported accent voice.',
      },
    },
  },
];
