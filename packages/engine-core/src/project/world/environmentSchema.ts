import type { RegisteredSchema } from '@ashfox/internal-contracts';
import {
  AMBIENT_BLEND_MODES,
  AMBIENT_SPRITE_SHAPES,
  AMBIENT_STAGE_BITS,
} from '../../../../library/sdk/spec/ambient';
import { WORLD_PRECIP_KINDS } from '../../../../library/sdk/spec/wetness';
import {
  T_ASSET,
  T_BOOL,
  T_COLOR,
  T_NUM,
  T_POS,
  T_RATIO,
  T_TAG,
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

const nonNeg = num(0);
const labels = (doc: string) => req(lst(T_TAG, 128), doc);
const placements = {
  props: req(T_ASSET, 'Local design with point attachments.'),
  structures: req(T_ASSET, 'Local design with building attachments.'),
  areas: req(T_ASSET, 'Local design with regional attachments.'),
};
const selector = req(rec('asset_query'), 'Building tag query.');

export const environmentSchemas = {
  building_sound: modSchema(
    'building_sound',
    'Building audio',
    'query = { all = [tower]; }; preset = bells;',
    {
      query: selector,
      preset: req(T_TAG, 'Sound preset label.'),
      exclusive: flag('Suppress light sounds.'),
    },
    { mod: 'layout', name: 'Bell' },
  ),
  sound_layout: modSchema(
    'sound_layout',
    'Audio anchors',
    'props = Objects; structures = Buildings; areas = Regions; water = Streams; plazas = [stall]; broad = [urban]; buildings = [];',
    {
      ...placements,
      water: req(T_ASSET, 'Local design with water attachments.'),
      plazas: labels('Props marking a plaza.'),
      broad: labels('Settlement regimes covering the full district.'),
      buildings: req(lst(rec('building_sound'), 128), 'First matching building sound.'),
    },
    { mod: 'layout', name: 'Sound' },
  ),
  particle_layout: modSchema(
    'particle_layout',
    'Emitter anchors',
    'props = Objects; structures = Buildings; areas = Regions; terrain = [[plain,grass]]; dry = [grass]; flowers = [tree]; light = flame; boosted = { any = [mill]; }; rate = 1.2;',
    {
      ...placements,
      terrain: req(lst(lst(T_TAG, 2), 128), 'Pairs of biome and area tags.'),
      dry: labels('Area tags restricted to dry ground.'),
      flowers: labels('Assets that emit petals.'),
      light: req(T_TAG, 'Light type that produces smoke.'),
      boosted: selector,
      rate: req(T_POS, 'Multiplier for increased smoke.'),
    },
    { mod: 'layout', name: 'Particles' },
  ),
  ambient_effect: {
    id: 'ambient_effect',
    since: 1,
    kinds: ['module'],
    doc: 'Timed particles',
    example: `ashfox 1 module example { export design Example : ambient_effect {
    height = 1;
    spawn_rate = 14;
    lifetime = 0.75;
    size_start = 0.24;
    size_end = 0.08;
    color_start = #fff0b8;
    color_end = #e85214;
    alpha_start = 0.9;
    alpha_end = 0;
    blend = additive;
    buoyancy = 1.6;
    drag = 0.4;
    wind_coupling = 0.2;
    curl_strength = 0.35;
    lit = false;
    emissive_gain = 1.8;
    soft_fade = 0.25;
    stages = [day,dusk,night];
    sprite = puff;
    attach_light = true;
  } }`,
    fields: {
      initial_speed: def(T_NUM, 0, 'Initial vertical velocity in metres per second.'),
      spread: def(nonNeg, 0, 'Horizontal spread speed.'),
      condition: opt(T_TAG, 'Weather condition for local emitters.'),
      height: req(nonNeg, 'Height of the emission band in metres.'),
      surface: flag('Emit at the terrain surface.'),
      spawn_rate: req(T_POS, 'Particles per second.'),
      lifetime: req(T_POS, 'Particle lifetime in seconds.'),
      size_start: req(nonNeg, 'Initial size.'),
      size_end: req(nonNeg, 'Final size.'),
      color_start: req(T_COLOR, 'Initial colour.'),
      color_end: req(T_COLOR, 'Final colour.'),
      alpha_start: req(T_RATIO, 'Initial opacity.'),
      alpha_end: req(T_RATIO, 'Final opacity.'),
      blend: req(enm(AMBIENT_BLEND_MODES), 'Blend mode.'),
      buoyancy: req(T_NUM, 'Vertical acceleration.'),
      drag: req(nonNeg, 'Drag.'),
      wind_coupling: req(nonNeg, 'Wind response.'),
      curl_strength: req(nonNeg, 'Turbulence.'),
      lit: req(T_BOOL, 'Receive scene lighting.'),
      emissive_gain: req(nonNeg, 'Emissive gain.'),
      soft_fade: req(nonNeg, 'Soft depth range.'),
      stages: req(
        lst(enm(Object.keys(AMBIENT_STAGE_BITS).filter((s) => s !== 'all')), 4),
        'Active time stages.',
      ),
      sprite: req(enm(AMBIENT_SPRITE_SHAPES), 'Particle shape.'),
      requires_radius: flag('Use a point source with a radius.'),
      attach_light: flag('Use the light at the attachment.'),
    },
  },
  weather_preset: modSchema(
    'weather_preset',
    'Climate response',
    'label = still; climates = [mild]; fog = 1; wind = 0; cloud = 0; precipitation = none; intensity = 0; wetness = 0;',
    {
      tags: def(lst(T_TAG, 128), [] as const, 'Weather selection tags.'),
      label: req(T_TAG, 'Profile label.'),
      climates: labels('Applicable climates.'),
      fog: req(nonNeg, 'Fog multiplier.'),
      wind: req(nonNeg, 'Wind speed.'),
      cloud: req(T_RATIO, 'Cloud cover.'),
      precipitation: req(enm(WORLD_PRECIP_KINDS), 'Particle simulation mode.'),
      intensity: req(T_RATIO, 'Precipitation intensity.'),
      wetness: req(T_RATIO, 'Liquid wetting target.'),
      puddle_level: opt(T_RATIO, 'Standing puddle level target in [0, 1].'),
      ripple_rate: opt(nonNeg, 'Surface rain ripple frequency in Hz.'),
      effect: opt(T_TAG, 'Precipitation effect.'),
      impact: opt(T_TAG, 'Impact effect.'),
    },
  ),
} as const satisfies Record<string, RegisteredSchema>;
