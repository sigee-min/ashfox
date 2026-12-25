import { blockSchema } from '@ashfox/internal-contracts';
const placement = ['at', 'offset', 'facing'];
export const WORLD_CAVE_LIGHTINGS = ['torch', 'lantern', 'crystal', 'strip', 'none'] as const;
export const towerModules = ['podium', 'shaft', 'crown'] as const;
export const groundCoverForm = 'pad';
export const floraForms = ['cross', 'blades', 'card_cluster', 'rosette', groundCoverForm] as const;
export const worldFields = {
  terrain: {
    children: ['erosion', 'hydrology'],
    schema: blockSchema(
      'terrain',
      [],
      [
        'size',
        'chunk_size',
        'streaming',
        'sea_level',
        'ocean_floor',
        'seed',
        'chunk_quads',
        'edge',
      ],
    ),
  },
  erosion: blockSchema('erosion', [], ['hydraulic', 'thermal']),
  hydrology: blockSchema('hydrology', [], ['rivers', 'lakes']),
  boulevard: blockSchema(
    'boulevard',
    [],
    [
      'from',
      'to',
      'lanes',
      'lane_width',
      'median',
      'median_width',
      'sidewalk_width',
      'tree_pitch',
      'crossings',
      'frontage_setback',
    ],
  ),
  cluster: blockSchema('cluster', [], ['radius', 'count', 'spacing']),
  cave: blockSchema(
    'cave',
    [],
    [
      'profile',
      'entrance',
      'exit',
      'path',
      'radius',
      'height',
      'connect_roads',
      'water_level',
      'lighting',
    ],
  ),
  chamber: blockSchema('chamber', [], ['at', 'size', 'skylight', 'pillars']),
  branch: blockSchema('branch', [], ['from', 'exit', 'path', 'radius', 'height']),
  bridge: blockSchema('bridge', [], ['on', 'at', 'span', 'width', 'style']),
  poi: blockSchema(
    'poi',
    [],
    ['asset', 'at', 'facing', 'scale', 'foundation_rule', 'entry_anchor', 'clearance'],
  ),
  region: blockSchema(
    'region',
    [],
    [
      'landform',
      'at',
      'radius',
      'elevation',
      'climate',
      'blend',
      'coastal_plain',
      'coast_warp',
      'ruggedness',
    ],
  ),
  settlement: {
    children: ['flatten', 'buildings'],
    schema: blockSchema(
      'settlement',
      [],
      [
        'at',
        'radius',
        'safe_zone',
        'plan',
        'center',
        'dressing',
        'tier',
        'fortified',
        'theme',
        'palette',
        'districts',
        'infill',
        'vista_target',
        'subdivision',
        'axis_weights',
        'spacing',
        'setbacks',
        'parcel_area',
        'frontage_bounds',
        'uses',
        'contour_bias',
      ],
    ),
  },
  flatten: blockSchema(
    'flatten',
    [],
    [
      'elevation',
      'noise_damp',
      'smooth_radius',
      'falloff_radius',
      'retaining_threshold',
      'edge_blend',
    ],
  ),
  road: blockSchema(
    'road',
    [],
    [
      'from',
      'through',
      'to',
      'width',
      'max_slope',
      'surface',
      'contour_bias',
      'grade_mode',
      'edge_blend',
      'clearance_mask',
      'noise_damp',
      'smooth_radius',
      'falloff_radius',
      'retaining_threshold',
    ],
  ),
  route: blockSchema(
    'route',
    [],
    [
      'kind',
      'from',
      'through',
      'to',
      'width',
      'max_slope',
      'surface',
      'contour_bias',
      'grade_mode',
      'edge_blend',
      'clearance_mask',
      'noise_damp',
      'smooth_radius',
      'falloff_radius',
      'retaining_threshold',
    ],
  ),
  flora: blockSchema('flora', [], ['query', 'asset', 'density', 'habitat']),
  trees: blockSchema('trees', [], ['query']),
  natural: blockSchema('natural', [], ['query']),
  scatter: {
    children: ['cluster'],
    schema: blockSchema(
      'scatter',
      [],
      [
        'asset',
        'query',
        'along',
        'spacing',
        'biome',
        'climate',
        'density',
        'min_spacing',
        'avoid',
        'scale',
        'seed',
        'corridor_band',
        'coast_band',
        'slope_range',
        'elevation_range',
        'along_edge',
        'inset',
        'poisson_spacing',
        'exclude_mask',
      ],
    ),
  },
  landmark: blockSchema('landmark', [], ['kind', 'at', 'elevation', 'visibility_from']),
  zone: {
    children: ['encounter'],
    schema: blockSchema('zone', [], ['kind', 'bounds', 'danger', 'patrol_routes']),
  },
  encounter: blockSchema('encounter', [], ['cooldown', 'max_active']),
  entry: blockSchema('entry', [], ['weight', 'count', 'time', 'crowd']),
  streetwall: blockSchema('streetwall', [], ['podiums', 'variants', 'crown', 'floors', 'gap']),
  building: blockSchema(
    'building',
    [],
    [...placement, 'query', 'alternatives', 'foundation_rule', 'entry_anchor', 'clearance'],
  ),
  tower: blockSchema(
    'tower',
    [],
    [...towerModules, 'floors', ...placement, 'foundation_rule', 'entry_anchor', 'clearance'],
  ),
  water: blockSchema(
    'water',
    [],
    [
      'preset',
      'clarity',
      'refraction_strength',
      'caustic_strength',
      'foam_style',
      'foam_strength',
      'foam_band_width_m',
      'foam_persistence_s',
      'wave_length_m',
      'wave_amplitude_m',
      'wave_steepness',
      'ripple_slope',
      'flow_speed_m_s',
      'ggx_roughness',
      'min_surface_alpha',
    ],
  ),
};

export const districtRoles = {
  high: 'citadel_acropolis',
  plaza: 'civic_plaza',
  market: 'market_ward',
  residential: 'artisan_residential',
  shore: 'shoreline',
  homestead: 'rural_homestead',
  fields: 'outskirts_farmland',
} as const;
export const WORLD_DISTRICTS = Object.values(districtRoles).map((role) => ({
  name: role === districtRoles.shore ? ('harbor_quay' as const) : role,
  role,
}));
export const gateAssembly = 'gatehouse';
export const plantedYards: ReadonlySet<string> = new Set(['cottage', 'farm', 'civic']);
export const YARD_KITS = ['cottage', 'shopfront', 'forge', 'inn', 'farm', 'civic', 'none'] as const;
export const streetZone = 'street';
export const forestTier = 'forest';
export const treeTiers = [forestTier, 'courtyard', streetZone] as const;
// Unqualified *_tree references are reserved for tree imports.
export const isTreeReference = (asset: string) => asset.endsWith('_tree');
export const dressingZones = [
  'yard',
  'wall_base',
  streetZone,
  'overhead',
  'enclosure',
  'kerb',
  'field',
  'roof',
  'plaza',
] as const;

export const WORLD_SETTLEMENT_PALETTES = [
  'timber_stone',
  'masonry_slate',
  'stucco_tile',
  'concrete_glass',
  'modular_alloy',
] as const;
export const WORLD_VILLAGE_CENTERS = [
  'well',
  'fountain',
  'hearth',
  'market_square',
  'none',
] as const;

export interface TerrainDimensions {
  readonly size: number;
  readonly chunkSize: number;
  readonly chunkQuads: number;
  readonly seaLevel: number;
  readonly oceanFloor: number;
}

export interface SettlementSite {
  readonly name: string;
  readonly at: readonly [number, number];
  readonly radius: number;
  readonly safeZone: number;
}
