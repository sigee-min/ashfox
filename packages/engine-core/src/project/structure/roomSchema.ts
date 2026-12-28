import { STRUCTURE_COORDINATE_LIMIT } from './contract';
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { assetQuery } from '../program/syntax/tagQuery';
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
import { surface } from '../world/surfaceSchema';
import { PROFILE_LAYERS, PROFILE_ROLES, SURFACE_SLOTS, HANGING_FORMS } from './interiorDef';

const optFlag = (doc: string) => opt(T_BOOL, doc);
const choice = <const T extends readonly string[]>(values: T, doc: string) => opt(enm(values), doc);
const mechanism = <const T extends readonly string[]>(values: T, doc: string) =>
  req(enm(values), doc);
const distance = (doc: string, max = STRUCTURE_COORDINATE_LIMIT) => req(num(0, max), doc);
const tile = (doc: string) => req(T_TAG, doc);
const selection = {
  query: req(rec('asset_query'), 'Furniture selector.'),
  count: opt(T_VEC2, 'Inclusive count range.'),
  density: opt(T_RATIO, 'Placements per interior square block.'),
} as const;

export const roomSchemas = {
  support_rule: modSchema('support_rule', 'Overhang limit', 'contact = stone; reach = 5;', {
    contact: {
      ...surface.fields.contact,
      doc: 'Contact material the limit applies to; unset applies to every other block.',
    },
    reach: req(num(0, 32), 'Blocks a block may stand out sideways from what carries it.'),
  }),
  structure_style: modSchema(
    'structure_style',
    'Design defaults',
    'architecture = example; trim_profile = example; floor_pattern = plank; baseboard = trim; wainscot = paneled; molding = timber_cornice; ceiling = open_truss; primary_floor = birch_planks; alternate_floor = spruce_planks; edge_tile = timber_trim; wall_tile = birch_planks; plinth_tile = stone_bricks; ceiling_tile = birch_planks; timber = spruce_planks; truss = a_frame; mood = minimal_bright; organic = 0.25; furnishings = { wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; display_tile = terracotta; };',
    {
      architecture: tile('Architecture key.'),
      trim_profile: tile('Facade section key.'),
      block_palette: opt(T_TAG, 'Vanilla block role prefix. Defaults to the architecture key.'),
      default_interior: flag('Use when the room omits an architecture.'),
      mood: tile('Default mood record.'),
      organic: req(T_RATIO, 'Construction variation.'),
      furnishings: req(rec('furniture_palette'), 'Surface roles.'),
      floor_pattern: tile('Floor profile.'),
      baseboard: tile('Wall base profile, or none.'),
      wainscot: tile('Lower wall profile, or none.'),
      molding: tile('Upper wall profile, or none.'),
      ceiling: tile('Ceiling profile, or none.'),
      truss: tile('Roof support profile.'),
      timber: tile('Structural material.'),
      sliding_doors: flag('Slide door panels along the opening.'),
      strip_light_color: opt(T_COLOR, 'Default strip color.'),
      primary_floor: tile('Primary floor.'),
      alternate_floor: tile('Alternate floor.'),
      edge_tile: tile('Edge tile.'),
      wall_tile: tile('Wall tile.'),
      plinth_tile: tile('Plinth tile.'),
      ceiling_tile: tile('Ceiling tile.'),
    },
  ),
  profile_part: modSchema(
    'profile_part',
    'Profile box',
    'u = (0,16); y = (0,2); v = (0,1); tile = edge;',
    {
      u: def(T_VEC2, [0, 0] as const, 'Ends along the run, in 1/16 block from u_at.'),
      y: def(T_VEC2, [0, 0] as const, 'Bottom and top, in 1/16 block from y_at.'),
      v: def(T_VEC2, [0, 0] as const, 'Ends across the run, in 1/16 block from v_at.'),
      u_at: def(T_VEC2, [0, 0] as const, 'Fraction of the frame length each u end starts at.'),
      y_at: def(T_VEC2, [0, 0] as const, 'Fraction of the frame height each y end starts at.'),
      v_at: def(T_VEC2, [0, 0] as const, 'Fraction of the frame width each v end starts at.'),
      tile: req(enm(SURFACE_SLOTS), 'Surface role of the room style.'),
      odd_tile: opt(enm(SURFACE_SLOTS), 'Surface role on every second cell.'),
      tint: opt(T_COLOR, 'Fixed tint.'),
      odd_tint: opt(T_COLOR, 'Tint on every second cell.'),
      glow: flag('Emit light in the strip color of the room.'),
      lit: flag('Draw only when the room has a strip light color.'),
      layer: choice(['opaque', 'emissive', 'translucent', 'cutout'], 'Render pass.'),
      every: def(T_VEC2, [0, 0] as const, 'Repeat period along u and v; 0 places once.'),
      start: def(T_VEC2, [0, 0] as const, 'First repeat position along u and v.'),
      rise: def(
        num(-STRUCTURE_COORDINATE_LIMIT, STRUCTURE_COORDINATE_LIMIT),
        0,
        'Stepped climb across v; negative climbs from the far end.',
      ),
      variant: opt({ ...num(0, 7), integer: true }, 'Cell variant that draws this box; all.'),
      min: def(T_VEC3, [0, 0, 0] as const, 'Smallest frame length, height and width.'),
      role: choice(PROFILE_ROLES, 'Collision and clearance role.'),
      shade: flag('Take contact shading.'),
      flat: flag('Draw only the top and bottom faces of a thin box.'),
    },
  ),
  interior_profile: modSchema(
    'interior_profile',
    'Interior profile',
    'layer = baseboard; parts = [{u_at = (0,1); y = (0,2); v = (0,1); tile = edge;}];',
    {
      layer: req(enm(PROFILE_LAYERS), 'Layer this profile can fill.'),
      parts: def(lst(rec('profile_part'), 64), [] as const, 'Boxes in the frame of the layer.'),
      corners: def(lst(rec('profile_part'), 8), [] as const, 'Boxes at each room corner.'),
      shallow: def(
        lst(rec('profile_part'), 16),
        [] as const,
        'Alcove boxes where the wall is too thin to carve.',
      ),
      depth: opt(T_VEC2, 'Depth range of a shallow alcove.'),
      sill: def(num(0, 32), 0, 'Default lift of a shallow alcove.'),
      form: opt(enm(HANGING_FORMS), 'Hanging geometry of a drapery.'),
      accent: opt(enm(SURFACE_SLOTS), 'Second surface role of a drapery.'),
      surface: opt(enm(SURFACE_SLOTS), 'Surface role of a drapery.'),
      open: flag('The ceiling shows the slab above and the truss of the style.'),
      block: opt(T_TAG, 'Block default role for block exports.'),
      audio: opt(rec('vignette_audio'), 'Sound at the profile.'),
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
    'fixture_tint = #ffaa77; strip = #ffffff; fire_tint = #ff8800; ember_core = #ffdd00; sun_dir = (0.3,-0.7,0.5); intensity = 0.4; shaft_length_b = 6;',
    {
      fixture_tint: req(T_COLOR, 'Lamp tint.'),
      strip: req(T_COLOR, 'Strip tint.'),
      fire_tint: req(T_COLOR, 'Ember tint.'),
      ember_core: req(T_COLOR, 'Hot fire_tint tint.'),
      sun_dir: req(T_VEC3, 'Default sunlight direction.'),
      intensity: req(T_RATIO, 'Shaft brightness.'),
      shaft_length_b: distance('Shaft length in blocks.'),
    },
  ),
  furniture_palette: modSchema(
    'furniture_palette',
    'Interior surfaces',
    'wood = birch_planks; dark_wood = oak_planks; trim = plaster_white; metal = iron_flue; stone = stone_bricks; fabric = carpet_blue; highlight_tile = plaster_cream; art = carpet_red; display_tile = terracotta;',
    {
      wood: tile('Primary wood.'),
      dark_wood: tile('Dark wood.'),
      trim: tile('Trim.'),
      metal: tile('Hardware.'),
      stone: tile('Stone.'),
      fabric: tile('Fabric.'),
      highlight_tile: tile('Highlights.'),
      art: tile('Wall art.'),
      display_tile: tile('Shelf ornament.'),
    },
  ),
  structure_audit: modSchema(
    'structure_audit',
    'Building checks',
    'query = { all = [spire]; }; stamp = tree;',
    {
      query: req(rec('asset_query'), 'Matching structure tags.'),
      stamp: choice(['tree', 'prop'], 'Stamp and audit mechanism.'),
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
      facing: choice(
        ['anchor', 'outward', 'parallel'],
        'Orientation for around or beside placements.',
      ),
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
  room_slot: modSchema('room_slot', 'Furniture use', 'query = { all = [seat]; };', {
    ...selection,
    group: opt(T_TAG, 'Arrangement reference.'),
    required: flag('Require coverage.'),
  }),
  opening_style: modSchema('opening_style', 'Window dressing', 'plinth_trim = true;', {
    plinth_trim: optFlag('Use the plinth surface for opening trim.'),
  }),
  wall_decor: modSchema('wall_decor', 'Wall fixtures', 'wall_hooks = true;', {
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
    floor_pattern: opt(T_TAG, 'Floor profile.'),
    ceiling: opt(T_TAG, 'Ceiling profile.'),
    baseboard: opt(T_TAG, 'Base profile.'),
    molding: opt(T_TAG, 'Crown profile.'),
    opening_style: opt(T_TAG, 'Local opening_style record.'),
    wall_decor: opt(T_TAG, 'Local wall_decor record.'),
  }),
  room_light: modSchema('room_light', 'Lighting targets', 'level = 120; warmth = 0.7;', {
    level: req(num(0), 'Target light level.'),
    warmth: req(T_RATIO, 'Warm light fraction.'),
  }),
  room_program: modSchema(
    'room_program',
    'Room furnishings',
    'slots = [{ query = { all = [seat]; }; }];',
    {
      slots: def(lst(rec('room_slot'), 64), [] as const, 'Furniture slots.'),
      finish: opt(rec('room_finish'), 'Surface finish.'),
      light: opt(rec('room_light'), 'Lighting targets.'),
    },
  ),
} as const satisfies Record<string, RegisteredSchema>;
