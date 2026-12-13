import { surfaceFlags } from '../../../../library/sdk/language/surface';
export { surfaceFlags };
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { SURFACE_CLASSES } from '../../../../library/sdk/spec/surface';

const tag = { kind: 'tag' } as const;
const fraction = (doc: string) =>
  ({ type: { kind: 'number', unit: 'none', min: 0, max: 1 }, optional: true, doc }) as const;
export const surface = {
  id: 'surface',
  kinds: ['module', 'world'],
  since: 1,
  doc: 'A named world material and its texture and contact properties.',
  example:
    'ashfox 1 module example { export design Basalt : surface { tags = [rock, dark]; texture = textures.basalt; roughness = 0.9; metallic = 0; emissive = 0; height = 0.4; variants = 4; tiling = world; flags = { wet = true; snow = true; triplanar = true; }; } }',
  fields: {
    tiles: {
      type: { kind: 'list', of: tag, maxItems: 64 },
      optional: true,
      default: [],
      doc: 'Block face identifiers bound to this surface.',
    },
    tags: {
      type: { kind: 'list', of: tag, maxItems: 32 },
      optional: true,
      default: [],
      doc: 'Classification tags.',
    },
    texture: { type: tag, optional: false, doc: 'Source texture.' },
    roughness: fraction('Roughness.'),
    metallic: fraction('Metal fraction.'),
    emissive: {
      type: { kind: 'number', unit: 'none', min: 0 },
      optional: true,
      default: 0,
      doc: 'Emission intensity.',
    },
    emission_color: {
      type: { kind: 'vec3', unit: 'none' },
      optional: true,
      doc: 'Linear RGB emission tint.',
    },
    height: fraction('Relief.'),
    variants: {
      type: { kind: 'number', unit: 'none', min: 1, max: 255, integer: true },
      optional: true,
      default: 1,
      doc: 'Variant count.',
    },
    tiling: {
      type: { kind: 'enum', values: ['world', 'local'] },
      optional: true,
      default: 'world',
      doc: 'Texture coordinate space.',
    },
    flags: {
      type: { kind: 'record', schema: surfaceFlags.id },
      optional: false,
      doc: 'Interaction flags.',
    },
    material: {
      type: { kind: 'enum', values: Object.keys(SURFACE_CLASSES) },
      optional: true,
      default: 'stone',
      doc: 'Optical class.',
    },
    variation: {
      type: { kind: 'enum', values: ['rot4', 'mirror', 'offset', 'none'] },
      optional: true,
      default: 'none',
      doc: 'Per-face variation.',
    },
    connect: {
      type: { kind: 'number', unit: 'none', min: 0, max: 5, integer: true },
      optional: true,
      default: 0,
      doc: 'Connected edge class.',
    },
    border: { type: tag, optional: true, doc: 'Adjacent edge material.' },
  },
} as const satisfies RegisteredSchema;
