import type { RegisteredSchema } from '@ashfox/internal-contracts';
import { WATER_BODY_KINDS, WATER_FOAM_STYLES } from '../../../../library/sdk/spec/water';
import { MAX_TIME_KEYS } from '../../../../library/sdk/spec/timeStages';
import { CAMERA_FOCUS_MODES } from '../../../../library/sdk/spec/camera';
import { DEFAULT_POST_FILM_GRADE, POST_FILM_GRADE_LIMITS } from '../../../../library/sdk/spec/post';
import {
  T_COLOR,
  T_ASSET,
  T_STR,
  T_TAG,
  T_BOOL,
  T_VEC3,
  T_RATIO,
  rec,
  modSchema,
  def,
  enm,
  flag,
  lst,
  num,
  opt,
  req,
} from '../program/syntax/schemaDsl';

const ratio = num(undefined, undefined, 'ratio');
const deg = num(undefined, undefined, 'degree');
const rf = (doc: string) => req(ratio, doc);

export const captureSchema = {
  id: 'Capture',
  doc: 'Studio capture in the look provider.',
  since: 1,
  fields: {
    vfx: req(T_STR, 'Effect look.'),
    twilight: req(T_STR, 'Exterior twilight look.'),
    twilight_tint: req(T_COLOR, 'Twilight stage tint.'),
    ground: req(T_STR, 'Structure ground tile.'),
    tree_ground: req(T_STR, 'Tree ground tile.'),
    soil: req(T_STR, 'Middle layer tile.'),
    stone: req(T_STR, 'Foundation tile.'),
    apron: req(T_STR, 'Entry paving tile.'),
    verge: req(T_STR, 'Entry verge tile.'),
  },
} as const;

const planetExample =
  'radius_km = 3400; atmosphere_radius_km = 3470; rayleigh_per_km = (0.028, 0.013, 0.006); rayleigh_height_km = 8; mie_scattering_per_km = 0.003; mie_absorption_per_km = 0.001; mie_height_km = 1.2; ozone_absorption_per_km = (0, 0, 0); ozone_peak_km = 25; ozone_half_width_km = 15; sun_rgb = (1, 1, 1); sky_rgb = (1.3, 0.98, 0.6); moon_rgb = (1, 1, 1); night_zenith = (0.046, 0.021, 0.012); night_horizon = (0.078, 0.045, 0.023); moon_elevation_deg = 22; twilight_deg = 5; storm_attenuation = 0.8; sun_radius_rad = 0.007; refraction_rad = 0.004;';
const timeExample =
  'id = noon; duration = 21600s; interpolation = linear; emission = 0; daylight = true; elevation = 48deg; azimuth = 210deg; zenith = #3560a3; horizon = #d8e2ec; fog_color = #d8e2ec; fog_density = 0.0024; ambient = (0.88, 0.91, 0.96); weather_tint = (1, 1, 1); particle_tint = (1, 1, 1); sun_key = (1, 1.01, 1.04); sky_bounce = (0.36, 0.4, 0.46); ground_bounce = #7d8078; sun_lux = 1; moon_lux = 1; sky_cd_m2 = 1; ev100 = 1; min_ev100 = 1; max_ev100 = 1;';
export const presetSchemas = {
  planet_profile: modSchema(
    'planet_profile',
    'Spherical atmosphere and solar disc',
    planetExample,
    {
      radius_km: req(num(0), 'Surface radius in km.'),
      atmosphere_radius_km: req(num(0), 'Outer radius in km, above the surface.'),
      rayleigh_per_km: req(T_VEC3, 'Rayleigh RGB scattering per km.'),
      rayleigh_height_km: req(num(0), 'Rayleigh scale height in km.'),
      mie_scattering_per_km: req(num(0), 'Aerosol scattering per km.'),
      mie_absorption_per_km: req(num(0), 'Aerosol absorption per km.'),
      mie_height_km: req(num(0), 'Aerosol scale height in km.'),
      ozone_absorption_per_km: req(T_VEC3, 'Ozone RGB absorption per km.'),
      ozone_peak_km: req(num(0), 'Altitude of peak ozone density in km.'),
      ozone_half_width_km: req(num(0), 'Half-width of triangular ozone layer in km.'),
      sun_rgb: req(T_VEC3, 'Direct sun chromaticity at the reference elevation.'),
      sky_rgb: req(T_VEC3, 'Daylight sky fill chromaticity.'),
      moon_rgb: req(T_VEC3, 'Moonlight chromaticity.'),
      night_zenith: req(T_VEC3, 'Night zenith tint in linear RGB.'),
      night_horizon: req(T_VEC3, 'Night horizon tint in linear RGB.'),
      moon_elevation_deg: req(num(0, 90), 'Lunar key elevation in degrees.'),
      twilight_deg: req(num(0, 90), 'Twilight half-width in degrees.'),
      storm_attenuation: req(T_RATIO, 'Fraction of direct light lost in a storm.'),
      sun_radius_rad: req(num(0), 'Solar angular radius in radians.'),
      refraction_rad: req(num(0), 'Horizon refraction in radians.'),
    },
  ),
  world_timeline: modSchema(
    'world_timeline',
    'Repeating time keys',
    `keys = [{ ${timeExample} }];`,
    { keys: req(lst(rec('time_key'), MAX_TIME_KEYS, 1), 'Ordered cyclic time keys.') },
  ),
  time_key: modSchema('time_key', 'Cyclic time key', timeExample, {
    id: req(T_TAG, 'Stable stage identifier.'),
    duration: req(num(0.001, 86400000, 'second'), 'Time to the next key in seconds.'),
    interpolation: req(enm(['linear', 'hold']), 'Progress within the half-open interval.'),
    emission: req(T_RATIO, 'Lamp and window emission.'),
    daylight: req(T_BOOL, 'Enable daylight schedules.'),
    elevation: req(num(-90, 90, 'degree'), 'Solar elevation.'),
    azimuth: req(num(0, 360, 'degree'), 'Solar azimuth.'),
    zenith: req(T_COLOR, 'Zenith.'),
    horizon: req(T_COLOR, 'Horizon.'),
    fog_color: req(T_COLOR, 'Fog.'),
    fog_density: req(num(0), 'Fog density.'),
    ambient: req(T_VEC3, 'Ambient RGB.'),
    weather_tint: req(T_VEC3, 'Weather RGB.'),
    particle_tint: req(T_VEC3, 'Particle RGB.'),
    sun_key: req(T_VEC3, 'Direct RGB.'),
    sky_bounce: req(T_VEC3, 'Sky bounce RGB.'),
    ground_bounce: req(T_COLOR, 'Ground bounce.'),
    sun_lux: req(num(0), 'Direct normal sun illuminance in lux.'),
    moon_lux: req(num(0), 'Moon illuminance in lux.'),
    sky_cd_m2: req(num(0), 'Mean sky luminance in cd/m² excluding discs.'),
    ev100: req(num(-8, 18), 'Reference EV100.'),
    min_ev100: req(num(-8, 18), 'Minimum adapted EV100.'),
    max_ev100: req(num(-8, 18), 'Maximum adapted EV100.'),
  }),
  camera_preset: {
    id: 'camera_preset',
    kinds: ['module'],
    since: 1,
    doc: 'View',
    example: `ashfox 1 module sample { export design Example : camera_preset {
    fov = 46;
    focus = auto_center;
    distance = 20;
    ev_compensation = 0;
  } }`,
    fields: {
      fov: rf('Fov.'),
      focus: req(enm(CAMERA_FOCUS_MODES), 'Focus.'),
      distance: rf('Distance.'),
      ev_compensation: rf('Ev compensation.'),
    },
  },
  look_preset: {
    id: 'look_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Look',
    example: `ashfox 1 module sample { export design Amber : planet_profile { ${planetExample} } export design Cycle : world_timeline { keys = [{ ${timeExample} }]; }
  export design Example : look_preset {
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
    fog_height_falloff = 0.01;
    cloud_altitude = 220;
    cloud_coverage = 0.32;
    exposure_ev = 0;
    grade_saturation = 1;
    grade_shadow_fade = 0;
    grade_highlight_fade = 0;
    grade_contrast = 1;
    planet = Amber; timeline = Cycle;
    block_light = #ffc27a;
    night_emissive_gain = 0.8;
    anchor_stage = noon;
  } }`,
    fields: {
      implicit: flag('Select this standard record when look is omitted.'),
      zenith: req(T_COLOR, 'Zenith.'),
      horizon: req(T_COLOR, 'Horizon.'),
      sun_halo: req(T_COLOR, 'Sun halo.'),
      horizon_glow: rf('Horizon glow.'),
      alpenglow: rf('Alpenglow.'),
      mie_halo: rf('Mie halo.'),
      sun_key_r: rf('Sun key r.'),
      sun_key_g: rf('Sun key g.'),
      sun_key_b: rf('Sun key b.'),
      sun_elevation: req(deg, 'Sun elevation.'),
      sun_azimuth: req(deg, 'Sun azimuth.'),
      sky_bounce_r: rf('Sky bounce r.'),
      sky_bounce_g: rf('Sky bounce g.'),
      sky_bounce_b: rf('Sky bounce b.'),
      ground_bounce: req(T_COLOR, 'Ground bounce.'),
      ambient_r: rf('Ambient r.'),
      ambient_g: rf('Ambient g.'),
      ambient_b: rf('Ambient b.'),
      fog_color: req(T_COLOR, 'Fog color.'),
      fog_density: req(num(0, undefined, 'ratio'), 'Fog density.'),
      fog_height_falloff: req(num(0, undefined, 'ratio'), 'Fog height falloff.'),
      cloud_altitude: req(num(0, undefined, 'none', true), 'Cloud altitude.'),
      cloud_coverage: req(num(0, 1, 'ratio'), 'Cloud coverage.'),
      cloud_density: def(num(0, undefined, 'ratio'), 1, 'Cloud optical density.'),
      cloud_contrast: def(num(0, undefined, 'ratio'), 1, 'Cloud luminance contrast.'),
      weather_rain: def(num(0, 1, 'ratio'), 0, 'Initial precipitation intensity.'),
      weather_wetness: def(num(0, 1, 'ratio'), 0, 'Initial surface wetness.'),
      weather_puddle_level: def(num(0, 1, 'ratio'), 0, 'Initial standing puddle level.'),
      weather_ripple_rate: def(
        num(0, undefined, 'ratio'),
        0,
        'Surface rain ripple frequency in Hz.',
      ),
      planet: req(T_ASSET, 'Local planet_profile design.'),
      timeline: req(T_ASSET, 'Local world_timeline design.'),
      exposure_ev: rf('Camera compensation in stops.'),
      grade_saturation: def(
        num(...POST_FILM_GRADE_LIMITS.saturation, 'ratio'),
        DEFAULT_POST_FILM_GRADE.saturation,
        'Display chroma multiplier in [0, 2].',
      ),
      grade_shadow_fade: def(
        num(...POST_FILM_GRADE_LIMITS.shadowFade, 'ratio'),
        DEFAULT_POST_FILM_GRADE.shadowFade,
        'Low-luminance chroma fade toward charcoal in [0, 1].',
      ),
      grade_highlight_fade: def(
        num(...POST_FILM_GRADE_LIMITS.highlightFade, 'ratio'),
        DEFAULT_POST_FILM_GRADE.highlightFade,
        'Bright-shoulder chroma neutralization in [0, 1].',
      ),
      grade_contrast: def(
        num(...POST_FILM_GRADE_LIMITS.contrast, 'ratio'),
        DEFAULT_POST_FILM_GRADE.contrast,
        'Black- and white-preserving midtone contrast in [0.5, 2].',
      ),
      block_light: req(T_COLOR, 'Block light.'),
      night_emissive_gain: req(num(0, undefined, 'ratio'), 'Night emissive gain.'),
      anchor_stage: req(T_TAG, 'Anchor stage.'),
    },
  },
  water_preset: {
    id: 'water_preset',
    kinds: ['module'],
    since: 1,
    doc: 'Water',
    example: `ashfox 1 module sample { export design Example : water_preset {
    extinction_r = 0.46;
    extinction_g = 0.085;
    extinction_b = 0.045;
    scatter_r = 0.02;
    scatter_g = 0.032;
    scatter_b = 0.03;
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
    wave_length_m = 13.5;
    wave_amplitude_m = 0.0272;
    wave_steepness = 0.54;
    ripple_slope = 0.071;
    flow_speed_m_s = 0.6075;
    foam_r = 0.88;
    foam_g = 0.94;
    foam_b = 0.98;
    god_rays = 0.35;
    clarity = 0.88;
  } }`,
    fields: {
      derive: def(
        lst(enm(WATER_BODY_KINDS), WATER_BODY_KINDS.length),
        [] as const,
        'Kinds of water body that take this preset when the world names none.',
      ),
      extinction_r: rf('Extinction r.'),
      extinction_g: rf('Extinction g.'),
      extinction_b: rf('Extinction b.'),
      scatter_r: rf('Scatter r.'),
      scatter_g: rf('Scatter g.'),
      scatter_b: rf('Scatter b.'),
      min_surface_alpha: rf('Min surface alpha.'),
      ggx_roughness: rf('Ggx roughness.'),
      toksvig_dist_m: rf('Toksvig dist m.'),
      toksvig_roughness_gain: rf('Toksvig roughness gain.'),
      refraction_strength: rf('Refraction strength.'),
      caustic_strength: rf('Caustic strength.'),
      foam_style: req(enm(WATER_FOAM_STYLES), 'Foam style.'),
      foam_strength: rf('Foam strength.'),
      foam_band_width_m: rf('Foam band width m.'),
      foam_persistence_s: rf('Foam persistence s.'),
      wave_length_m: req(num(0.1, 1000, 'ratio'), 'Length of the longest swell, metres.'),
      wave_amplitude_m: req(num(0, 3, 'ratio'), 'Height of the swells above still water, metres.'),
      wave_steepness: req(num(0, 1, 'ratio'), 'Steepness of the swells; 1 folds their crests.'),
      ripple_slope: req(num(0, 1, 'ratio'), 'Slope of the small ripples on the swell.'),
      flow_speed_m_s: req(num(0, 10, 'ratio'), 'Drift of the surface along the current, m/s.'),
      clarity: rf('Clarity.'),
      foam_r: rf('Foam colour, linear red.'),
      foam_g: rf('Foam colour, linear green.'),
      foam_b: rf('Foam colour, linear blue.'),
      god_rays: req(num(0, 2, 'ratio'), 'Strength of light shafts seen under water.'),
      shore_extinction_r: opt(ratio, 'Shore extinction r.'),
      shore_extinction_g: opt(ratio, 'Shore extinction g.'),
      shore_extinction_b: opt(ratio, 'Shore extinction b.'),
    },
  },
} as const satisfies Record<string, RegisteredSchema>;
