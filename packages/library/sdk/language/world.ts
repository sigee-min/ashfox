import { blockSchema } from '@ashfox/internal-contracts';
const placement = ['at', 'offset', 'facing'];
export const towerModules = ['podium', 'shaft', 'crown'] as const;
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
  poi: blockSchema('poi', [], ['asset', 'at', 'facing', 'scale']),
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
        'palette',
        'districts',
        'infill',
        'vista_target',
      ],
    ),
  },
  flatten: blockSchema('flatten', [], ['blend', 'elevation']),
  road: blockSchema('road', [], ['from', 'through', 'to', 'width', 'max_slope', 'surface']),
  route: blockSchema(
    'route',
    [],
    ['kind', 'from', 'through', 'to', 'width', 'max_slope', 'surface'],
  ),
  scatter: {
    children: ['cluster'],
    schema: blockSchema(
      'scatter',
      [],
      ['asset', 'biome', 'climate', 'density', 'min_spacing', 'avoid', 'scale', 'seed'],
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
  building: blockSchema('building', [], [...placement, 'query', 'alternatives']),
  tower: blockSchema('tower', [], [...towerModules, 'floors', ...placement]),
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
      'wave_scale',
      'choppiness',
      'flow_speed_scale',
      'ggx_roughness',
      'min_surface_alpha',
    ],
  ),
};

const district = <T extends string>(name: T) => ({ name, role: name }) as const;

export const WORLD_DISTRICTS = [
  district('citadel_acropolis'),
  district('civic_plaza'),
  district('market_ward'),
  district('artisan_residential'),
  { name: 'harbor_quay', role: 'shoreline' },
  district('rural_homestead'),
  district('outskirts_farmland'),
] as const;

export const YARD_KITS = ['cottage', 'shopfront', 'forge', 'inn', 'farm', 'civic', 'none'] as const;
