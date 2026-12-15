import { WORLD_BRIDGE_STYLES, dressingZones } from '../../../../library/sdk/language/world';
import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';

const anchors = {
  kind: 'enum',
  values: [
    'door',
    'front',
    'side',
    'back',
    'yard',
    'wall',
    'corner',
    'sign',
    'post',
    'eave',
    'seam',
    'boundary',
    'gate',
    'edge',
    'crossing',
    'cable',
    'row',
    'center',
    'junction',
    'verge',
    'ring',
    'pole',
    'stock',
    'grove',
    'hedgerow',
    'shrub',
    'midpoint',
    'parking',
  ],
} as const;
const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: false }) as const;
const optional = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: true }) as const;
const base = { since: 1, kinds: ['module'] } as const;
const pair = { kind: 'vec2', unit: 'none' } as const;
const query = optional({ kind: 'record', schema: 'asset_query' }, 'Match candidate tags.');
const sample = (id: string, body: string) =>
  'ashfox 1 module example { export design Example : ' + id + ' { ' + body + ' } }';
const item = 'asset = bench; at = wall;';
const piece = 'name = deck; asset = crossing; design = span; repeat = cell;';
export const dressingSchemas = {
  stamp_slot: {
    ...base,
    id: 'stamp_slot',
    doc: 'Structure piece and repetition within a measured span or fort.',
    example: sample('stamp_slot', piece),
    fields: {
      name: field(
        {
          kind: 'enum',
          values: ['deck', 'end', 'pier', 'cap', 'haunch', 'rail', 'light', 'gate', 'tower'],
        },
        'Placement slot.',
      ),
      asset: field({ kind: 'asset' }, 'Imported structure alias.'),
      design: optional({ kind: 'tag' }, 'Design within the structure.'),
      repeat: field(
        {
          kind: 'enum',
          values: [
            'cell',
            'column',
            'edge_column',
            'support',
            'arc',
            'edge',
            'edge_support',
            'once',
          ],
        },
        'Where to repeat the piece.',
      ),
    },
  },
  stamp_kit: {
    ...base,
    id: 'stamp_kit',
    doc: 'Named pieces for a bridge style or fortification.',
    example: sample('stamp_kit', 'style = arch; slots = [{ ' + piece + ' }];'),
    fields: {
      style: field({ kind: 'enum', values: [...WORLD_BRIDGE_STYLES, 'fort'] }, 'Civil layout.'),
      slots: field(
        { kind: 'list', of: { kind: 'record', schema: 'stamp_slot' }, maxItems: 9 },
        'Structure pieces.',
      ),
    },
  },
  dressing_when: {
    ...base,
    id: 'dressing_when',
    doc: 'Filter sites by their tags and settlement tier.',
    example: sample('dressing_when', 'tier = (1, 3);'),
    fields: { tags: query, tier: optional(pair, 'Inclusive tier range, starting at one.') },
  },
  dressing_budget: {
    ...base,
    id: 'dressing_budget',
    doc: 'Placement limit per site.',
    example: sample('dressing_budget', 'per_site = 8;'),
    fields: {
      per_site: field(
        { kind: 'number', integer: true, unit: 'none', min: 1, max: 1024 },
        'Maximum number of props.',
      ),
    },
  },
  dressing_item: {
    ...base,
    id: 'dressing_item',
    doc: 'One fixture request within a measured zone.',
    example: sample('dressing_item', item),
    fields: {
      role: optional({ kind: 'tag' }, 'Role of a planted natural asset.'),
      asset: optional({ kind: 'asset' }, 'Fixture reference.'),
      query,
      at: field(anchors, 'Placement anchor.'),
      alternatives: {
        ...optional({ kind: 'list', of: anchors, maxItems: 8 }, 'Fallback anchors in order.'),
        default: [],
      },
      mount: optional({ kind: 'enum', values: ['ground', 'wall', 'span'] }, 'Support mechanism.'),
      spacing: optional({ kind: 'number', unit: 'metre', min: 0.01 }, 'Repeat distance.'),
      chance: optional(
        { kind: 'number', unit: 'none', min: 0, max: 1 },
        'Probability of a request.',
      ),
      count: optional(pair, 'Minimum and maximum repeats.'),
      blind: optional({ kind: 'bool' }, 'Requires uninterrupted wall.'),
      unlit: optional({ kind: 'bool' }, 'Only place if no light hangs here.'),
      reach: optional({ kind: 'number', unit: 'metre', min: 0.01 }, 'Maximum span.'),
    },
  },
  dressing_kit: {
    ...base,
    id: 'dressing_kit',
    doc: 'Items and budget for one dressing zone.',
    example: sample('dressing_kit', 'zone = yard; items = [{ ' + item + ' }];'),
    fields: {
      zone: field(
        {
          kind: 'enum',
          values: dressingZones,
        },
        'Measured zone.',
      ),
      crop: optional({ kind: 'tag' }, 'Field rotation role.'),
      when: optional({ kind: 'record', schema: 'dressing_when' }, 'Site filter.'),
      items: field(
        { kind: 'list', of: { kind: 'record', schema: 'dressing_item' }, maxItems: 128 },
        'Requests in priority order.',
      ),
      budget: optional({ kind: 'record', schema: 'dressing_budget' }, 'Placement budget.'),
    },
  },
  dressing_theme: {
    ...base,
    id: 'dressing_theme',
    doc: 'Ordered kit references for settlement dressing.',
    example: sample('dressing_theme', 'kits = [ExampleKit];'),
    fields: {
      kits: field(
        { kind: 'list', of: { kind: 'asset' }, maxItems: 256 },
        'Kits active in this theme.',
      ),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
