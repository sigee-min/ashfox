import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_BOOL,
  T_STR,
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

const layer = enm(['opaque', 'cutout', 'emissive']);
const tile = (doc: string) => opt(T_TAG, doc);
const list = (doc: string) => def(lst(T_TAG, 64), [] as const, doc);
const boxes = def(lst(rec('block_box'), 64), [] as const, 'Ordered local prisms.');

export const blockSchemas = {
  block_box: modSchema(
    'block_box',
    'Box in 1/16 blocks',
    'from = (0,0,0); to = (4,8,4);',
    {
      from: req(T_VEC3, 'Minimum corner.'),
      to: req(T_VEC3, 'Maximum corner.'),
      surface: tile('Surface override.'),
      trim: flag('Use the surrounding trim surface.'),
      role: opt(enm(['top', 'bottom', 'side', 'front']), 'Face material override.'),
      layer: opt(layer, 'Render pass.'),
      skip_mask: def(num(0, 63, 'none', true), 0, 'Hidden faces.'),
    },
    { name: 'foot' },
  ),
  block: modSchema(
    'block',
    'Surface and Java ID',
    'form = stair; surface = wood.oak_planks; tags = [wood, framing]; minecraft = "oak_stairs";',
    {
      palette_key: tile('Source palette identifier when different from the design name.'),
      form: req(
        enm([
          'full',
          'stair',
          'slab',
          'fence',
          'wall',
          'pane',
          'door',
          'trapdoor',
          'post',
          'panel',
          'sheet',
          'foliage',
          'boxes',
        ]),
        'Geometry mechanism.',
      ),
      surface: req(T_TAG, 'Default surface.'),
      top: tile('Upper surface.'),
      bottom: tile('Lower surface.'),
      front: tile('Facing surface.'),
      lit_front: tile('Lit front surface.'),
      panel: tile('Door panel.'),
      window: tile('Door inset.'),
      handle: tile('Door handle.'),
      trim: tile('Door frame.'),
      corbel: tile('Stair used for corbels and arches.'),
      backing: tile('Full block supporting a stair.'),
      boxes,
      alternate_boxes: boxes,
      alternate: opt(enm(['hanging', 'head']), 'State selecting alternate prisms.'),
      layer: def(layer, 'opaque', 'Render pass.'),
      emissive: opt(enm(['soul', 'warm', 'fire', 'furnace', 'torch']), 'Light profile.'),
      interact: opt(
        enm(['door', 'chest', 'furnace', 'repair', 'sleep', 'workstation']),
        'Interaction.',
      ),
      pillar: flag('Orient end faces along the state axis.'),
      walkable: opt(T_BOOL, 'Supports standing.'),
      passable: flag('Allows passage.'),
      climbable: flag('Allows vertical traversal.'),
      defaults: list('Placement roles supplied by this block.'),
      tags: list('Classification tags.'),
      keys: list('State properties inherited across substitutions.'),
      minecraft: opt(T_STR, 'Java Edition registry path.'),
    },
    { name: 'oak_stairs' },
  ),
} as const satisfies Record<string, RegisteredSchema>;
