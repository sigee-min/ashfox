import { WORLD_CAVE_LIGHTINGS, dressingZones } from '../../../../library/sdk/language/world';
import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  T_ASSET,
  T_BOOL,
  T_METRE,
  T_RATIO,
  T_TAG,
  T_VEC2,
  def,
  enm,
  flag,
  int,
  lst,
  modSchema,
  num,
  opt,
  rec,
  req,
} from '../program/syntax/schemaDsl';

const anchors = enm([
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
]);
const query = opt(rec('asset_query'), 'Match candidate tags.');
const metreVec2 = { kind: 'vec2', unit: 'metre' } as const;
const item = 'asset = bench; at = wall;';
const piece = 'name = deck; asset = crossing; design = span; repeat = cell;';

export const dressingSchemas = {
  cave_profile: modSchema(
    'cave_profile',
    'Vault and lights',
    'height = 4m; shape = arch; lighting = torch; lining = Brick; light_surface = Glow;',
    {
      primary: flag('Use for caves without a profile.'),
      height: req(num(0.01, undefined, 'metre'), 'Default crown height.'),
      height_range: opt(metreVec2, 'Inclusive permitted crown heights for passages and branches.'),
      radius_range: opt(metreVec2, 'Inclusive permitted radii for passages and branches.'),
      lining: req(T_ASSET, 'Vault ceiling detail surface.'),
      light_surface: req(T_ASSET, 'Suspended light surface.'),
      shape: req(enm(['bank', 'haunch', 'arch']), 'Vault contour.'),
      roughness: def(T_METRE, 0, 'Ceiling relief amplitude.'),
      spring: def(T_RATIO, 0.35, 'Arch spring height fraction.'),
      lighting: req(enm(WORLD_CAVE_LIGHTINGS), 'Default light source.'),
    },
  ),
  bridge_profile: modSchema(
    'bridge_profile',
    'Deck and supports',
    'kit = Deck; clearance = 1m; thickness = 0.5m; supports = [10m];',
    {
      kit: req(T_ASSET, 'Stamp kit for deck, rails and support pieces.'),
      clearance: req(T_METRE, 'Minimum crossing height above water.'),
      rounding: def(T_METRE, 0, 'Allowance before rounding the deck height up.'),
      thickness: req(num(0.01, undefined, 'metre'), 'Deck collider thickness.'),
      bed_support: flag('Extend supports to the river bed.'),
      supports: req(lst(T_METRE, 32), 'Increasing span thresholds for adding a bay.'),
    },
  ),
  bridge_rule: modSchema('bridge_rule', 'Span match', 'profile = Deck; max_span = 8m;', {
    profile: req(T_ASSET, 'Crossing profile reference.'),
    min_span: opt(T_METRE, 'Inclusive minimum span.'),
    max_span: opt(T_METRE, 'Inclusive maximum span.'),
    below_clearance: opt(T_METRE, 'Exclusive channel clearance limit.'),
  }),
  bridge_rules: modSchema(
    'bridge_rules',
    'Crossing order',
    'authored = Deck; automatic = [{ profile = Deck; }];',
    {
      authored: opt(T_ASSET, 'Default for manually specified crossings.'),
      automatic: req(
        lst(rec('bridge_rule'), 64),
        'First matching rule wins. End with an unconditional profile.',
      ),
    },
  ),
  stamp_slot: modSchema('stamp_slot', 'Repeated piece', piece, {
    name: req(
      enm(['deck', 'end', 'pier', 'cap', 'haunch', 'rail', 'light', 'gate', 'tower']),
      'Placement slot.',
    ),
    asset: req(T_ASSET, 'Imported structure alias.'),
    design: opt(T_TAG, 'Design within the structure.'),
    repeat: req(
      enm(['cell', 'column', 'edge_column', 'support', 'arc', 'edge', 'edge_support', 'once']),
      'Where to repeat the piece.',
    ),
  }),
  stamp_kit: modSchema('stamp_kit', 'Bridge or fort', `style = arch; slots = [{ ${piece} }];`, {
    style: req(T_TAG, 'Civil layout.'),
    slots: req(lst(rec('stamp_slot'), 9), 'Structure pieces.'),
  }),
  dressing_when: modSchema('dressing_when', 'Site filters', 'tier = (1, 3);', {
    tags: query,
    tier: opt(T_VEC2, 'Inclusive tier range, starting at one.'),
  }),
  dressing_budget: modSchema('dressing_budget', 'Site limits', 'per_site = 8;', {
    per_site: req(int(1, 1024), 'Maximum number of props.'),
  }),
  dressing_item: modSchema('dressing_item', 'Fixture request', item, {
    role: opt(T_TAG, 'Planting role or measured furniture slot.'),
    asset: opt(T_ASSET, 'Fixture reference.'),
    query,
    at: req(anchors, 'Placement anchor.'),
    alternatives: def(lst(anchors, 8), [] as const, 'Fallback anchors in order.'),
    mount: opt(enm(['ground', 'wall', 'span']), 'Support mechanism.'),
    spacing: opt(num(0.01, undefined, 'metre'), 'Repeat distance.'),
    chance: opt(T_RATIO, 'Probability of a request.'),
    count: opt(T_VEC2, 'Minimum and maximum repeats.'),
    blind: opt(T_BOOL, 'Requires uninterrupted wall.'),
    unlit: opt(T_BOOL, 'Only place if no light hangs here.'),
    reach: opt(num(0.01, undefined, 'metre'), 'Maximum span.'),
  }),
  dressing_kit: modSchema(
    'dressing_kit',
    'Items and limits',
    `zone = yard; items = [{ ${item} }];`,
    {
      zone: req(enm(dressingZones), 'Measured zone.'),
      crop: opt(T_TAG, 'Field rotation role.'),
      when: opt(rec('dressing_when'), 'Site filter.'),
      items: req(lst(rec('dressing_item'), 128), 'Requests in priority order.'),
      budget: opt(rec('dressing_budget'), 'Placement budget.'),
    },
  ),
  dressing_theme: modSchema('dressing_theme', 'Ordered kits', 'kits = [ExampleKit];', {
    kits: req(lst(T_ASSET, 256), 'Kits active in this theme.'),
  }),
} as const satisfies Record<string, RegisteredSchema>;
