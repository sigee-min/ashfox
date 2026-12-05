import { WORLD_ATMO_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_ATMO_TUNING;
const f = formatShaderFloat;

/**
 * Godot 4 sky shader (`ashfox_world_sky.gdshader`) implementing parity with Three.js & Unity:
 * Rayleigh zenith-to-horizon gradient, luminous horizon haze, Henyey-Greenstein Mie
 * solar halo + disc, and multi-layered sunlit cumulus clouds.
 */
export const GD_WORLD_SKY_SHADER = `shader_type sky;

uniform vec3 zenith_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 haze_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 ground_color : source_color = vec3(0.28, 0.34, 0.42);
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform float cloud_cover : hint_range(0.0, 1.0) = ${T.cloudCoverage.toFixed(2)};
uniform float sky_time = 0.0;

float hash21(vec2 p) {
\treturn fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

float noise2d(vec2 p) {
\tvec2 i = floor(p);
\tvec2 f = fract(p);
\tvec2 u = f * f * (3.0 - 2.0 * f);
\treturn mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}

float fbm(vec2 p) {
\tfloat v = 0.0;
\tfloat a = 0.5;
\tfor (int i = 0; i < 5; i++) {
\t\tv += a * noise2d(p);
\t\tp = p * 2.03 + vec2(11.7, 7.3);
\t\ta *= 0.5;
\t}
\treturn v;
}

float hg_phase(float cos_theta, float g) {
\tfloat g2 = g * g;
\treturn (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cos_theta, 0.001), 1.5));
}

float cumulus_density(vec2 uv) {
\tvec2 warp = vec2(fbm(uv * 0.65), fbm(uv * 0.65 + vec2(5.2, 1.3))) * 0.32;
\tfloat d = fbm(uv + warp);
\tfloat puff = fbm((uv + warp) * 2.35 + vec2(2.7, 4.1));
\treturn d * 0.72 + puff * 0.28;
}

void sky() {
\tvec3 dir = normalize(EYEDIR);
\tfloat h = dir.y;
\tfloat up = clamp(h, 0.0, 1.0);

\tvec3 col = mix(horizon_color, zenith_color, 1.0 - exp(-up * ${f(T.rayleighZenithPower)}));
\tcol = mix(col, haze_color, exp(-up * ${f(T.horizonHazeFalloff)}) * ${f(T.horizonHazeStrength)});
\tcol = mix(col, mix(haze_color, ground_color, 0.45), smoothstep(0.0, -0.18, h));

\tvec3 sdir = normalize(sun_dir);
\tfloat sd_raw = clamp(dot(dir, sdir), -1.0, 1.0);
\tfloat sd = max(sd_raw, 0.0);
\tfloat mie = hg_phase(sd_raw, ${f(T.mieAnisotropy)});
\tcol += sun_color * (mie * ${f(T.mieGlowStrength)} + pow(sd, ${f(T.sunHaloWidePower)}) * ${f(T.sunHaloWideGain)} + pow(sd, ${f(T.sunHaloCorePower)}) * ${f(T.sunHaloCoreGain)});

\tif (h > 0.0 && cloud_cover > 0.0) {
\t\tvec2 base_uv = dir.xz / (h + 0.14);
\t\tvec2 uv1 = base_uv * ${f(T.cloudLayer1Scale)} + vec2(sky_time * ${f(T.cloudSpeedX)}, sky_time * ${f(T.cloudSpeedZ)});
\t\tfloat shape1 = cumulus_density(uv1);
\t\tfloat thr1 = 0.65 - cloud_cover * 0.42;
\t\tfloat c1 = smoothstep(thr1, thr1 + 0.12, shape1);
\t\tvec2 sun_step = normalize(sdir.xz + vec2(0.0001, 0.0)) * 0.12;
\t\tfloat d_sun = cumulus_density(uv1 + sun_step);
\t\tfloat self_shadow = smoothstep(-0.14, 0.14, d_sun - shape1);
\t\tfloat under_shade = smoothstep(0.36, 0.78, shape1);
\t\tvec3 cloud_top = mix(vec3(1.0, 0.99, 0.97), sun_color * 1.06, ${f(T.cloudWarmTopMix)}) * (1.0 + pow(sd, 4.0) * 0.35);
\t\tvec3 cloud_shade = mix(vec3(0.44, 0.54, 0.70), zenith_color, 0.46) * 0.82;
\t\tvec3 col1 = mix(cloud_top, cloud_shade, clamp(self_shadow * 0.66 + under_shade * 0.34, 0.0, 0.84));

\t\tvec2 uv2 = base_uv * ${f(T.cloudLayer2Scale)} + vec2(sky_time * ${f(T.cloudSpeedX * 1.45)}, sky_time * ${f(T.cloudSpeedZ * 0.8)}) + vec2(17.3, -9.1);
\t\tfloat shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + vec2(5.7, 3.1)) * 0.35;
\t\tfloat thr2 = 0.68 - cloud_cover * 0.38;
\t\tfloat c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
\t\tvec3 col2 = mix(cloud_top * 0.98, cloud_shade * 1.08, smoothstep(0.42, 0.78, shape2));

\t\tfloat fade = smoothstep(${f(T.cloudHorizonFadeMin)}, ${f(T.cloudHorizonFadeMax)}, h);
\t\tfloat cloud_alpha = clamp(max(c1, c2) * fade * ${f(T.cloudDensityOpacity)}, 0.0, 1.0);
\t\tvec3 cloud_col = mix(col2, col1, smoothstep(0.05, 0.55, c1));
\t\tcol = mix(col, cloud_col, cloud_alpha);
\t}

\tfloat disc = smoothstep(${f(T.sunDiscInnerCos)}, ${f(T.sunDiscOuterCos)}, sd);
\tcol += sun_color * disc * ${f(T.sunDiscIntensity)};
\tCOLOR = col;
}
`;

export const GD_WORLD_ATMO_FIELDS: readonly string[] = [
  '\tvar _sun_light: DirectionalLight3D = null',
  '\tvar _world_env: WorldEnvironment = null',
  '\tvar _sky_mat: ShaderMaterial = null',
  '\tvar _sky_time: float = 0.0',
];

export const GD_WORLD_ATMO_METHODS: readonly string[] = [
  '\tfunc _resolve_active_stage() -> Dictionary:',
  '\t\tvar stages: Array = manifest.get("worldState", {}).get("timeStages", [])',
  '\t\tvar def_name: String = str(manifest.get("worldState", {}).get("defaultStage", ""))',
  '\t\tfor s in stages:',
  '\t\t\tif str(s.get("stage", "")) == active_time_stage:',
  '\t\t\t\treturn s',
  '\t\tfor s in stages:',
  '\t\t\tif str(s.get("stage", "")) == def_name:',
  '\t\t\t\treturn s',
  '\t\tfor s in stages:',
  '\t\t\tif str(s.get("stage", "")) == "noon":',
  '\t\t\t\treturn s',
  '\t\tif not stages.is_empty():',
  '\t\t\treturn stages[0]',
  `\t\treturn {"stage": "noon", "sunElevationDeg": ${f(T.fallbackSunElevationDeg)}, "sunAzimuthDeg": ${f(T.fallbackSunAzimuthDeg)}, "skyColor": "${T.fallbackSkyColor}", "horizonColor": "${T.fallbackHorizonColor}", "fogColor": "${T.fallbackFogColor}", "fogDensity": ${f(T.fallbackFogDensity)}}`,
  '',
  '\tfunc _active_weather_mult() -> float:',
  '\t\tfor w in manifest.get("worldState", {}).get("weatherPresets", []):',
  '\t\t\tif str(w.get("preset", "")) == active_weather:',
  '\t\t\t\treturn maxf(0.1, float(w.get("fogMultiplier", 1.0)))',
  '\t\treturn 1.0',
  '',
  '\tfunc configure_world_atmosphere(sun_light: DirectionalLight3D = null, world_env: WorldEnvironment = null, sky_shader: Shader = null) -> void:',
  '\t\t_sun_light = sun_light',
  '\t\t_world_env = world_env',
  '\t\tif _sky_mat == null and sky_shader != null:',
  '\t\t\t_sky_mat = ShaderMaterial.new()',
  '\t\t\t_sky_mat.shader = sky_shader',
  '\t\tif _world_env != null:',
  '\t\t\tif _world_env.environment == null:',
  '\t\t\t\t_world_env.environment = Environment.new()',
  '\t\t\tvar env := _world_env.environment',
  '\t\t\tenv.background_mode = Environment.BG_SKY',
  '\t\t\tif _sky_mat != null:',
  '\t\t\t\tvar sky := Sky.new()',
  '\t\t\t\tsky.sky_material = _sky_mat',
  '\t\t\t\tenv.sky = sky',
  '\t\t\tenv.ambient_light_source = Environment.AMBIENT_SOURCE_SKY',
  '\t\t\tenv.ambient_light_sky_contribution = 0.85',
  '\t\t\tenv.ssao_enabled = true',
  `\t\t\tenv.ssao_radius = ${f(T.gtaoRadius)}`,
  '\t\t\tenv.ssao_intensity = 1.45',
  '\t\t\tenv.ssao_detail = 0.65',
  '\t\t\tenv.glow_enabled = true',
  '\t\t\tenv.glow_intensity = 0.28',
  `\t\t\tenv.glow_bloom = ${f(T.bloomStrength)}`,
  `\t\t\tenv.glow_hdr_threshold = ${f(T.bloomThreshold)}`,
  '\t\t\tenv.tonemap_mode = Environment.TONE_MAPPER_ACES',
  `\t\t\tenv.tonemap_exposure = ${f(T.acesExposure)}`,
  '\t\t\tenv.adjustment_enabled = true',
  `\t\t\tenv.adjustment_contrast = ${f(T.gradeContrast)}`,
  `\t\t\tenv.adjustment_saturation = ${f(1 + T.gradeVibrance * 0.65)}`,
  '\t\tif _sun_light != null:',
  '\t\t\t_sun_light.shadow_enabled = true',
  '\t\t\t_sun_light.directional_shadow_mode = DirectionalLight3D.SHADOW_PARALLEL_4_SPLITS',
  `\t\t\t_sun_light.directional_shadow_max_distance = ${f(T.csmMaxFar)}`,
  '\t\t\t_sun_light.directional_shadow_split_1 = 0.08',
  '\t\t\t_sun_light.directional_shadow_split_2 = 0.24',
  '\t\t\t_sun_light.directional_shadow_split_3 = 0.56',
  '\t\t\t_sun_light.directional_shadow_blend_splits = true',
  '\t\t\t_sun_light.shadow_bias = 0.02',
  '\t\t\t_sun_light.shadow_normal_bias = 0.45',
  '\t\t_apply_atmosphere_stage()',
  '',
  '\tfunc _apply_atmosphere_stage() -> void:',
  '\t\tvar st := _resolve_active_stage()',
  `\t\tvar el_deg: float = float(st.get("sunElevationDeg", ${f(T.fallbackSunElevationDeg)}))`,
  `\t\tvar az_deg: float = float(st.get("sunAzimuthDeg", ${f(T.fallbackSunAzimuthDeg)}))`,
  '\t\tvar daylight: float = clampf((el_deg + 6.0) / 24.0, 0.0, 1.0)',
  '\t\tvar light_el: float = el_deg if el_deg >= 0.0 else maxf(18.0, -el_deg + 10.0)',
  '\t\tvar az: float = deg_to_rad(az_deg)',
  '\t\tvar el: float = deg_to_rad(light_el)',
  '\t\tvar true_el: float = deg_to_rad(el_deg)',
  '\t\tvar light_dir := Vector3(sin(az) * cos(el), sin(el), cos(az) * cos(el)).normalized()',
  '\t\tvar sun_dir := Vector3(sin(az) * cos(true_el), sin(true_el), cos(az) * cos(true_el)).normalized()',
  '\t\tvar warmth: float = 1.0 - clampf((light_el - 12.0) / 42.0, 0.0, 1.0)',
  '\t\tvar sun_col := Color("#fff5e4").lerp(Color("#ffba73"), warmth * 0.72)',
  '\t\tif daylight < 1.0:',
  '\t\t\tsun_col = Color("#9ab0e6").lerp(sun_col, daylight)',
  `\t\tvar sun_int: float = lerpf(${f(T.sunNightIntensity)}, ${f(T.sunDayIntensity)} + (1.0 - warmth) * 0.45, daylight)`,
  `\t\tvar zenith := Color(str(st.get("skyColor", "${T.fallbackSkyColor}"))) * 0.94`,
  `\t\tvar horizon := Color(str(st.get("horizonColor", "${T.fallbackHorizonColor}")))`,
  `\t\tvar haze := Color(str(st.get("fogColor", "${T.fallbackFogColor}"))).lerp(horizon, 0.32)`,
  '\t\tif _sun_light != null:',
  '\t\t\t_sun_light.light_color = sun_col',
  '\t\t\t_sun_light.light_energy = sun_int',
  '\t\t\t_sun_light.look_at_from_position(light_dir * 200.0, Vector3.ZERO, Vector3.UP)',
  '\t\tif _sky_mat != null:',
  '\t\t\t_sky_mat.set_shader_parameter("zenith_color", zenith)',
  '\t\t\t_sky_mat.set_shader_parameter("horizon_color", horizon)',
  '\t\t\t_sky_mat.set_shader_parameter("haze_color", haze)',
  '\t\t\t_sky_mat.set_shader_parameter("ground_color", haze * 0.55)',
  '\t\t\t_sky_mat.set_shader_parameter("sun_dir", sun_dir)',
  '\t\t\t_sky_mat.set_shader_parameter("sun_color", sun_col * (0.2 + 0.8 * daylight))',
  `\t\t\t_sky_mat.set_shader_parameter("cloud_cover", ${f(T.cloudCoverage)})`,
  '\t\tif _world_env != null and _world_env.environment != null:',
  '\t\t\tvar env := _world_env.environment',
  '\t\t\tenv.fog_enabled = true',
  '\t\t\tenv.fog_mode = Environment.FOG_MODE_EXPONENTIAL',
  '\t\t\tenv.fog_light_color = haze',
  `\t\t\tenv.fog_density = maxf(0.0, float(st.get("fogDensity", ${f(T.fallbackFogDensity)}))) * _active_weather_mult()`,
  '\t\t\tenv.fog_aerial_perspective = 0.85',
  '\t\t\tenv.fog_sun_scatter = 0.35',
  '\t\t\tenv.fog_sky_affect = 0.72',
  '',
  '\tfunc update_atmosphere(dt: float) -> void:',
  '\t\tif _disposed or dt <= 0.0:',
  '\t\t\treturn',
  '\t\t_sky_time += dt',
  '\t\tif _sky_mat != null:',
  '\t\t\t_sky_mat.set_shader_parameter("sky_time", _sky_time)',
];
