import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { tagQueryFields } from '../program/syntax/tagQuery';

const base = { kinds: ['module'], since: 1 } as const;
const tag = { kind: 'tag' } as const;
const fraction = { kind: 'number', unit: 'none', min: 0, max: 1 } as const;
const example = (schema: string, fields: string) =>
  'ashfox 1 module example { export design Example : ' + schema + ' { ' + fields + ' } }';
export const roomSchemas = {
  asset_query: {
    ...base,
    id: 'asset_query',
    doc: 'Match imported assets.',
    example: example('asset_query', 'all = [seat];'),
    fields: tagQueryFields,
  },
  room_slot: {
    ...base,
    id: 'room_slot',
    doc: 'Activity provided by matching furniture.',
    example: example('room_slot', 'activity = sit; query = { all = [seat]; };'),
    fields: {
      activity: { type: tag, optional: false, doc: 'Activity tag.' },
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
      wainscot: { type: { kind: 'bool' }, optional: true, doc: 'Enable wall panels.' },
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
