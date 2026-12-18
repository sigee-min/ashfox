import { interiorKinds } from '../../../../library/sdk/language/interior';
import { WORLD_DISTRICTS, YARD_KITS } from '../../../../library/sdk/language/world';
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { assetQuery, tagQueryFields } from '../program/syntax/tagQuery';
import {
  T_BOOL,
  T_COLOR,
  T_RATIO,
  T_TAG,
  T_VEC2,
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
import {
  BASEBOARD_STYLES,
  CEILING_STYLES,
  FLOOR_PATTERN_STYLES,
  MOLDING_STYLES,
  WAINSCOT_STYLES,
} from './interiorDef';

export const MAX_WALL_GAP = 2;

const optFlag = (doc: string) => opt(T_BOOL, doc);
const choice = <const T extends readonly string[]>(values: T, doc: string) => opt(enm(values), doc);
const mechanism = <const T extends readonly string[]>(values: T, doc: string) =>
  req(enm(values), doc);
const distance = (doc: string, max = 96) => req(num(0, max), doc);
const tile = (doc: string) => req(T_TAG, doc);
const selection = {
  query: req(rec('asset_query'), 'Furniture selector.'),
  count: opt(T_VEC2, 'Inclusive count range.'),
  density: opt(T_RATIO, 'Placements per interior square block.'),
} as const;

export const roomSchemas = {
  structure_style: modSchema(
    'structure_style',
    'Design defaults',
    'architecture = example; trim_profile = example; floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = open_truss; primary_floor = birch_planks; alternate_floor = spruce_planks; edge_tile = timber_trim; wall_tile = birch_planks; plinth_tile = stone_bricks; ceiling_tile = birch_planks; timber = spruce_planks; truss = a_frame; mood = minimal_bright; organic = 0.25; furnishings = { wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; utility_tag = wall_shelf; display_tile = terracotta; };',
    {
      architecture: tile('Architecture key.'),
      trim_profile: tile('Facade section key.'),
      block_palette: opt(T_TAG, 'Vanilla block role prefix. Defaults to the architecture key.'),
      default_interior: flag('Use when the room omits an architecture.'),
      mood: tile('Default mood record.'),
      organic: req(T_RATIO, 'Construction variation.'),
      furnishings: req(rec('furniture_palette'), 'Surface roles.'),
      floor_pattern: mechanism(FLOOR_PATTERN_STYLES, 'Floor layout.'),
      baseboard: mechanism(BASEBOARD_STYLES, 'Wall base.'),
      wainscot: mechanism(WAINSCOT_STYLES, 'Lower wall panels.'),
      molding: mechanism(MOLDING_STYLES, 'Upper wall finish.'),
      ceiling: mechanism(CEILING_STYLES, 'Ceiling layout.'),
      truss: mechanism(interiorKinds.truss, 'Roof support.'),
      bellows_tile: opt(T_TAG, 'Bellows cap material.'),
      timber: tile('Structural material.'),
      sliding_doors: flag('Slide door panels along the opening.'),
      lit_coffers: flag('Illuminate ceiling recesses.'),
      strip_light_color: opt(T_COLOR, 'Default strip color.'),
      primary_floor: tile('Primary floor.'),
      alternate_floor: tile('Alternate floor.'),
      edge_tile: tile('Edge tile.'),
      wall_tile: tile('Wall tile.'),
      plinth_tile: tile('Plinth tile.'),
      ceiling_tile: tile('Ceiling tile.'),
    },
  ),
  vignette_audio: modSchema(
    'vignette_audio',
    'Station sound',
    'cue = clock_tick; radius = 6; gain_db = -15;',
    {
      cue: mechanism(
        ['clock_tick', 'water_drip', 'chime', 'tech_hum', 'fire_loop', 'hearth_crackle'],
        'Sound cue.',
      ),
      radius: distance('Range in blocks.'),
      gain_db: req(num(-96, 0), 'Gain in decibels.'),
    },
  ),
  interior_mood: modSchema(
    'interior_mood',
    'Indoor lighting',
    'fixture_tint = #ffaa77; strip = #ffffff; fire_tint = #ff8800; ember_core = #ffdd00; sun_dir = (0.3,-0.7,0.5); intensity = 0.4; shaft_length_b = 6; contact_ao = 0.4;',
    {
      fixture_tint: req(T_COLOR, 'Lamp tint.'),
      strip: req(T_COLOR, 'Strip tint.'),
      fire_tint: req(T_COLOR, 'Ember tint.'),
      ember_core: req(T_COLOR, 'Hot fire_tint tint.'),
      sun_dir: req(T_VEC3, 'Default sunlight direction.'),
      intensity: req(T_RATIO, 'Shaft brightness.'),
      shaft_length_b: distance('Shaft length in blocks.'),
      contact_ao: req(T_RATIO, 'Contact shadow strength.'),
    },
  ),
  furniture_palette: modSchema(
    'furniture_palette',
    'Interior surfaces',
    'wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; utility_tag = wall_shelf; display_tile = terracotta;',
    {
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
  ),
  building_site: modSchema(
    'building_site',
    'Lot preferences',
    'districts = []; side_yard_m = 1; back_yard_m = 1; setback_m = 1; yard = none;',
    {
      districts: req(
        lst(enm(WORLD_DISTRICTS.map((d) => d.role)), 32),
        'Districts in preference order.',
      ),
      infill: flag('Repeat on vacant lots.'),
      party_wall: flag('Allow shared side walls.'),
      side_yard_m: distance('Side clearance in metres.', MAX_WALL_GAP),
      back_yard_m: distance('Rear clearance in metres.'),
      setback_m: distance('Front clearance in metres.'),
      plaza_rank: opt({ ...num(0), integer: true }, 'Lower ranks get plaza frontage first.'),
      yard: req(enm(YARD_KITS), 'Yard dressing kit.'),
    },
  ),
  structure_audit: modSchema(
    'structure_audit',
    'Building checks',
    'query = { all = [spire]; }; site = { districts = []; side_yard_m = 1; back_yard_m = 1; setback_m = 1; yard = none; };',
    {
      query: req(rec('asset_query'), 'Matching structure tags.'),
      site: req(rec('building_site'), 'Base lot.'),
      urban: opt(rec('building_site'), 'Urban lot override.'),
      stamp: choice(['tree', 'prop'], 'Stamp and audit mechanism.'),
      guard_post: flag('Guard station.'),
      gather: flag('Social destination.'),
      nonresident: flag('Exclude from resident homes.'),
      residential: flag('Household without a trade.'),
    },
  ),
  asset_query: assetQuery,
  vignette_part: modSchema(
    'vignette_part',
    'Local detail',
    'name = page; from = (1,0,2); to = (4,1,6); role = fabric;',
    {
      name: tile('Detail name.'),
      from: req(T_VEC3, 'Lower corner.'),
      to: req(T_VEC3, 'Upper corner.'),
      surface: opt(T_TAG, 'Fixed surface.'),
      role: choice(
        ['wood', 'dark_wood', 'trim', 'metal', 'stone', 'fabric', 'highlight_tile'],
        'Furniture palette role.',
      ),
      layer: choice(['opaque', 'emissive', 'translucent', 'cutout'], 'Render pass.'),
      tint: opt(T_COLOR, 'Fixed tint.'),
      glow: choice(['fixture_tint', 'ember_core', 'fire_tint'], 'Mood tint.'),
    },
  ),
  vignette: modSchema(
    'vignette',
    'Station setting',
    'parts = [{name = board; from = (2,0,3); to = (12,1,10); role = wood;}];',
    {
      audio: opt(rec('vignette_audio'), 'Sound at the station.'),
      contact_shade: flag('Shade every part at its support.'),
      parts: req(lst(rec('vignette_part'), 64), 'Local geometry in draw order.'),
    },
  ),
  arrangement_anchor: modSchema(
    'arrangement_anchor',
    'Center furniture',
    'query = { all = [table]; };',
    { query: selection.query },
  ),
  arrangement_item: modSchema(
    'arrangement_item',
    'Relative placement',
    'query = { all = [cup]; }; at = on_top;',
    {
      ...selection,
      at: mechanism(
        ['around', 'on_top', 'beside', 'under', 'along_wall', 'above', 'in_opening'],
        'Relative placement.',
      ),
      facing: choice(['anchor', 'outward', 'parallel'], 'Orientation relative to the anchor.'),
    },
  ),
  arrangement: modSchema(
    'arrangement',
    'Grouped assets',
    'anchor = { query = { all = [table]; }; }; items = [];',
    {
      anchor: req(rec('arrangement_anchor'), 'Central asset.'),
      items: req(lst(rec('arrangement_item'), 64), 'Relative placements.'),
    },
  ),
  room_slot: modSchema('room_slot', 'Furniture use', 'activity = sit; query = { all = [seat]; };', {
    activity: tile('Activity tag.'),
    ...selection,
    group: opt(T_TAG, 'Arrangement reference.'),
    required: flag('Require coverage.'),
  }),
  opening_style: modSchema('opening_style', 'Window dressing', 'sill_detail = true;', {
    plinth_trim: optFlag('Use the plinth surface for opening trim.'),
    sill_detail: optFlag('Dress the window ledge.'),
  }),
  wall_decor: modSchema('wall_decor', 'Wall fixtures', 'wall_hooks = true;', {
    bellows: optFlag('Fit bellows and a fuel bunker in the hearth recess.'),
    loft_access: optFlag('Provide a ladder on the north wall.'),
    wall_hooks: optFlag('Fit utility hooks on free walls.'),
    hanging_rail: optFlag('Mount a rail on free walls.'),
    focal_art: optFlag('Allow framed wall art.'),
    wall_lighting: optFlag('Prioritize wall lights over ornaments.'),
  }),
  room_finish: modSchema('room_finish', 'Surface selectors', 'floor = plank;', {
    floor: opt(T_TAG, 'Floor surface tag.'),
    wall: opt(T_TAG, 'Wall surface tag.'),
    wainscot: optFlag('Enable wall panels.'),
    floor_pattern: choice(FLOOR_PATTERN_STYLES, 'Floor layout.'),
    ceiling: choice(CEILING_STYLES, 'Ceiling construction.'),
    baseboard: choice(BASEBOARD_STYLES, 'Base molding.'),
    molding: choice(MOLDING_STYLES, 'Crown molding.'),
    opening_style: opt(T_TAG, 'Local opening_style record.'),
    wall_decor: opt(T_TAG, 'Local wall_decor record.'),
  }),
  room_light: modSchema('room_light', 'Lighting targets', 'level = 120; warmth = 0.7;', {
    level: req(num(0), 'Target light level.'),
    warmth: req(T_RATIO, 'Warm light fraction.'),
  }),
  room_program: modSchema('room_program', 'Room activities', 'tags = [public]; slots = [];', {
    tags: { ...tagQueryFields.all, doc: 'Room tags.' },
    slots: def(lst(rec('room_slot'), 64), [] as const, 'Activity slots.'),
    finish: opt(rec('room_finish'), 'Surface finish.'),
    light: opt(rec('room_light'), 'Lighting targets.'),
  }),
} as const satisfies Record<string, RegisteredSchema>;
