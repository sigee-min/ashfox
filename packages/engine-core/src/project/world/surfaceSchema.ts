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
    finish: {
      type: {
        kind: 'enum',
        values: [
          'anodized_metal',
          'architectural_concrete',
          'brushed_metal',
          'corrugated_steel',
          'emissive_glass',
          'glass',
          'metal',
          'plaster',
          'polished_stone',
          'stone',
          'wood',
        ],
      },
      optional: true,
      doc: 'Structure tile finish.',
    },
    relief_pattern: {
      type: { kind: 'enum', values: ['brick', 'none', 'plank', 'seam', 'tile'] },
      optional: true,
      doc: 'Structure tile relief_pattern.',
    },
    contact: {
      type: { kind: 'enum', values: ['foliage', 'glass', 'metal', 'stone', 'wood'] },
      optional: true,
      doc: 'Structure tile contact.',
    },
    bark: {
      type: { kind: 'bool' },
      optional: true,
      default: false,
      doc: 'Let canopy shade pass through this trunk surface.',
    },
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
      doc: 'Seeded texture choices per surface, selected by world block position.',
    },
    tiling: {
      type: { kind: 'enum', values: ['world', 'local'] },
      optional: true,
      default: 'world',
      doc: 'World repeats per metre. Local maps a single tile across the merged face.',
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
    strata: {
      type: { kind: 'list', of: tag, maxItems: 2 },
      optional: true,
      doc: 'Shallow and deep layers under this cap. A single tile fills both depths.',
    },
    side: { type: tag, optional: true, doc: 'Surface on vertical faces.' },
    opaque: { type: tag, optional: true, doc: 'Opaque replacement on full voxel faces.' },
    pane_lod: {
      type: tag,
      optional: true,
      doc: 'Treat as glazing and use this surface at coarse resolution.',
    },
    flip_v: {
      type: { kind: 'bool' },
      optional: true,
      default: false,
      doc: 'Reverse vertical texture coordinates.',
    },
    horizon: {
      type: { kind: 'bool' },
      optional: true,
      default: false,
      doc: 'Apply mountain tones at distance.',
    },
    emits_light: {
      type: { kind: 'bool' },
      optional: true,
      default: false,
      doc: 'Emit light from a civil block.',
    },
    verge: {
      type: { kind: 'enum', values: ['none', 'curb', 'drain'] },
      optional: true,
      default: 'none',
      doc: 'Road edge geometry.',
    },
    hosts: {
      type: {
        kind: 'list',
        of: tag,
        maxItems: 64,
      },
      optional: true,
      default: [],
      doc: 'Biomes that allow ground cover on this surface.',
    },
    leaf_blocks: {
      type: { kind: 'list', of: tag, maxItems: 64 },
      optional: true,
      default: [],
      doc: 'Block names bound to this cutout canopy in tree and natural stamps.',
    },
    border: { type: tag, optional: true, doc: 'Adjacent edge material.' },
  },
} as const satisfies RegisteredSchema;
