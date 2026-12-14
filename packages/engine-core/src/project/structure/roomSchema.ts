import { interiorKinds } from '../../../../library/sdk/language/interior';
import { WORLD_DISTRICTS, YARD_KITS } from '../../../../library/sdk/language/world';
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { assetQuery, tagQueryFields } from '../program/syntax/tagQuery';

import {
  BASEBOARD_STYLES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
  WAINSCOT_STYLES,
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
export const MAX_WALL_GAP = 2;
const distance = (doc: string, max = 96) =>
  ({ type: { kind: 'number', unit: 'none', min: 0, max }, optional: false, doc }) as const;
const enabled = (doc: string) => ({ ...flag(doc), default: false }) as const;
const color = (doc: string) => ({ type: { kind: 'color' }, optional: false, doc }) as const;
const tile = (doc: string) => ({ type: tag, optional: false, doc }) as const;
const mechanism = <T extends readonly string[]>(values: T, doc: string) =>
  ({ ...choice(values, doc), optional: false }) as const;
export const roomSchemas = {
  structure_style: {
    ...base,
    id: 'structure_style',
    doc: 'Architecture, materials and default interior treatment.',
    example: example(
      'structure_style',
      'architecture = example; trim_profile = example; floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = open_truss; primary_floor = birch_planks; alternate_floor = spruce_planks; edge_tile = timber_trim; wall_tile = birch_planks; plinth_tile = stone_bricks; ceiling_tile = birch_planks; timber = spruce_planks; truss = a_frame; mood = minimal_bright; organic = 0.25; furnishings = { wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; utility_tag = wall_shelf; display_tile = terracotta; };',
    ),
    fields: {
      architecture: tile('Architecture key.'),
      trim_profile: tile('Facade section key.'),
      block_palette: {
        type: tag,
        optional: true,
        doc: 'Vanilla block role prefix. Defaults to the architecture key.',
      },
      proportions: {
        type: { kind: 'vec3', unit: 'none' },
        optional: true,
        doc: 'Relative facade dimensions.',
      },
      roof_pitch: { ...distance('Roof rise per span.'), optional: true },
      opening_rhythm: { ...distance('Opening spacing.'), optional: true },
      weathering: { type: fraction, optional: true, doc: 'Surface wear.' },
      default_interior: enabled('Use when the room omits an architecture.'),
      mood: tile('Default mood record.'),
      organic: { type: fraction, optional: false, doc: 'Construction variation.' },
      furnishings: {
        type: { kind: 'record', schema: 'furniture_palette' },
        optional: false,
        doc: 'Surface roles.',
      },
      floor_pattern: mechanism(FLOOR_PATTERN_STYLES, 'Floor layout.'),
      baseboard: mechanism(BASEBOARD_STYLES, 'Wall base.'),
      wainscot: mechanism(WAINSCOT_STYLES, 'Lower wall panels.'),
      molding: mechanism(MOLDING_STYLES, 'Upper wall finish.'),
      ceiling: mechanism(CEILING_STYLES, 'Ceiling layout.'),
      truss: mechanism(interiorKinds.truss, 'Roof support.'),
      bellows_tile: { type: tag, optional: true, doc: 'Bellows cap material.' },
      timber: tile('Structural material.'),
      sliding_doors: enabled('Slide door panels along the opening.'),
      lit_coffers: enabled('Illuminate ceiling recesses.'),
      strip_light_color: { ...color('Default strip color.'), optional: true },
      primary_floor: tile('Primary floor.'),
      alternate_floor: tile('Alternate floor.'),
      edge_tile: tile('Edge tile.'),
      wall_tile: tile('Wall tile.'),
      plinth_tile: tile('Plinth tile.'),
      ceiling_tile: tile('Ceiling tile.'),
    },
  },
  vignette_audio: {
    ...base,
    id: 'vignette_audio',
    doc: 'Sound at a station.',
    example: example('vignette_audio', 'cue = clock_tick; radius = 6; gain_db = -15;'),
    fields: {
      cue: mechanism(
        ['clock_tick', 'water_drip', 'chime', 'tech_hum', 'fire_loop', 'hearth_crackle'] as const,
        'Sound cue.',
      ),
      radius: distance('Range in blocks.'),
      gain_db: {
        type: { kind: 'number', unit: 'none', min: -96, max: 0 },
        optional: false,
        doc: 'Gain in decibels.',
      },
    },
  },
  interior_mood: {
    ...base,
    id: 'interior_mood',
    doc: 'Indoor light palette, sunlight and contact shadows.',
    example: example(
      'interior_mood',
      'fixture_tint = #ffaa77; strip = #ffffff; fire_tint = #ff8800; ember_core = #ffdd00; sun_dir = (0.3,-0.7,0.5); intensity = 0.4; shaft_length_b = 6; contact_ao = 0.4;',
    ),
    fields: {
      fixture_tint: color('Lamp tint.'),
      strip: color('Strip tint.'),
      fire_tint: color('Ember tint.'),
      ember_core: color('Hot fire_tint tint.'),
      sun_dir: {
        type: { kind: 'vec3', unit: 'none' },
        optional: false,
        doc: 'Default sunlight direction.',
      },
      intensity: { type: fraction, optional: false, doc: 'Shaft brightness.' },
      shaft_length_b: distance('Shaft length in blocks.'),
      contact_ao: { type: fraction, optional: false, doc: 'Contact shadow strength.' },
    },
  },
  furniture_palette: {
    ...base,
    id: 'furniture_palette',
    doc: 'Furniture and wall surfaces.',
    example: example(
      'furniture_palette',
      'wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; utility_tag = wall_shelf; display_tile = terracotta;',
    ),
    fields: {
      wood: tile('Primary wood.'),
      dark_wood: tile('Dark wood.'),
      trim: tile('Trim.'),
      metal: tile('Hardware.'),
      stone: tile('Stone.'),
      fabric: tile('Fabric.'),
      highlight_tile: tile('Highlights.'),
      art: tile('Wall art.'),
      utility_tag: tile('Semantic tag for wall storage.'),
      display_tile: tile('Shelf ornament.'),
    },
  },
  building_site: {
    ...base,
    id: 'building_site',
    doc: 'Placement and lot preferences.',
    example: example(
      'building_site',
      'districts = []; side_yard_m = 1; back_yard_m = 1; setback_m = 1; yard = none;',
    ),
    fields: {
      districts: {
        type: {
          kind: 'list',
          of: { kind: 'enum', values: WORLD_DISTRICTS.map((d) => d.role) },
          maxItems: 32,
        },
        optional: false,
        doc: 'Districts in preference order.',
      },
      infill: enabled('Repeat on vacant lots.'),
      party_wall: enabled('Allow shared side walls.'),
      side_yard_m: distance('Side clearance in metres.', MAX_WALL_GAP),
      back_yard_m: distance('Rear clearance in metres.'),
      setback_m: distance('Front clearance in metres.'),
      plaza_rank: {
        type: { kind: 'number', unit: 'none', min: 0, integer: true },
        optional: true,
        doc: 'Lower ranks get plaza frontage first.',
      },
      yard: {
        type: {
          kind: 'enum',
          values: YARD_KITS,
        },
        optional: false,
        doc: 'Yard dressing kit.',
      },
    },
  },
  structure_audit: {
    ...base,
    id: 'structure_audit',
    doc: 'Select audit and village behavior by building traits.',
    example: example(
      'structure_audit',
      'query = { all = [spire]; }; site = { districts = []; side_yard_m = 1; back_yard_m = 1; setback_m = 1; yard = none; };',
    ),
    fields: {
      query: {
        type: { kind: 'record', schema: 'asset_query' },
        optional: false,
        doc: 'Matching structure tags.',
      },
      site: {
        type: { kind: 'record', schema: 'building_site' },
        optional: false,
        doc: 'Base lot.',
      },
      urban: {
        type: { kind: 'record', schema: 'building_site' },
        optional: true,
        doc: 'Urban lot override.',
      },
      stamp: choice(['tree', 'prop'] as const, 'Stamp and audit mechanism.'),
      guard_post: enabled('Guard station.'),
      gather: enabled('Social destination.'),
      nonresident: enabled('Exclude from resident homes.'),
      residential: enabled('Household without a trade.'),
    },
  },

  asset_query: assetQuery,
  vignette_part: {
    ...base,
    id: 'vignette_part',
    doc: 'A local detail in sixteenths of a block. Choose one surface or palette role.',
    example: example('vignette_part', 'name = page; from = (1,0,2); to = (4,1,6); role = fabric;'),
    fields: {
      name: { type: tag, optional: false, doc: 'Detail name.' },
      from: { type: { kind: 'vec3', unit: 'none' }, optional: false, doc: 'Lower corner.' },
      to: { type: { kind: 'vec3', unit: 'none' }, optional: false, doc: 'Upper corner.' },
      surface: { type: tag, optional: true, doc: 'Fixed surface.' },
      role: choice(
        ['wood', 'dark_wood', 'trim', 'metal', 'stone', 'fabric', 'highlight_tile'] as const,
        'Furniture palette role.',
      ),
      layer: choice(['opaque', 'emissive', 'translucent', 'cutout'] as const, 'Render pass.'),
      tint: { type: { kind: 'color' }, optional: true, doc: 'Fixed tint.' },
      glow: choice(['fixture_tint', 'ember_core', 'fire_tint'] as const, 'Mood tint.'),
    },
  },
  vignette: {
    ...base,
    id: 'vignette',
    doc: 'Surface arrangement with a station anchor at its center.',
    example: example(
      'vignette',
      'parts = [{name = board; from = (2,0,3); to = (12,1,10); role = wood;}];',
    ),
    fields: {
      audio: {
        type: { kind: 'record', schema: 'vignette_audio' },
        optional: true,
        doc: 'Sound at the station.',
      },
      contact_shade: enabled('Shade every part at its support.'),
      parts: {
        type: { kind: 'list', of: { kind: 'record', schema: 'vignette_part' }, maxItems: 64 },
        optional: false,
        doc: 'Local geometry in draw order.',
      },
    },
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
  opening_style: {
    ...base,
    id: 'opening_style',
    doc: 'Opening trim and window dressing.',
    example: example('opening_style', 'sill_detail = true;'),
    fields: {
      plinth_trim: flag('Use the plinth surface for opening trim.'),
      sill_detail: flag('Dress the window ledge.'),
    },
  },
  wall_decor: {
    ...base,
    id: 'wall_decor',
    doc: 'Wall fixtures and focal ornaments.',
    example: example('wall_decor', 'wall_hooks = true;'),
    fields: {
      bellows: flag('Fit bellows and a fuel bunker in the hearth recess.'),
      loft_access: flag('Provide a ladder on the north wall.'),
      wall_hooks: flag('Fit utility hooks on free walls.'),
      hanging_rail: flag('Mount a rail on free walls.'),
      focal_art: flag('Allow framed wall art.'),
      wall_lighting: flag('Prioritize wall lights over ornaments.'),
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
      opening_style: { type: tag, optional: true, doc: 'Local opening_style record.' },
      wall_decor: { type: tag, optional: true, doc: 'Local wall_decor record.' },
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
