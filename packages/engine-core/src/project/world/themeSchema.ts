import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/timeStages';
import { WORLD_ROAD_SURFACES } from '../../../../library/sdk/spec/roadSurfaces';
import { WORLD_SETTLEMENT_PALETTES } from '../../../../library/sdk/language/world';
import {
  T_ASSET,
  T_BOOL,
  T_COLOR,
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

const palettes = lst(enm(WORLD_SETTLEMENT_PALETTES), 32);
const surface = enm(WORLD_ROAD_SURFACES);
const count = int(0, 256);
const count1 = int(1, 256);
const density = req(rec('tree_density'), 'Counts and target canopy coverage.');
const treeExample = '{ counts = (0, 3); coverage = (0, 0.5); }';
const tier = req(rec('settlement_tier'), 'Scale and density at this tier.');
const tierExample = '{ branches = 1; infill = 5; gap = 5; fields = 3; fortified = false; }';
const colours = lst(rec('window_light'), 16, 1);

export const themeSchemas = {
  vehicle: modSchema(
    'vehicle',
    'Model and lane movement',
    'model = vehicle_body; kind = shuttle; lane = drive; speed = 5; colors = [#335577];',
    {
      model: req(T_ASSET, 'Model reference.'),
      kind: req(T_TAG, 'Vehicle class.'),
      lane: req(T_TAG, 'Permitted road strip use.'),
      speed: req(num(0.01, 100), 'Metres per second.'),
      increment: def(num(0, 10), 0, 'Speed step across three successive lanes.'),
      colors: req(lst(T_COLOR, 64), 'Paint cycle.'),
      share: def(count1, 1, 'Consecutive slots in the lane cycle.'),
    },
  ),
  animal: modSchema(
    'animal',
    'Herd distribution and movement',
    'model = grazer; habitat = pasture; herd = 3; dwell = 6; speed = 1;',
    {
      model: req(T_ASSET, 'Animated model.'),
      habitat: req(T_TAG, 'Yard class or crop.'),
      feed: def(T_TAG, 'graze', 'Feeding animation clip.'),
      scale: def(num(0.01, 100), 1, 'Model scale.'),
      herd: req(count1, 'Animals per group.'),
      dwell: req(count1, 'Minimum feeding time in seconds.'),
      speed: req(num(0.01, 50), 'Walking metres per second.'),
      daylight: flag('Active only during daylight.'),
      share: def(T_RATIO, 1, 'Fraction of matching sites.'),
    },
  ),
  activity_period: modSchema(
    'activity_period',
    'Activity hours',
    'from = 6h; to = 14h; activity = mine;',
    {
      from: req(int(0, 23, 'hour'), 'First active hour.'),
      to: req(int(0, 24, 'hour'), 'Exclusive end hour.'),
      activity: req(T_TAG, 'Activity offered by the destination.'),
    },
  ),
  resident: modSchema(
    'resident',
    'Occupation, model and routes',
    'model = worker; trade = mason; yard = cottage;',
    {
      model: req(T_ASSET, 'Model reference.'),
      speed: def(num(0.01, 50), 1.2, 'Walking metres per second.'),
      carry: def(enm(['none', 'night', 'dusk']), 'none', 'Handheld light timing.'),
      trade: opt(T_TAG, 'Occupation.'),
      tags: def(lst(T_TAG, 32), [] as const, 'Occupational tags.'),
      corridor: opt(lst(enm(WORLD_TIME_STAGES), 4, 1), 'Active stages on boulevard sidewalks.'),
      schedule: def(lst(rec('activity_period'), 24, 1), [] as const, 'Daily destinations.'),
      yard: opt(T_TAG, 'Home yard class.'),
      route: def(enm(['household', 'patrol', 'commute']), 'household', 'Daily route.'),
      work: def(lst(T_TAG, 32), [] as const, 'Work fixtures in order.'),
      fields: flag('Visit nearby fields.'),
      host: flag('Stay at the gathering place.'),
      share: def(num(0.000001, 1), 1, 'Relative model weight.'),
    },
  ),
  road_lane: modSchema(
    'road_lane',
    'Cross-section strip',
    'use = walk; width = 2m; surface = Path;',
    {
      use: req(enm(['walk', 'drive', 'cycle', 'rail', 'median', 'verge']), 'Permitted use.'),
      width: req(num(0.01, 64, 'metre'), 'Strip width.'),
      surface: req(T_ASSET, 'Surface design.'),
    },
  ),
  road_edge: modSchema('road_edge', 'Road boundary', 'kind = none; height = 0m;', {
    kind: req(enm(['none', 'curb', 'shoulder', 'gutter']), 'Boundary shape.'),
    height: req(T_METRE, 'Rise at the boundary.'),
    surface: opt(T_ASSET, 'Boundary surface.'),
  }),
  road_profile: modSchema(
    'road_profile',
    'Lanes from left to right',
    'lanes = [{ use = walk; width = 2m; surface = Path; }]; edge = { kind = none; height = 0m; }; wear = 0;',
    {
      lanes: req(lst(rec('road_lane'), 32, 1), 'Ordered strips.'),
      edge: req(rec('road_edge'), 'Outer boundary.'),
      wear: req(T_RATIO, 'Surface wear fraction.'),
    },
  ),
  window_light: modSchema('window_light', 'Weighted window colour', 'tone = warm; weight = 1;', {
    tone: req(enm(['amber', 'warm', 'cool', 'cyan']), 'Emissive colour.'),
    weight: req({ ...num(1, 100), integer: true }, 'Relative share among lit openings.'),
  }),
  window_style: modSchema(
    'window_style',
    'Glazing and occupancy',
    'grid = (2, 1); frame = timber_trim; glass = source; lit_share = [1]; ground = [{tone = amber; weight = 1;}]; upper = [{tone = amber; weight = 1;}];',
    {
      grid: req(T_VEC2, 'Pane columns and rows, each between 1 and 16.'),
      frame: req(T_TAG, 'Frame surface.'),
      glass: req(enm(['source', 'glass', 'stained_glass']), 'Glazing surface or source block.'),
      lit_share: req(
        lst(T_RATIO, 24, 1),
        'Uniform lit fraction or hourly fractions from midnight.',
      ),
      ground: req(colours, 'Ground floor light colours.'),
      upper: req(colours, 'Upper floor light colours.'),
    },
  ),
  settlement_tier: modSchema('settlement_tier', 'Growth limits', tierExample.slice(1, -1), {
    branches: req(count, 'Side lanes.'),
    infill: req(count, 'Additional houses.'),
    gap: req(count, 'Open frontage in metres.'),
    fields: req(count, 'Maximum agricultural plots.'),
    fortified: req(T_BOOL, 'Enclose this tier by default.'),
  }),
  settlement_scale: modSchema(
    'settlement_scale',
    'Tier settings',
    ['hamlet', 'village', 'town', 'walled_city', 'metropolis']
      .map((id) => `${id} = ${tierExample};`)
      .join(' '),
    { hamlet: tier, village: tier, town: tier, walled_city: tier, metropolis: tier },
  ),
  settlement_district: modSchema(
    'settlement_district',
    'Radial zoning',
    'id = core; radius = (0, 1); buildings = { all = [habitat]; }; height = (2, 5);',
    {
      id: req(T_TAG, 'Display name for lots in this district.'),
      radius: req(T_VEC2, 'Inclusive distance range relative to the settlement radius.'),
      buildings: req(rec('asset_query'), 'Eligible structure tags.'),
      height: opt(T_VEC2, 'Inclusive height range in blocks.'),
    },
  ),
  tree_density: modSchema('tree_density', 'Tree counts', treeExample.slice(1, -1), {
    counts: req(T_VEC2, 'Minimum and maximum trees.'),
    coverage: req(T_VEC2, 'Fraction of space covered by canopy.'),
  }),
  settlement_features: modSchema('settlement_features', 'Plan capabilities', 'sidewalks = true;', {
    sidewalks: flag('Enable sidewalks.'),
    steady_lights: flag('Enable steady lights.'),
    markings: flag('Enable markings.'),
    fixed_grade: flag('Enable fixed grade.'),
    straight_streets: flag('Enable straight streets.'),
    dense_sites: flag('Enable dense sites.'),
    skyline: flag('Enable skyline.'),
    paved_approaches: flag('Enable paved approaches.'),
    street_furniture: flag('Enable street furniture.'),
    terraces: flag('Enable terraces.'),
    gate_towers: flag('Enable gate towers.'),
    farmland: flag('Enable farmland.'),
    steps: flag('Enable steps.'),
    shoreline: flag('Enable shoreline.'),
  }),
  settlement_theme: modSchema(
    'settlement_theme',
    'Planning inputs',
    `tag = port; scale = Scale; windows = Panes; palette = timber_stone; crossings = Span; road = Path; plaza = stone; grade = 0.1; slope = 0.2; features = { sidewalks = true; }; plaza_trees = ${treeExample}; alley_trees = ${treeExample}; yard_trees = ${treeExample};`,
    {
      tag: req(T_TAG, 'Dressing and ambience query tag.'),
      palette: req(enm(WORLD_SETTLEMENT_PALETTES), 'Default building palette.'),
      vehicles: def(lst(T_ASSET, 128), [] as const, 'Vehicle designs in lane order.'),
      animals: def(lst(T_ASSET, 128), [] as const, 'Animal designs in selection order.'),
      flock: opt(T_ASSET, 'Model ID for a flock above the tallest roof.'),
      resident_budget: def(count, 24, 'Maximum residents of this theme across the world.'),
      population: def(lst(T_ASSET, 128), [] as const, 'Resident designs in selection order.'),
      crossings: req(T_ASSET, 'Ordered automatic bridge rules.'),
      windows: req(T_ASSET, 'Window materials, grid and lighting.'),
      scale: req(T_ASSET, 'Settlement tier limits.'),
      districts: def(
        lst(rec('settlement_district'), 32),
        [] as const,
        'Ordered districts for automatic buildings.',
      ),
      kit_set: opt(T_ASSET, 'Shared dressing theme.'),
      dressing: def(lst(T_ASSET, 256), [] as const, 'Additional dressing kits in placement order.'),
      fortified: opt(T_BOOL, 'Override tier fortification.'),
      road: req(T_ASSET, 'Street profile.'),
      avenue: opt(T_ASSET, 'Main street profile, defaulting to road.'),
      avenue_min: opt(T_METRE, 'Select the avenue section by actual paved width instead of rank.'),
      plaza: req(surface, 'Plaza surface below pavers.'),
      grade: req(T_RATIO, 'Maximum plot grade.'),
      slope: req(T_RATIO, 'Maximum road slope.'),
      features: req(rec('settlement_features'), 'Enabled capabilities.'),
      plaza_trees: density,
      alley_trees: density,
      yard_trees: density,
    },
  ),
  settlement_defaults: modSchema(
    'settlement_defaults',
    'Plan selection',
    'grid_palettes = [concrete_glass]; fortified_palettes = [masonry_slate]; compact = Small; general = Town; fortified = Keep; grid = City; boulevard = City; boulevards = [concrete];',
    {
      grid_palettes: req(palettes, 'Explicit palettes selecting the grid theme on any plan.'),
      fortified_palettes: req(palettes, 'Palettes selecting the citadel theme when fortified.'),
      compact: req(T_ASSET, 'Small settlement.'),
      general: req(T_ASSET, 'General settlement.'),
      fortified: req(T_ASSET, 'Citadel plan.'),
      grid: req(T_ASSET, 'Open grid plan.'),
      boulevard: req(T_ASSET, 'Boulevard construction.'),
      boulevards: req(lst(surface, 32), 'Surfaces using the boulevard approach.'),
    },
  ),
} as const satisfies Record<string, RegisteredSchema>;
