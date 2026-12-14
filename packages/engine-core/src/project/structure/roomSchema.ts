import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { tagQueryFields } from '../program/syntax/tagQuery';

import {
  BASEBOARD_STYLES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
} from './interiorDef';

const flag = (doc: string) => ({ type: { kind: 'bool' }, optional: true, doc }) as const;
const choice = <T extends readonly string[]>(values: T, doc: string) =>
  ({ type: { kind: 'enum', values }, optional: true, doc }) as const;
const base = { kinds: ['module'], since: 1 } as const;
const tag = { kind: 'tag' } as const;
const fraction = { kind: 'number', unit: 'none', min: 0, max: 1 } as const;
const example = (schema: string, fields: string) =>
  'ashfox 1 module example { export design Example : ' + schema + ' { ' + fields + ' } }';
const selection = {
  query: {
    type: { kind: 'record', schema: 'asset_query' },
    optional: false,
    doc: 'Furniture selector.',
  },
  count: {
    type: { kind: 'vec2', unit: 'none' },
    optional: true,
    doc: 'Inclusive count range.',
  },
  density: { type: fraction, optional: true, doc: 'Placements per interior square block.' },
} as const;
export const roomSchemas = {
  asset_query: {
    ...base,
    id: 'asset_query',
    doc: 'Match imported assets.',
    example: example('asset_query', 'all = [seat];'),
    fields: tagQueryFields,
  },
  arrangement_anchor: {
    ...base,
    id: 'arrangement_anchor',
    doc: 'Select the central furniture instance.',
    example: example('arrangement_anchor', 'query = { all = [table]; };'),
    fields: { query: selection.query },
  },
  arrangement_item: {
    ...base,
    id: 'arrangement_item',
    doc: 'Place furniture relative to the anchor.',
    example: example('arrangement_item', 'query = { all = [cup]; }; at = on_top;'),
    fields: {
      ...selection,
      at: {
        type: {
          kind: 'enum',
          values: ['around', 'on_top', 'beside', 'under', 'along_wall', 'above', 'in_opening'],
        },
        optional: false,
        doc: 'Relative placement.',
      },
      facing: choice(
        ['anchor', 'outward', 'parallel'] as const,
        'Orientation relative to the anchor.',
      ),
    },
  },
  arrangement: {
    ...base,
    id: 'arrangement',
    doc: 'A group of assets placed together.',
    example: example('arrangement', 'anchor = { query = { all = [table]; }; }; items = [];'),
    fields: {
      anchor: {
        type: { kind: 'record', schema: 'arrangement_anchor' },
        optional: false,
        doc: 'Central asset.',
      },
      items: {
        type: { kind: 'list', of: { kind: 'record', schema: 'arrangement_item' }, maxItems: 64 },
        optional: false,
        doc: 'Relative placements.',
      },
    },
  },
  room_slot: {
    ...base,
    id: 'room_slot',
    doc: 'Activity provided by matching furniture.',
    example: example('room_slot', 'activity = sit; query = { all = [seat]; };'),
    fields: {
      activity: { type: tag, optional: false, doc: 'Activity tag.' },
      ...selection,
      group: { type: tag, optional: true, doc: 'Arrangement reference.' },
      required: {
        type: { kind: 'bool' },
        optional: true,
        default: false,
        doc: 'Require coverage.',
      },
    },
  },
  room_finish: {
    ...base,
    id: 'room_finish',
    doc: 'Surface selectors.',
    example: example('room_finish', 'floor = plank;'),
    fields: {
      floor: { type: tag, optional: true, doc: 'Floor surface tag.' },
      wall: { type: tag, optional: true, doc: 'Wall surface tag.' },
      wainscot: flag('Enable wall panels.'),
      floor_pattern: choice(FLOOR_PATTERN_STYLES, 'Floor layout.'),
      ceiling: choice(CEILING_STYLES, 'Ceiling construction.'),
      baseboard: choice(BASEBOARD_STYLES, 'Base molding.'),
      molding: choice(MOLDING_STYLES, 'Crown molding.'),
      plinth_trim: flag('Use the plinth surface for opening trim.'),
      sill_detail: flag('Dress the window ledge.'),
      bellows: flag('Fit bellows and a fuel bunker in the hearth recess.'),
      loft_access: flag('Provide a ladder on the north wall.'),
      wall_hooks: flag('Fit utility hooks on free walls.'),
      hanging_rail: flag('Mount a rail on free walls.'),
      focal_art: flag('Allow framed wall art.'),
      wall_lighting: flag('Prioritize wall lights over ornaments.'),
    },
  },
  room_light: {
    ...base,
    id: 'room_light',
    doc: 'Room lighting targets.',
    example: example('room_light', 'level = 120; warmth = 0.7;'),
    fields: {
      level: {
        type: { kind: 'number', unit: 'none', min: 0 },
        optional: false,
        doc: 'Target light level.',
      },
      warmth: { type: fraction, optional: false, doc: 'Warm light fraction.' },
    },
  },
  room_program: {
    ...base,
    id: 'room_program',
    doc: 'Room activities and finishes.',
    example: example('room_program', 'tags = [public]; slots = [];'),
    fields: {
      tags: { ...tagQueryFields.all, doc: 'Room tags.' },
      slots: {
        type: { kind: 'list', of: { kind: 'record', schema: 'room_slot' }, maxItems: 64 },
        optional: true,
        default: [],
        doc: 'Activity slots.',
      },
      finish: {
        type: { kind: 'record', schema: 'room_finish' },
        optional: true,
        doc: 'Surface finish.',
      },
      light: {
        type: { kind: 'record', schema: 'room_light' },
        optional: true,
        doc: 'Lighting targets.',
      },
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
