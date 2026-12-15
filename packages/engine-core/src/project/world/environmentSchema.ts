import type { RegisteredSchema, FieldType } from '@ashfox/internal-contracts';
import {
  AMBIENT_BLEND_MODES,
  AMBIENT_SPRITE_SHAPES,
  AMBIENT_STAGE_BITS,
} from '../../../../library/sdk/spec/ambient';
import { WORLD_PRECIP_KINDS } from '../../../../library/sdk/spec/wetness';
const required = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: false, doc }) as const;
const numberField = (doc: string, min = 0, max?: number) =>
  required({ kind: 'number', unit: 'none', min, ...(max === undefined ? {} : { max }) }, doc);
const flag = (doc: string) =>
  ({ type: { kind: 'bool' }, optional: true, default: false, doc }) as const;
const effect = (doc: string) => ({ type: { kind: 'tag' }, optional: true, doc }) as const;
const design = (doc: string) => required({ kind: 'asset' }, doc);
const labels = (doc: string) => required({ kind: 'list', of: { kind: 'tag' }, maxItems: 128 }, doc);
const placements = {
  props: design('Local design with point attachments.'),
  structures: design('Local design with building attachments.'),
  areas: design('Local design with regional attachments.'),
};
const selector = required({ kind: 'record', schema: 'asset_query' }, 'Building tag query.');
export const environmentSchemas = {
  building_sound: {
    id: 'building_sound',
    since: 1,
    kinds: ['module'],
    doc: 'Attach a sound to matching buildings.',
    example:
      'ashfox 1 module layout { export design Bell : building_sound { query = { all = [tower]; }; preset = bells; } }',
    fields: {
      query: selector,
      preset: required({ kind: 'tag' }, 'Sound preset label.'),
      exclusive: flag('Suppress light sounds.'),
    },
  },
  sound_layout: {
    id: 'sound_layout',
    since: 1,
    kinds: ['module'],
    doc: 'Sound attachment sources and settlement geometry.',
    example:
      'ashfox 1 module layout { export design Sound : sound_layout { props = Objects; structures = Buildings; areas = Regions; water = Streams; plazas = [stall]; broad = [urban]; buildings = []; } }',
    fields: {
      ...placements,
      water: design('Local design with water attachments.'),
      plazas: labels('Props marking a plaza.'),
      broad: labels('Settlement regimes covering the full district.'),
      buildings: required(
        { kind: 'list', of: { kind: 'record', schema: 'building_sound' }, maxItems: 128 },
        'First matching building sound.',
      ),
    },
  },
  particle_layout: {
    id: 'particle_layout',
    since: 1,
    kinds: ['module'],
    doc: 'Emitter attachment sources, terrain regions and structures.',
    example:
      'ashfox 1 module layout { export design Particles : particle_layout { props = Objects; structures = Buildings; areas = Regions; terrain = [[plain,grass]]; dry = [grass]; flowers = [tree]; light = flame; boosted = { any = [mill]; }; rate = 1.2; } }',
    fields: {
      ...placements,
      terrain: required(
        { kind: 'list', of: { kind: 'list', of: { kind: 'tag' }, maxItems: 2 }, maxItems: 128 },
        'Pairs of biome and area tags.',
      ),
      dry: labels('Area tags restricted to dry ground.'),
      flowers: labels('Assets that emit petals.'),
      light: required({ kind: 'tag' }, 'Light type that produces smoke.'),
      boosted: selector,
      rate: numberField('Multiplier for increased smoke.', Number.MIN_VALUE),
    },
  },
  ambient_effect: {
    id: 'ambient_effect',
    since: 1,
    kinds: ['module'],
    doc: 'Ambient particle effect and its active time stages.',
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
      initial_speed: {
        type: { kind: 'number', unit: 'none' },
        optional: true,
        default: 0,
        doc: 'Initial vertical velocity in metres per second.',
      },
      spread: { ...numberField('Horizontal spread speed.'), optional: true, default: 0 },
      condition: effect('Weather condition for local emitters.'),
      height: numberField('Height of the emission band in metres.'),
      surface: flag('Emit at the terrain surface.'),
      spawn_rate: numberField('Particles per second.', Number.MIN_VALUE),
      lifetime: numberField('Particle lifetime in seconds.', Number.MIN_VALUE),
      size_start: numberField('Initial size.'),
      size_end: numberField('Final size.'),
      color_start: required({ kind: 'color' }, 'Initial colour.'),
      color_end: required({ kind: 'color' }, 'Final colour.'),
      alpha_start: numberField('Initial opacity.', 0, 1),
      alpha_end: numberField('Final opacity.', 0, 1),
      blend: required({ kind: 'enum', values: AMBIENT_BLEND_MODES }, 'Blend mode.'),
      buoyancy: required({ kind: 'number', unit: 'none' }, 'Vertical acceleration.'),
      drag: numberField('Drag.'),
      wind_coupling: numberField('Wind response.'),
      curl_strength: numberField('Turbulence.'),
      lit: required({ kind: 'bool' }, 'Receive scene lighting.'),
      emissive_gain: numberField('Emissive gain.'),
      soft_fade: numberField('Soft depth range.'),
      stages: required(
        {
          kind: 'list',
          of: { kind: 'enum', values: Object.keys(AMBIENT_STAGE_BITS).filter((s) => s !== 'all') },
          maxItems: 4,
        },
        'Active time stages.',
      ),
      sprite: required({ kind: 'enum', values: AMBIENT_SPRITE_SHAPES }, 'Particle shape.'),
      requires_radius: flag('Use a point source with a radius.'),
      attach_light: flag('Use the light at the attachment.'),
    },
  },
  weather_preset: {
    id: 'weather_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Weather and precipitation response for matching climates.',
    example:
      'ashfox 1 module example { export design Example : weather_preset { label = still; climates = [temperate]; fog = 1; wind = 0; cloud = 0; precipitation = none; intensity = 0; wetness = 0; } }',
    fields: {
      tags: {
        type: { kind: 'list', of: { kind: 'tag' }, maxItems: 128 },
        optional: true,
        default: [],
        doc: 'Weather selection tags.',
      },
      label: required({ kind: 'tag' }, 'Profile label.'),
      climates: required(
        {
          kind: 'list',
          of: { kind: 'tag' },
          maxItems: 128,
        },
        'Applicable climates.',
      ),
      fog: numberField('Fog multiplier.'),
      wind: numberField('Wind speed.'),
      cloud: numberField('Cloud cover.', 0, 1),
      precipitation: required(
        { kind: 'enum', values: WORLD_PRECIP_KINDS },
        'Particle simulation mode.',
      ),
      intensity: numberField('Precipitation intensity.', 0, 1),
      wetness: numberField('Liquid wetting target.', 0, 1),
      effect: effect('Precipitation effect.'),
      impact: effect('Impact effect.'),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
