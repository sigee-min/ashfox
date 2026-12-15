import type { FieldType, RegisteredSchema } from '@ashfox/internal-contracts';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/timeStages';
import { WORLD_ROAD_SURFACES } from '../../../../library/sdk/spec/roadSurfaces';
import { WORLD_SETTLEMENT_PALETTES } from '../../../../library/sdk/language/world';
const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, doc, optional: false }) as const;
const base = { since: 1, kinds: ['module'] } as const;
const flag = { kind: 'bool' } as const;
const metres = { kind: 'number', unit: 'metre', min: 0 } as const;
const palettes = {
  kind: 'list',
  of: { kind: 'enum', values: WORLD_SETTLEMENT_PALETTES },
  maxItems: 32,
} as const;
const surface = { kind: 'enum', values: WORLD_ROAD_SURFACES } as const;
const ratio = { kind: 'number', unit: 'none', min: 0, max: 1 } as const;
const ref = { kind: 'asset' } as const;
const sample = (id: string, body: string) =>
  'ashfox 1 module example { export design Example : ' + id + ' { ' + body + ' } }';
const density = field(
  { kind: 'record', schema: 'tree_density' },
  'Counts and target canopy coverage.',
);
const range = { kind: 'vec2', unit: 'none' } as const;
const treeExample = '{ counts = (0, 3); coverage = (0, 0.5); }';
const count = { kind: 'number', integer: true, unit: 'none', min: 0, max: 256 } as const;
const tier = field(
  { kind: 'record', schema: 'settlement_tier' },
  'Scale and density at this tier.',
);
const tierExample = '{ branches = 1; infill = 5; gap = 5; fields = 3; fortified = false; }';
const colours = {
  kind: 'list',
  of: { kind: 'record', schema: 'window_light' },
  minItems: 1,
  maxItems: 16,
} as const;
const tag = { kind: 'tag' } as const;
export const themeSchemas = {
  vehicle: {
    ...base,
    id: 'vehicle',
    doc: 'Model and lane movement',
    example: sample(
      'vehicle',
      'model = vehicle_body; kind = shuttle; lane = drive; speed = 5; colors = [#335577];',
    ),
    fields: {
      model: field(ref, 'Model reference.'),
      kind: field(tag, 'Vehicle class.'),
      lane: field(tag, 'Permitted road strip use.'),
      speed: field({ kind: 'number', unit: 'none', min: 0.01, max: 100 }, 'Metres per second.'),
      increment: {
        ...field(
          { kind: 'number', unit: 'none', min: 0, max: 10 },
          'Speed step across three successive lanes.',
        ),
        optional: true,
        default: 0,
      },
      colors: field({ kind: 'list', of: { kind: 'color' }, maxItems: 64 }, 'Paint cycle.'),
      share: {
        ...field({ ...count, min: 1 }, 'Consecutive slots in the lane cycle.'),
        optional: true,
        default: 1,
      },
    },
  },
  animal: {
    ...base,
    id: 'animal',
    doc: 'Herd distribution and movement',
    example: sample('animal', 'model = grazer; habitat = pasture; herd = 3; dwell = 6; speed = 1;'),
    fields: {
      model: field(ref, 'Animated model.'),
      habitat: field(tag, 'Yard class or crop.'),
      feed: { ...field(tag, 'Feeding animation clip.'), optional: true, default: 'graze' },
      scale: {
        ...field({ kind: 'number', unit: 'none', min: 0.01, max: 100 }, 'Model scale.'),
        optional: true,
        default: 1,
      },
      herd: field({ ...count, min: 1 }, 'Animals per group.'),
      dwell: field({ ...count, min: 1 }, 'Minimum feeding time in seconds.'),
      speed: field(
        { kind: 'number', unit: 'none', min: 0.01, max: 50 },
        'Walking metres per second.',
      ),
      daylight: { ...field(flag, 'Active only during daylight.'), optional: true, default: false },
      share: { ...field(ratio, 'Fraction of matching sites.'), optional: true, default: 1 },
    },
  },
  activity_period: {
    ...base,
    id: 'activity_period',
    doc: 'Activity hours',
    example: sample('activity_period', 'from = 6h; to = 14h; activity = mine;'),
    fields: {
      from: field({ ...count, unit: 'hour', max: 23 }, 'First active hour.'),
      to: field({ ...count, unit: 'hour', max: 24 }, 'Exclusive end hour.'),
      activity: field(tag, 'Activity offered by the destination.'),
    },
  },
  resident: {
    ...base,
    id: 'resident',
    doc: 'Occupation, model and routes',
    example: sample('resident', 'model = worker; trade = mason; yard = cottage;'),
    fields: {
      model: field(ref, 'Model reference.'),
      speed: {
        ...field(
          { kind: 'number', unit: 'none', min: 0.01, max: 50 },
          'Walking metres per second.',
        ),
        optional: true,
        default: 1.2,
      },
      carry: {
        ...field({ kind: 'enum', values: ['none', 'night', 'dusk'] }, 'Handheld light timing.'),
        optional: true,
        default: 'none',
      },
      trade: { ...field(tag, 'Occupation.'), optional: true },
      tags: {
        ...field({ kind: 'list', of: tag, maxItems: 32 }, 'Occupational tags.'),
        optional: true,
        default: [],
      },
      corridor: {
        ...field(
          {
            kind: 'list',
            of: { kind: 'enum', values: WORLD_TIME_STAGES },
            minItems: 1,
            maxItems: 4,
          },
          'Active stages on boulevard sidewalks.',
        ),
        optional: true,
      },
      schedule: {
        ...field(
          {
            kind: 'list',
            of: { kind: 'record', schema: 'activity_period' },
            minItems: 1,
            maxItems: 24,
          },
          'Daily destinations.',
        ),
        optional: true,
        default: [],
      },
      yard: { ...field(tag, 'Home yard class.'), optional: true },
      route: {
        ...field({ kind: 'enum', values: ['household', 'patrol', 'commute'] }, 'Daily route.'),
        optional: true,
        default: 'household',
      },
      work: {
        ...field({ kind: 'list', of: tag, maxItems: 32 }, 'Work fixtures in order.'),
        optional: true,
        default: [],
      },
      fields: { ...field(flag, 'Visit nearby fields.'), optional: true, default: false },
      host: { ...field(flag, 'Stay at the gathering place.'), optional: true, default: false },
      share: {
        ...field({ ...ratio, min: 0.000001 }, 'Relative model weight.'),
        optional: true,
        default: 1,
      },
    },
  },
  road_lane: {
    ...base,
    id: 'road_lane',
    doc: 'Cross-section strip',
    example: sample('road_lane', 'use = walk; width = 2m; surface = Path;'),
    fields: {
      use: field(
        { kind: 'enum', values: ['walk', 'drive', 'cycle', 'rail', 'median', 'verge'] },
        'Permitted use.',
      ),
      width: field({ ...metres, min: 0.01, max: 64 }, 'Strip width.'),
      surface: field(ref, 'Surface design.'),
    },
  },
  road_edge: {
    ...base,
    id: 'road_edge',
    doc: 'Road boundary',
    example: sample('road_edge', 'kind = none; height = 0m;'),
    fields: {
      kind: field(
        { kind: 'enum', values: ['none', 'curb', 'shoulder', 'gutter'] },
        'Boundary shape.',
      ),
      height: field(metres, 'Rise at the boundary.'),
      surface: { ...field(ref, 'Boundary surface.'), optional: true },
    },
  },
  road_profile: {
    ...base,
    id: 'road_profile',
    doc: 'Lanes from left to right',
    example: sample(
      'road_profile',
      'lanes = [{ use = walk; width = 2m; surface = Path; }]; edge = { kind = none; height = 0m; }; wear = 0;',
    ),
    fields: {
      lanes: field(
        { kind: 'list', of: { kind: 'record', schema: 'road_lane' }, minItems: 1, maxItems: 32 },
        'Ordered strips.',
      ),
      edge: field({ kind: 'record', schema: 'road_edge' }, 'Outer boundary.'),
      wear: field(ratio, 'Surface wear fraction.'),
    },
  },
  window_light: {
    ...base,
    id: 'window_light',
    doc: 'Weighted window colour',
    example: sample('window_light', 'tone = warm; weight = 1;'),
    fields: {
      tone: field({ kind: 'enum', values: ['amber', 'warm', 'cool', 'cyan'] }, 'Emissive colour.'),
      weight: field(
        { kind: 'number', unit: 'none', min: 1, max: 100, integer: true },
        'Relative share among lit openings.',
      ),
    },
  },
  window_style: {
    ...base,
    id: 'window_style',
    doc: 'Glazing and occupancy',
    example: sample(
      'window_style',
      'grid = (2, 1); frame = timber_trim; glass = source; lit_share = [1]; ground = [{tone = amber; weight = 1;}]; upper = [{tone = amber; weight = 1;}];',
    ),
    fields: {
      grid: field(range, 'Pane columns and rows, each between 1 and 16.'),
      frame: field({ kind: 'tag' }, 'Frame surface.'),
      glass: field(
        { kind: 'enum', values: ['source', 'glass', 'stained_glass'] },
        'Glazing surface or source block.',
      ),
      lit_share: field(
        { kind: 'list', of: ratio, minItems: 1, maxItems: 24 },
        'Uniform lit fraction or hourly fractions from midnight.',
      ),
      ground: field(colours, 'Ground floor light colours.'),
      upper: field(colours, 'Upper floor light colours.'),
    },
  },

  settlement_tier: {
    ...base,
    id: 'settlement_tier',
    doc: 'Growth limits',
    example: sample('settlement_tier', tierExample.slice(1, -1)),
    fields: {
      branches: field(count, 'Side lanes.'),
      infill: field(count, 'Additional houses.'),
      gap: field(count, 'Open frontage in metres.'),
      fields: field(count, 'Maximum agricultural plots.'),
      fortified: field(flag, 'Enclose this tier by default.'),
    },
  },
  settlement_scale: {
    ...base,
    id: 'settlement_scale',
    doc: 'Tier settings',
    example: sample(
      'settlement_scale',
      ['hamlet', 'village', 'town', 'walled_city', 'metropolis']
        .map((id) => id + ' = ' + tierExample + ';')
        .join(' '),
    ),
    fields: {
      hamlet: tier,
      village: tier,
      town: tier,
      walled_city: tier,
      metropolis: tier,
    },
  },
  settlement_district: {
    ...base,
    id: 'settlement_district',
    doc: 'Radial zoning',
    example: sample(
      'settlement_district',
      'id = core; radius = (0, 1); buildings = { all = [habitat]; }; height = (2, 5);',
    ),
    fields: {
      id: field({ kind: 'tag' }, 'Display name for lots in this district.'),
      radius: field(range, 'Inclusive distance range relative to the settlement radius.'),
      buildings: field({ kind: 'record', schema: 'asset_query' }, 'Eligible structure tags.'),
      height: { ...field(range, 'Inclusive height range in blocks.'), optional: true },
    },
  },

  tree_density: {
    ...base,
    id: 'tree_density',
    doc: 'Tree counts',
    example: sample('tree_density', treeExample.slice(1, -1)),
    fields: {
      counts: field(range, 'Minimum and maximum trees.'),
      coverage: field(range, 'Fraction of space covered by canopy.'),
    },
  },
  settlement_features: {
    ...base,
    id: 'settlement_features',
    doc: 'Plan capabilities',
    example: sample('settlement_features', 'sidewalks = true;'),
    fields: {
      sidewalks: { ...field(flag, 'Enable sidewalks.'), optional: true, default: false },
      steady_lights: { ...field(flag, 'Enable steady lights.'), optional: true, default: false },
      markings: { ...field(flag, 'Enable markings.'), optional: true, default: false },
      fixed_grade: { ...field(flag, 'Enable fixed grade.'), optional: true, default: false },
      straight_streets: {
        ...field(flag, 'Enable straight streets.'),
        optional: true,
        default: false,
      },
      dense_sites: { ...field(flag, 'Enable dense sites.'), optional: true, default: false },
      skyline: { ...field(flag, 'Enable skyline.'), optional: true, default: false },
      paved_approaches: {
        ...field(flag, 'Enable paved approaches.'),
        optional: true,
        default: false,
      },
      street_furniture: {
        ...field(flag, 'Enable street furniture.'),
        optional: true,
        default: false,
      },
      terraces: { ...field(flag, 'Enable terraces.'), optional: true, default: false },
      gate_towers: { ...field(flag, 'Enable gate towers.'), optional: true, default: false },
      farmland: { ...field(flag, 'Enable farmland.'), optional: true, default: false },
      steps: { ...field(flag, 'Enable steps.'), optional: true, default: false },
      shoreline: { ...field(flag, 'Enable shoreline.'), optional: true, default: false },
    },
  },
  settlement_theme: {
    ...base,
    id: 'settlement_theme',
    doc: 'Planning inputs',
    example: sample(
      'settlement_theme',
      'tag = port; scale = Scale; windows = Panes; palette = timber_stone; crossings = Span; road = Path; plaza = stone; grade = 0.1; slope = 0.2; features = { sidewalks = true; }; plaza_trees = ' +
        treeExample +
        '; alley_trees = ' +
        treeExample +
        '; yard_trees = ' +
        treeExample +
        ';',
    ),
    fields: {
      tag: field({ kind: 'tag' }, 'Dressing and ambience query tag.'),
      palette: field(
        { kind: 'enum', values: WORLD_SETTLEMENT_PALETTES },
        'Default building palette.',
      ),
      vehicles: {
        ...field({ kind: 'list', of: ref, maxItems: 128 }, 'Vehicle designs in lane order.'),
        optional: true,
        default: [],
      },
      animals: {
        ...field({ kind: 'list', of: ref, maxItems: 128 }, 'Animal designs in selection order.'),
        optional: true,
        default: [],
      },
      flock: { ...field(ref, 'Model ID for a flock above the tallest roof.'), optional: true },
      resident_budget: {
        ...field(count, 'Maximum residents of this theme across the world.'),
        optional: true,
        default: 24,
      },
      population: {
        ...field({ kind: 'list', of: ref, maxItems: 128 }, 'Resident designs in selection order.'),
        optional: true,
        default: [],
      },
      crossings: field(ref, 'Ordered automatic bridge rules.'),
      windows: field(ref, 'Window materials, grid and lighting.'),
      scale: field(ref, 'Settlement tier limits.'),
      districts: {
        ...field(
          { kind: 'list', of: { kind: 'record', schema: 'settlement_district' }, maxItems: 32 },
          'Ordered districts for automatic buildings.',
        ),
        optional: true,
        default: [],
      },
      kit_set: { ...field(ref, 'Shared dressing theme.'), optional: true },
      dressing: {
        ...field(
          { kind: 'list', of: ref, maxItems: 256 },
          'Additional dressing kits in placement order.',
        ),
        optional: true,
        default: [],
      },
      fortified: { ...field(flag, 'Override tier fortification.'), optional: true },
      road: field(ref, 'Street profile.'),
      avenue: { ...field(ref, 'Main street profile, defaulting to road.'), optional: true },
      avenue_min: {
        ...field(metres, 'Select the avenue section by actual paved width instead of rank.'),
        optional: true,
      },
      plaza: field(surface, 'Plaza surface below pavers.'),
      grade: field(ratio, 'Maximum plot grade.'),
      slope: field(ratio, 'Maximum road slope.'),
      features: field({ kind: 'record', schema: 'settlement_features' }, 'Enabled capabilities.'),
      plaza_trees: density,
      alley_trees: density,
      yard_trees: density,
    },
  },
  settlement_defaults: {
    ...base,
    id: 'settlement_defaults',
    doc: 'Plan selection',
    example: sample(
      'settlement_defaults',
      'grid_palettes = [concrete_glass]; fortified_palettes = [masonry_slate]; compact = Small; general = Town; fortified = Keep; grid = City; boulevard = City; boulevards = [concrete];',
    ),
    fields: {
      grid_palettes: field(palettes, 'Explicit palettes selecting the grid theme on any plan.'),
      fortified_palettes: field(palettes, 'Palettes selecting the citadel theme when fortified.'),
      compact: field(ref, 'Small settlement.'),
      general: field(ref, 'General settlement.'),
      fortified: field(ref, 'Citadel plan.'),
      grid: field(ref, 'Open grid plan.'),
      boulevard: field(ref, 'Boulevard construction.'),
      boulevards: field(
        { kind: 'list', of: surface, maxItems: 32 },
        'Surfaces using the boulevard approach.',
      ),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
