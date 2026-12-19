import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { surfaceFlags } from '../../../../library/sdk/language/surface';
import { SURFACE_CLASSES } from '../../../../library/sdk/spec/surface';
import {
  T_RATIO,
  T_TAG,
  T_VEC3,
  def,
  enm,
  flag,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

export { surfaceFlags };

export const surface = modSchema(
  'surface',
  'World material',
  'tags = [rock, dark]; texture = textures.basalt; roughness = 0.9; metallic = 0; emissive = 0; height = 0.4; variants = 4; tiling = world; flags = { wet = true; snow = true; triplanar = true; };',
  {
    finish: opt(
      enm([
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
      ]),
      'Structure tile finish.',
    ),
    relief_pattern: opt(
      enm(['brick', 'none', 'plank', 'seam', 'tile']),
      'Structure tile relief_pattern.',
    ),
    contact: opt(enm(['foliage', 'glass', 'metal', 'stone', 'wood']), 'Structure tile contact.'),
    bark: flag('Let canopy shade pass through this trunk surface.'),
    tiles: def(lst(T_TAG, 64), [] as const, 'Block face identifiers bound to this surface.'),
    tags: def(lst(T_TAG, 32), [] as const, 'Classification tags.'),
    texture: req(T_TAG, 'Source texture.'),
    roughness: opt(T_RATIO, 'Roughness.'),
    metallic: opt(T_RATIO, 'Metal fraction.'),
    emissive: def(num(0), 0, 'Emission intensity.'),
    emission_color: opt(T_VEC3, 'Linear RGB emission tint.'),
    relief_depth: opt(num(0.0001, 0.05, 'metre'), 'Physical relief depth in metres.'),
    porosity: opt(T_RATIO, 'Surface porosity in [0, 1] controlling wet darkening and absorption.'),
    puddle_affinity: opt(T_RATIO, 'Static puddle accumulation affinity in [0, 1].'),
    height: opt(
      T_RATIO,
      'Legacy dimensionless relief scale in [0, 1]; distinct from relief_depth in metres.',
    ),
    variants: def(
      { ...num(1, 255), integer: true },
      1,
      'Seeded texture choices per surface, selected by world block position.',
    ),
    tiling: def(
      enm(['world', 'local']),
      'world',
      'World repeats per metre. Local maps a single tile across the merged face.',
    ),
    flags: req(rec(surfaceFlags.id), 'Interaction flags.'),
    material: def(enm(Object.keys(SURFACE_CLASSES)), 'stone', 'Optical class.'),
    variation: def(enm(['rot4', 'mirror', 'offset', 'none']), 'none', 'Per-face variation.'),
    connect: def({ ...num(0, 5), integer: true }, 0, 'Connected edge class.'),
    strata: opt(
      lst(T_TAG, 2),
      'Shallow and deep layers under this cap. A single tile fills both depths.',
    ),
    side: opt(T_TAG, 'Surface on vertical faces.'),
    opaque: opt(T_TAG, 'Opaque replacement on full voxel faces.'),
    pane_lod: opt(T_TAG, 'Treat as glazing and use this surface at coarse resolution.'),
    flip_v: flag('Reverse vertical texture coordinates.'),
    horizon: flag('Apply mountain tones at distance.'),
    emits_light: flag('Emit light from a civil block.'),
    verge: def(enm(['none', 'curb', 'drain']), 'none', 'Road edge geometry.'),
    hosts: def(lst(T_TAG, 64), [] as const, 'Biomes that allow ground cover on this surface.'),
    leaf_blocks: def(
      lst(T_TAG, 64),
      [] as const,
      'Block names bound to this cutout canopy in tree and natural stamps.',
    ),
    border: opt(T_TAG, 'Adjacent edge material.'),
  },
  { kinds: ['module', 'world'] as const, name: 'Basalt' },
) satisfies RegisteredSchema;
