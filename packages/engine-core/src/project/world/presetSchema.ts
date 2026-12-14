import type { RegisteredSchema, FieldType } from '@ashfox/internal-contracts';
import { WATER_FOAM_STYLES } from '../../../../library/sdk/spec/water';
import { LOOK_ANCHOR_STAGES } from '../../../../library/sdk/spec/look';
import {
  CAMERA_FOCUS_MODES,
  CAMERA_EXPOSURE_MODES,
  CAMERA_METERING_MODES,
} from '../../../../library/sdk/spec/camera';
const field = <const T extends FieldType>(type: T, doc: string) =>
  ({ type, optional: false, doc }) as const;
const numberField = (doc: string) => field({ kind: 'number', unit: 'ratio' }, doc);
export const presetSchemas = {
  camera_preset: {
    id: 'camera_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Resolved camera preset inputs.',
    example: `ashfox 1 module sample { export design Example : camera_preset {
    fov = 46;
    aperture = 16;
    focus = auto_center;
    distance = 20;
    max_coc_px = 0;
    exposure_mode = auto;
    ev_compensation = 0;
    min_ev = -4;
    max_ev = 4;
    brighten_ev_per_sec = 2;
    darken_ev_per_sec = 1;
    metering = center_weighted;
  } }`,
    fields: {
      fov: numberField('Fov.'),
      aperture: numberField('Aperture.'),
      focus: field({ kind: 'enum', values: CAMERA_FOCUS_MODES }, 'Focus.'),
      distance: numberField('Distance.'),
      max_coc_px: numberField('Max coc px.'),
      exposure_mode: field({ kind: 'enum', values: CAMERA_EXPOSURE_MODES }, 'Exposure mode.'),
      ev_compensation: numberField('Ev compensation.'),
      min_ev: numberField('Min ev.'),
      max_ev: numberField('Max ev.'),
      brighten_ev_per_sec: numberField('Brighten ev per sec.'),
      darken_ev_per_sec: numberField('Darken ev per sec.'),
      metering: field({ kind: 'enum', values: CAMERA_METERING_MODES }, 'Metering.'),
    },
  },
  look_preset: {
    id: 'look_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Resolved look preset inputs.',
    example: `ashfox 1 module sample { export design Example : look_preset {
    zenith = #3f78c8;
    horizon = #cfe4f7;
    sun_halo = #fff0c8;
    horizon_glow = 0.12;
    alpenglow = 0.25;
    mie_halo = 0.34;
    sun_key_r = 1.12;
    sun_key_g = 1.02;
    sun_key_b = 0.86;
    sun_elevation = 48deg;
    sun_azimuth = 210deg;
    sky_bounce_r = 0.4;
    sky_bounce_g = 0.4;
    sky_bounce_b = 0.4;
    ground_bounce = #7a8a52;
    ambient_r = 0.86;
    ambient_g = 0.9;
    ambient_b = 0.98;
    fog_color = #cfe4f7;
    fog_density = 0.0012;
    fog_warm_mix = 0.02;
    fog_height_falloff = 0.01;
    cloud_altitude = 220;
    cloud_coverage = 0.32;
    exposure_ev = 0;
    grade_warm = #ffffff;
    grade_cool = #ffffff;
    grade_contrast = 1;
    grade_saturation = 1;
    bloom_threshold = 0.88;
    bloom_intensity = 0.25;
    block_light = #ffc27a;
    night_emissive_gain = 0.8;
    anchor_stage = noon;
  } }`,
    fields: {
      implicit: {
        type: { kind: 'bool' },
        optional: true,
        default: false,
        doc: 'Select this standard record when look is omitted.',
      },
      zenith: field({ kind: 'color' }, 'Zenith.'),
      horizon: field({ kind: 'color' }, 'Horizon.'),
      sun_halo: field({ kind: 'color' }, 'Sun halo.'),
      horizon_glow: numberField('Horizon glow.'),
      alpenglow: numberField('Alpenglow.'),
      mie_halo: numberField('Mie halo.'),
      sun_key_r: numberField('Sun key r.'),
      sun_key_g: numberField('Sun key g.'),
      sun_key_b: numberField('Sun key b.'),
      sun_elevation: field({ kind: 'number', unit: 'degree' }, 'Sun elevation.'),
      sun_azimuth: field({ kind: 'number', unit: 'degree' }, 'Sun azimuth.'),
      sky_bounce_r: numberField('Sky bounce r.'),
      sky_bounce_g: numberField('Sky bounce g.'),
      sky_bounce_b: numberField('Sky bounce b.'),
      ground_bounce: field({ kind: 'color' }, 'Ground bounce.'),
      ambient_r: numberField('Ambient r.'),
      ambient_g: numberField('Ambient g.'),
      ambient_b: numberField('Ambient b.'),
      fog_color: field({ kind: 'color' }, 'Fog color.'),
      fog_density: field({ kind: 'number', unit: 'ratio', min: 0 }, 'Fog density.'),
      fog_warm_mix: numberField('Fog warm mix.'),
      fog_height_falloff: field({ kind: 'number', unit: 'ratio', min: 0 }, 'Fog height falloff.'),
      cloud_altitude: field(
        { kind: 'number', unit: 'none', integer: true, min: 0 },
        'Cloud altitude.',
      ),
      cloud_coverage: field({ kind: 'number', unit: 'ratio', min: 0, max: 1 }, 'Cloud coverage.'),
      exposure_ev: numberField('Exposure ev.'),
      grade_warm: field({ kind: 'color' }, 'Grade warm.'),
      grade_cool: field({ kind: 'color' }, 'Grade cool.'),
      grade_contrast: numberField('Grade contrast.'),
      grade_saturation: numberField('Grade saturation.'),
      bloom_threshold: numberField('Bloom threshold.'),
      bloom_intensity: numberField('Bloom intensity.'),
      block_light: field({ kind: 'color' }, 'Block light.'),
      night_emissive_gain: field({ kind: 'number', unit: 'ratio', min: 0 }, 'Night emissive gain.'),
      anchor_stage: field({ kind: 'enum', values: LOOK_ANCHOR_STAGES }, 'Anchor stage.'),
    },
  },
  water_preset: {
    id: 'water_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Resolved water preset inputs.',
    example: `ashfox 1 module sample { export design Example : water_preset {
    extinction_r = 0.46;
    extinction_g = 0.085;
    extinction_b = 0.045;
    scatter_r = 0.02;
    scatter_g = 0.032;
    scatter_b = 0.03;
    fresnel_f0 = 0.02;
    fresnel_max = 0.96;
    min_surface_alpha = 0.06;
    ggx_roughness = 0.04;
    toksvig_dist_m = 38;
    toksvig_roughness_gain = 0.28;
    refraction_strength = 0.5;
    caustic_strength = 0.55;
    foam_style = rapids;
    foam_strength = 0.75;
    foam_band_width_m = 0.42;
    foam_persistence_s = 2.2;
    wave_scale = 0.85;
    choppiness = 0.45;
    flow_speed_scale = 1.35;
    clarity = 0.88;
  } }`,
    fields: {
      derive: {
        type: { kind: 'list', of: { kind: 'tag' }, maxItems: 128 },
        optional: true,
        default: [],
        doc: 'Standard selection keys in kind__biome_or_climate__setting form. Use any for wildcards.',
      },
      extinction_r: numberField('Extinction r.'),
      extinction_g: numberField('Extinction g.'),
      extinction_b: numberField('Extinction b.'),
      scatter_r: numberField('Scatter r.'),
      scatter_g: numberField('Scatter g.'),
      scatter_b: numberField('Scatter b.'),
      fresnel_f0: numberField('Fresnel f0.'),
      fresnel_max: numberField('Fresnel max.'),
      min_surface_alpha: numberField('Min surface alpha.'),
      ggx_roughness: numberField('Ggx roughness.'),
      toksvig_dist_m: numberField('Toksvig dist m.'),
      toksvig_roughness_gain: numberField('Toksvig roughness gain.'),
      refraction_strength: numberField('Refraction strength.'),
      caustic_strength: numberField('Caustic strength.'),
      foam_style: field({ kind: 'enum', values: WATER_FOAM_STYLES }, 'Foam style.'),
      foam_strength: numberField('Foam strength.'),
      foam_band_width_m: numberField('Foam band width m.'),
      foam_persistence_s: numberField('Foam persistence s.'),
      wave_scale: numberField('Wave scale.'),
      choppiness: numberField('Choppiness.'),
      flow_speed_scale: numberField('Flow speed scale.'),
      clarity: numberField('Clarity.'),
      shore_extinction_r: { ...numberField('Shore extinction r.'), optional: true },
      shore_extinction_g: { ...numberField('Shore extinction g.'), optional: true },
      shore_extinction_b: { ...numberField('Shore extinction b.'), optional: true },
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
