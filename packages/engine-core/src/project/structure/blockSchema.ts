import type { RegisteredSchema } from '@ashfox/internal-contracts';

const tag = { kind: 'tag' } as const;
const layer = { kind: 'enum', values: ['opaque', 'cutout', 'emissive'] } as const;
const vector = { kind: 'vec3', unit: 'none' } as const;
const flag = (doc: string) =>
  ({ type: { kind: 'bool' }, optional: true, default: false, doc }) as const;
const tile = (doc: string) => ({ type: tag, optional: true, doc }) as const;
const list = (doc: string) =>
  ({ type: { kind: 'list', of: tag, maxItems: 64 }, optional: true, default: [], doc }) as const;
const base = { kinds: ['module'], since: 1 } as const;
const box = {
  ...base,
  id: 'block_box',
  doc: 'A prism in sixteenths of a block.',
  example:
    'ashfox 1 module example { export design foot : block_box { from = (0,0,0); to = (4,8,4); } }',
  fields: {
    from: { type: vector, optional: false, doc: 'Minimum corner.' },
    to: { type: vector, optional: false, doc: 'Maximum corner.' },
    surface: tile('Surface override.'),
    trim: flag('Use the surrounding trim surface.'),
    role: {
      type: { kind: 'enum', values: ['top', 'bottom', 'side', 'front'] },
      optional: true,
      doc: 'Face material override.',
    },
    layer: { type: layer, optional: true, doc: 'Render pass.' },
    skip_mask: {
      type: { kind: 'number', unit: 'none', integer: true, min: 0, max: 63 },
      optional: true,
      default: 0,
      doc: 'Hidden faces.',
    },
  },
} as const satisfies RegisteredSchema;
const boxes = {
  type: { kind: 'list', of: { kind: 'record', schema: box.id }, maxItems: 64 },
  optional: true,
  default: [],
  doc: 'Ordered local prisms.',
} as const;
const block = {
  ...base,
  id: 'block',
  doc: 'Structure block with a surface and optional Java Edition binding.',
  example:
    'ashfox 1 module example { export design oak_stairs : block { form = stair; surface = wood.oak_planks; tags = [wood, framing]; minecraft = "oak_stairs"; } }',
  fields: {
    palette_key: tile('Source palette identifier when different from the design name.'),
    form: {
      type: {
        kind: 'enum',
        values: [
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
        ],
      },
      optional: false,
      doc: 'Geometry mechanism.',
    },
    surface: { type: tag, optional: false, doc: 'Default surface.' },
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
    alternate: {
      type: { kind: 'enum', values: ['hanging', 'head'] },
      optional: true,
      doc: 'State selecting alternate prisms.',
    },
    layer: { type: layer, optional: true, default: 'opaque', doc: 'Render pass.' },
    emissive: {
      type: { kind: 'enum', values: ['soul', 'warm', 'fire', 'furnace', 'torch'] },
      optional: true,
      doc: 'Light profile.',
    },
    interact: {
      type: {
        kind: 'enum',
        values: ['door', 'chest', 'furnace', 'repair', 'sleep', 'workstation'],
      },
      optional: true,
      doc: 'Interaction.',
    },
    pillar: flag('Orient end faces along the state axis.'),
    walkable: { type: { kind: 'bool' }, optional: true, doc: 'Supports standing.' },
    passable: flag('Allows passage.'),
    climbable: flag('Allows vertical traversal.'),
    defaults: list('Placement roles supplied by this block.'),
    tags: list('Classification tags.'),
    keys: list('State properties inherited across substitutions.'),
    ['minecraft']: { type: { kind: 'string' }, optional: true, doc: 'Java Edition registry path.' },
  },
} as const satisfies RegisteredSchema;
export const blockSchemas = { [box.id]: box, [block.id]: block } as const;
