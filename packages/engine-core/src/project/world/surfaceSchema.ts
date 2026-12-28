import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { surfaceFlags } from './surfaceFlags';
import { SURFACE_RESPONSE } from '../../../../library/sdk/spec/surface';
import {
  T_ASSET,
  T_RATIO,
  T_TAG,
  T_VEC3,
  def,
  enm,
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
  'texture = textures.basalt; roughness = 0.9; metallic = 0; emissive = 0; relief_depth = 0.008m; variants = 4; tiling = world; flags = { wet = true; snow = true; triplanar = true; };',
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
    tiles: def(lst(T_TAG, 64), [] as const, 'Block face identifiers bound to this surface.'),
    texture: req(T_TAG, 'Source texture.'),
    roughness: opt(T_RATIO, 'Roughness.'),
    metallic: opt(T_RATIO, 'Metal fraction.'),
    emissive: def(num(0), 0, 'Emission intensity.'),
    emission_color: opt(T_VEC3, 'Linear RGB emission tint.'),
    relief_depth: opt(num(0, 0.05, 'metre'), 'Physical relief depth in metres.'),
    relief_steps: def(
      { ...num(0, 32), integer: true },
      SURFACE_RESPONSE.reliefSteps,
      'Maximum parallax steps before the quality cap.',
    ),
    relief_fade_start: def(
      num(0, 1024, 'metre'),
      SURFACE_RESPONSE.reliefFadeStartM,
      'Start of the parallax fade in metres.',
    ),
    relief_fade_end: def(
      num(0, 1024, 'metre'),
      SURFACE_RESPONSE.reliefFadeEndM,
      'End of the parallax fade in metres.',
    ),
    patch_scale: def(
      num(0, 1024, 'metre'),
      SURFACE_RESPONSE.patchScaleM,
      'Rain patch wavelength in metres. Zero makes coverage uniform.',
    ),
    fill_threshold: def(T_RATIO, SURFACE_RESPONSE.fillThreshold, 'Patch coverage threshold.'),
    wet_darkening: def(T_RATIO, SURFACE_RESPONSE.wetDarkening, 'Strength of porous wet darkening.'),
    wet_roughness_floor: def(
      T_RATIO,
      SURFACE_RESPONSE.wetRoughnessFloor,
      'Perceptual roughness at full submersion.',
    ),
    wall_coating: def(
      T_RATIO,
      SURFACE_RESPONSE.wallCoating,
      'Fraction of rain coating on vertical walls.',
    ),
    porosity: opt(T_RATIO, 'Surface porosity in [0, 1] controlling wet darkening and absorption.'),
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
    pane: opt(enm(['clear', 'tinted']), 'Transparent pane with neutral or sampled tint.'),
    material: opt(T_TAG, 'Material family design.'),
    substrate: opt(T_ASSET, 'Procedural surface under an overhang.'),
    pigment: opt(T_TAG, 'Palette material overriding the family pigment.'),
    variation: def(enm(['rot4', 'mirror', 'offset', 'none']), 'none', 'Per-face variation.'),
    connect: def({ ...num(0, 5), integer: true }, 0, 'Connected edge class.'),
    side: opt(T_TAG, 'Surface on vertical faces.'),
    border: opt(T_TAG, 'Adjacent edge material.'),
  },
  { name: 'Basalt' },
) satisfies RegisteredSchema;
