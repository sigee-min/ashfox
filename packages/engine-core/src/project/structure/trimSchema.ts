import type { RegisteredSchema } from '@ashfox/internal-contracts';
const field = <const T extends RegisteredSchema['fields'][string]['type']>(type: T, doc: string) =>
  ({ type, doc, optional: false }) as const;
const tile = field({ kind: 'tag' }, 'Surface role.');
const size = field({ kind: 'number', unit: 'none', min: 0, max: 96 }, 'Extent in sixteenths.');
const layer = field({ kind: 'enum', values: ['opaque', 'cutout', 'emissive'] }, 'Render layer.');
const flag = field({ kind: 'bool' }, 'Enable this detail.');
const optionalTile = { ...tile, optional: true } as const;
const example = (schema: string, data: string) =>
  'ashfox 1 module example { export design Example : ' + schema + ' { ' + data + ' } }';
export const trimSchemas = {
  trim_plinth: {
    id: 'trim_plinth',
    kinds: ['module'],
    since: 1,
    doc: 'Wall base',
    example: example(
      'trim_plinth',
      'style = stepped_masonry; tile = stone_bricks; cap_tile = polished_andesite; size = (2,8); cap_height = 2.5;',
    ),
    fields: {
      style: field(
        { kind: 'enum', values: ['stepped_masonry', 'shadow_reveal', 'armored_skirt'] },
        'Construction method.',
      ),
      tile: tile,
      cap_tile: tile,
      reveal_tile: optionalTile,
      size: field(
        { kind: 'vec2', unit: 'none', min: 0, max: 96 },
        'Depth and height in sixteenths.',
      ),
      cap_height: size,
    },
  },
  trim_frame: {
    id: 'trim_frame',
    kinds: ['module'],
    since: 1,
    doc: 'Facade frame',
    example: example(
      'trim_frame',
      'always_corner_pilasters = false; pilaster_depth = 1.8; primary_tile = timber_trim; accent_style = tie_beam_cap; shoe_tile = stone_bricks; capital_tile = timber_trim; accent_tile = iron_flue; accent_layer = opaque; belt_depth = 2.5; belt_height = 3.5; belt_tile = timber_trim;',
    ),
    fields: {
      always_corner_pilasters: flag,
      pilaster_depth: size,
      primary_tile: tile,
      accent_style: field(
        {
          kind: 'enum',
          values: ['tie_beam_cap', 'conduit_seam', 'gusset_collar', 'anodized_reveal'],
        },
        'Construction method.',
      ),
      shoe_tile: tile,
      capital_tile: tile,
      accent_tile: optionalTile,
      accent_layer: layer,
      belt_depth: size,
      belt_height: size,
      belt_tile: tile,
    },
  },
  trim_opening: {
    id: 'trim_opening',
    kinds: ['module'],
    since: 1,
    doc: 'Window border',
    example: example(
      'trim_opening',
      'pane_tile = window_glow; pane_layer = emissive; header_style = timber_lintel; jamb_depth = 2; header_accent = false; header_depth = 2.6; sill_depth = 2.8; recess_depth = 5.5; jamb_tile = timber_trim; header_tile = timber_trim; keystone_tile = chiseled_stone_bricks; sill_tile = stone_bricks; mullion_tile = timber_trim; arch_tile = stone_bricks; window_accent = flower_box; section = [(0, 4.2), (0.7, 6.2)];',
    ),
    fields: {
      pane_tile: tile,
      pane_layer: layer,
      header_style: field(
        {
          kind: 'enum',
          values: ['keystone_arch', 'cornice_hood', 'beveled_frame', 'timber_lintel'],
        },
        'Construction method.',
      ),
      header_accent: flag,
      jamb_depth: size,
      header_depth: size,
      sill_depth: size,
      recess_depth: size,
      jamb_tile: tile,
      header_tile: tile,
      keystone_tile: tile,
      sill_tile: tile,
      mullion_tile: tile,
      arch_tile: tile,
      window_accent: field(
        {
          kind: 'enum',
          values: ['flower_box', 'brise_soleil', 'diagnostic_trim', 'shutter_bracket', 'none'],
        },
        'Construction method.',
      ),
      accent_tile: optionalTile,
      section: field(
        { kind: 'list', maxItems: 2, of: { kind: 'vec2', unit: 'none' } },
        'Two successive depth offsets and elevations above the opening.',
      ),
    },
  },
  trim_canopy: {
    id: 'trim_canopy',
    kinds: ['module'],
    since: 1,
    doc: 'Eave treatment',
    example: example(
      'trim_canopy',
      'style = bracketed_eave; roof_tile = dark_oak_planks; trim_tile = timber_trim; bracket_tile = iron_flue; projection = 11; accent_layer = opaque;',
    ),
    fields: {
      style: field(
        {
          kind: 'enum',
          values: ['bracketed_eave', 'flat_cantilever', 'armored_visor', 'arch_hood', 'none'],
        },
        'Construction method.',
      ),
      roof_tile: tile,
      trim_tile: tile,
      bracket_tile: tile,
      projection: size,
      accent_tile: optionalTile,
      accent_layer: layer,
    },
  },
  trim_crown: {
    id: 'trim_crown',
    kinds: ['module'],
    since: 1,
    doc: 'Roofline',
    example: example(
      'trim_crown',
      'eave_style = rafter_tails; ridge_beam_tile = dark_oak_planks; finial_tile = chiseled_stone_bricks; eave_tile = dark_oak_planks; bracket_tile = timber_trim; parapet_style = none; coping_tile = stone_bricks; coping_accent_tile = chiseled_stone_bricks;',
    ),
    fields: {
      eave_style: field(
        { kind: 'enum', values: ['rafter_tails', 'dentil_course', 'sleek_fascia', 'armored_eave'] },
        'Construction method.',
      ),
      ridge_beam_tile: tile,
      finial_tile: tile,
      eave_tile: tile,
      bracket_tile: tile,
      parapet_style: field(
        { kind: 'enum', values: ['none', 'stepped_coping', 'sleek_coping', 'armored_coping'] },
        'Construction method.',
      ),
      coping_tile: tile,
      coping_accent_tile: tile,
    },
  },
  trim_accent: {
    id: 'trim_accent',
    kinds: ['module'],
    since: 1,
    doc: 'Facade detail',
    example: example(
      'trim_accent',
      'pipe_tile = iron_flue; pipe_bracket_tile = iron_flue; sconce_frame_tile = iron_flue; sconce_glow_tile = lantern; vent_frame_tile = stone_bricks; vent_grille_tile = iron_flue;',
    ),
    fields: {
      pipe_tile: tile,
      pipe_bracket_tile: tile,
      sconce_frame_tile: tile,
      sconce_glow_tile: tile,
      vent_frame_tile: tile,
      vent_grille_tile: tile,
    },
  },
  trim_profile: {
    id: 'trim_profile',
    kinds: ['module'],
    since: 1,
    doc: 'Facade details',
    example: example(
      'trim_profile',
      'arch = example; family = example; primary_tile = timber_trim; bracket_tile = iron_flue; corbel_tile = timber_trim; arch_tile = stone_bricks; belt_tile = timber_trim; accent_tile = iron_flue; accent_layer = opaque; mullion_tile = timber_trim; show_flower_box = true; timber_frame = true;     plinth = { style = stepped_masonry; tile = stone_bricks; cap_tile = polished_andesite; size = (2,8); cap_height = 2.5; };     frame = { always_corner_pilasters = false; pilaster_depth = 1.8; primary_tile = timber_trim; accent_style = tie_beam_cap; shoe_tile = stone_bricks; capital_tile = timber_trim; accent_tile = iron_flue; accent_layer = opaque; belt_depth = 2.5; belt_height = 3.5; belt_tile = timber_trim; };     opening = { pane_tile = window_glow; pane_layer = emissive; header_style = timber_lintel; jamb_depth = 2; header_accent = false; header_depth = 2.6; sill_depth = 2.8; recess_depth = 5.5; jamb_tile = timber_trim; header_tile = timber_trim; keystone_tile = chiseled_stone_bricks; sill_tile = stone_bricks; mullion_tile = timber_trim; arch_tile = stone_bricks; window_accent = flower_box; section = [(0, 4.2), (0.7, 6.2)]; };     canopy = { style = bracketed_eave; roof_tile = dark_oak_planks; trim_tile = timber_trim; bracket_tile = iron_flue; projection = 11; accent_layer = opaque; };     crown = { eave_style = rafter_tails; ridge_beam_tile = dark_oak_planks; finial_tile = chiseled_stone_bricks; eave_tile = dark_oak_planks; bracket_tile = timber_trim; parapet_style = none; coping_tile = stone_bricks; coping_accent_tile = chiseled_stone_bricks; };     details = { pipe_tile = iron_flue; pipe_bracket_tile = iron_flue; sconce_frame_tile = iron_flue; sconce_glow_tile = lantern; vent_frame_tile = stone_bricks; vent_grille_tile = iron_flue; };',
    ),
    fields: {
      arch: field({ kind: 'tag' }, 'Lookup key.'),
      family: field({ kind: 'tag' }, 'Descriptive grouping.'),
      timber_frame: flag,
      warm_tile: optionalTile,
      primary_tile: tile,
      bracket_tile: tile,
      corbel_tile: tile,
      arch_tile: tile,
      belt_tile: tile,
      accent_tile: optionalTile,
      accent_layer: layer,
      mullion_tile: tile,
      show_flower_box: flag,
      plinth: field({ kind: 'record', schema: 'trim_plinth' }, 'Facade plinth.'),
      frame: field({ kind: 'record', schema: 'trim_frame' }, 'Facade frame.'),
      opening: field({ kind: 'record', schema: 'trim_opening' }, 'Facade opening.'),
      canopy: field({ kind: 'record', schema: 'trim_canopy' }, 'Facade canopy.'),
      crown: field({ kind: 'record', schema: 'trim_crown' }, 'Facade crown.'),
      details: field({ kind: 'record', schema: 'trim_accent' }, 'Facade accent.'),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
