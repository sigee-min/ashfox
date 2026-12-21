shader_type spatial;
render_mode cull_disabled, depth_prepass_alpha, fog_disabled;
// @ashfox:tuning
uniform sampler2D albedo_tex : source_color, filter_linear_mipmap, repeat_disable;
uniform bool has_normal = false;
uniform sampler2D normal_tex : hint_normal, filter_linear_mipmap, repeat_disable;
uniform float normal_scale = 0.75;
uniform bool has_rough_tex = false;
uniform sampler2D rough_tex : filter_linear_mipmap, repeat_disable;
uniform int rough_channel = 1;
uniform bool has_metal_tex = false;
uniform sampler2D metal_tex : filter_linear_mipmap, repeat_disable;
uniform int metal_channel = 2;
uniform bool has_ao_tex = false;
uniform sampler2D ao_tex : filter_linear_mipmap, repeat_disable;
uniform int ao_channel = 0;
uniform float metal_val = 0.0;
uniform float ao_light_affect = 0.0;
uniform vec2 uv_scale = vec2(1.0);
uniform vec2 uv_offset = vec2(0.0);
uniform vec4 albedo_col = vec4(1.0);
uniform float alpha_cut = 0.5;
uniform float rough_val = 0.96;
uniform float flora_time = 0.0;
uniform float flora_amp = 0.09;
uniform float flora_freq = 1.45;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 aerial_horizon_base = vec3(0.18, 0.22, 0.28);
uniform vec3 aerial_horizon_rayleigh = vec3(0.0);
uniform vec3 aerial_horizon_mie = vec3(0.0);
uniform vec3 aerial_upper_rayleigh = vec3(0.0);
uniform float fog_density = 0.0012;
uniform float fog_height_falloff = 0.01;
uniform float fog_ref_y = 0.0;
uniform vec2 valley_mist = vec2(0.0, 0.0);
uniform float camera_subterranean_factor = 0.0;
uniform vec3 block_light_rgb : source_color = vec3(1.0, 0.85, 0.55);
uniform float block_light_gain = 0.0;
uniform float stage_light_scale = 1.0;
instance uniform float has_sky_exposure = 0.0;
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
varying vec3 v_vn;
varying vec3 v_world_norm;
varying vec3 v_world_tan;
varying vec3 v_world_bitan;
varying vec3 v_view_dir;
varying float v_flora_fade;
varying float v_sky_exposure;
varying vec4 v_baked_light;
varying vec4 vAshfoxAerial;

// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (gdshader); do not edit.
// Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
float ashfoxHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float ashfoxValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxFbm2(vec2 p, float gain) {
  vec2 q = p;
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += amp * ashfoxValueNoise(q);
    q = q * 2.02 + vec2(17.0, 9.2);
    amp *= gain;
  }
  return sum;
}
// @ashfox:generated-end noise
// @ashfox:generated-start wetness
// Generated from packages/library/sdk/shader-core/wetness.core.glsl (gdshader); do not edit.
// Global rain wetness PBR; requires noise.
// Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
  if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  return clamp(surfaceWetness, 0.0, 1.0) * smoothstep(dryCutoff, 1.0, skyExposure);
}

float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
  if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
    return 0.0;
  }
  float level = smoothstep(0.85, 0.97, upFacing);
  float threshold = 1.0 - puddleCoverage;
  return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
}

vec2 ashfoxWetRingLayerGrad(vec2 worldXZ, float t, float scale, float speed, float freq) {
  vec2 uv = worldXZ * scale;
  vec2 cell = floor(uv);
  vec2 local = fract(uv);
  vec2 grad = vec2(0.0, 0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 offset = vec2(float(dx), float(dy));
      vec2 id = cell + offset;
      float h0 = ashfoxHash21(id);
      float h1 = ashfoxHash21(id + vec2(17.13, 31.7));
      float h2 = ashfoxHash21(id + vec2(43.9, 11.4));
      float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
      float age = fract(cycle);
      float dropSeed = floor(cycle);
      vec2 center = offset + vec2(
        0.2 + 0.6 * ashfoxHash21(id + vec2(dropSeed * 3.17, 1.3)),
        0.2 + 0.6 * ashfoxHash21(id + vec2(7.7, 19.3 + dropSeed * 5.23))
      );
      vec2 delta = local - center;
      float dist = length(delta);
      // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
      // guaranteeing C1 continuity across tile and chunk boundaries.
      float radius = age * 0.72;
      float band = dist - radius;
      float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
      float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
      radialEnv *= radialEnv;
      float centerFade = smoothstep(0.0, 0.06, dist);
      vec2 radialDir = delta / max(dist, 0.001);
      float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
      grad += radialDir * (sin(band * freq) * amp);
    }
  }
  return grad;
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
  float speed = frequencySpeed.y * 0.65;
  vec2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
    + ashfoxWetRingLayerGrad(worldXZ + vec2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
  float amp = rain * 0.22;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

// Shared pooled-film world normal starting from flattened (0, 1, 0),
// filtered smoothly by world-space pixel footprint so distant films stay calm.
vec3 ashfoxWetPoolNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed, float footprint) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
  if (filterFade <= 0.001) {
    return vec3(0.0, 1.0, 0.0);
  }
  vec3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
  return normalize(mix(vec3(0.0, 1.0, 0.0), ripN, vec3(clamp(rain * 0.65 * filterFade, 0.0, 1.0))));
}

float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
  float vertical = 1.0 - clamp(abs(upFacing), 0.0, 1.0);
  return wetMask * vertical * viewFresnel * gain;
}

float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
  if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  float shoreH = worldY - localWaterY;
  if (shoreH < -0.05 || shoreH > 0.35) {
    return 0.0;
  }
  float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
  float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
  return clamp(shoreProximity, 0.0, 1.0) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
}

void ashfoxApplyWetnessPbr(inout vec3 albedo, inout float roughness, inout vec3 normal, float wetMask, float puddleMask, float porosity, vec4 darkenDropMinFlatten) {
  if (wetMask <= 0.0 && puddleMask <= 0.0) {
    return;
  }
  albedo *= 1.0 - darkenDropMinFlatten.x * clamp(porosity, 0.0, 1.0) * wetMask;
  float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
  roughness = mix(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
  normal = normalize(mix(normal, vec3(0.0, 1.0, 0.0), vec3(clamp(darkenDropMinFlatten.w * puddleMask, 0.0, 1.0))));
}
// @ashfox:generated-end wetness
// @ashfox:generated-start aerial
// Generated from packages/library/sdk/shader-core/aerial.core.glsl (gdshader); do not edit.
// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(float dist, float camY, float worldY, float refY, float density, float heightFalloff) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) { return 0.0; }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) { return rho * d; }
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity, vec3 skyScatter, float skyAccess, float cameraSubterranean) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three, Unity 6, Godot 4).
vec4 ashfoxEvalNativeAerial(vec3 camPos, vec3 worldPos, float refY, float density, float heightFalloff, vec2 valleyMist, vec3 horizonBase, vec3 horizonRayleigh, vec3 horizonMie, vec3 upperRayleigh, vec3 sunDir, float skyAccess, float cameraSubterranean) {
  vec3 ray = worldPos - camPos;
  float dist = length(ray);
  vec3 dir = ray / max(dist, 0.0001);
  float sunLen = length(sunDir);
  vec3 sDir = sunLen > 0.0001 ? sunDir / sunLen : vec3(0.0, 1.0, 0.0);
  float cosTheta = clamp(dot(dir, sDir), -1.0, 1.0);
  float dm = max(clamp(dir.y, 0.001, 1.0) - 0.001, 0.0);
  float phaseR = 0.0596831 * (1.0 + cosTheta * cosTheta);
  // Cornette-Shanks Mie phase with anisotropy g derived from the physical Mie-to-total scattering ratio.
  float mieRatio = length(horizonMie) / max(length(horizonRayleigh) + length(horizonMie), 0.0001);
  float g = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  float g2 = g * g;
  float phaseM = 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  vec3 rVec = mix(horizonRayleigh, upperRayleigh, clamp(dm / 0.139, 0.0, 1.0));
  vec3 mVec = horizonMie / (1.0 + dm * 38.0);
  vec3 scatter = max(horizonBase + rVec * phaseR + mVec * phaseM, vec3(0.0, 0.0, 0.0));
  return ashfoxEvalAerialFog(dist, camPos.y, worldPos.y, refY, density, heightFalloff, valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean);
}
// @ashfox:generated-end aerial
// @ashfox:generated-start flora
// Generated from packages/library/sdk/shader-core/flora.core.glsl (gdshader); do not edit.
// Pure foliage distance-collapse, cantilever wind-sway and two-sided lighting kernels.
float ashfoxFloraFade(float camDist) {
  return 1.0 - smoothstep(95.0, 130.0, camDist);
}

vec3 ashfoxFloraWindDisp(vec2 uv1, vec2 worldXZ, float time, float amp, float freq, float fade) {
  float tSway = uv1.y;
  if (tSway <= 0.0) {
    return vec3(0.0, 0.0, 0.0);
  }
  float hPacked = floor(uv1.x);
  float phase01 = uv1.x - hPacked;
  float bladeH = max(0.15, hPacked * 0.015625);
  float p1 = fract(dot(worldXZ, vec2(0.055, 0.04)) + phase01) * 6.2831853;
  float p2 = fract(dot(worldXZ, vec2(0.031, -0.024)) + phase01 * 2.0) * 6.2831853;
  float p3 = fract(dot(worldXZ, vec2(-0.083, 0.067)) + phase01 * 3.0) * 6.2831853;
  float tWind = time * freq;
  float gust = (0.32 + 0.68 * sin(tWind + p1)) * (0.72 + 0.28 * sin(tWind * 0.41 + p2));
  float flutter = 0.24 * sin(tWind * 1.73 + p3);
  float f = clamp(fade, 0.0, 1.0);
  float yArm = bladeH * tSway;
  float yEff = yArm * f;
  float bendW = tSway * tSway * f;
  vec2 rawDisp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (amp * bladeH * bendW);
  float maxHoriz = 0.34 * yEff;
  float rawLen = length(rawDisp);
  vec2 dispXZ = rawDisp * (maxHoriz / max(0.000001, maxHoriz + rawLen));
  float dyWorld = -yArm + sqrt(max(0.0, yEff * yEff - dot(dispXZ, dispXZ)));
  return vec3(dispXZ.x, dyWorld, dispXZ.y);
}

vec3 ashfoxFloraLocalDisp(vec3 worldDisp, vec3 c0, vec3 c1, vec3 c2) {
  return vec3(
    dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
    dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
    dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
  );
}

vec3 ashfoxFloraSssWrap(vec3 normal, vec3 sunDir, vec3 viewDir, vec3 sunColor, float sssPower, float transmission, float dayFade) {
  vec3 sssHalf = normalize(sunDir + normal * 0.45);
  float backDot = pow(max(clamp(dot(viewDir, -sssHalf), 0.0, 1.0), 0.00001), sssPower);
  float wrapK = mix(0.25, 0.5, clamp(sunColor.r - sunColor.b, 0.0, 1.0));
  float wrapSun = clamp(wrapK - (1.0 - wrapK) * dot(normal, sunDir), 0.0, 1.0);
  return sunColor * (backDot * 0.95 + 0.16 * wrapSun) * transmission * dayFade;
}
// @ashfox:generated-end flora

void vertex() {
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 base_world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	float cam_dist = length(cam_pos - base_world);
	float flora_collapse = flora_freq > 1.3 ? ashfoxFloraFade(cam_dist) : 1.0;
	v_flora_fade = flora_collapse;
	if (UV2.y > 0.0) {
		vec3 world_disp = ashfoxFloraWindDisp(UV2, base_world.xz, flora_time, flora_amp, flora_freq, flora_collapse);
		VERTEX += ashfoxFloraLocalDisp(world_disp, MODEL_MATRIX[0].xyz, MODEL_MATRIX[1].xyz, MODEL_MATRIX[2].xyz);
	}
	v_vn = normalize(MODELVIEW_NORMAL_MATRIX * NORMAL);
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	vec3 tan_raw = (MODEL_MATRIX * vec4(TANGENT, 0.0)).xyz;
	float tan_len = length(tan_raw);
	v_world_tan = tan_len > 0.0001 ? tan_raw / tan_len : normalize(cross(abs(v_world_norm.y) < 0.99 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0), v_world_norm));
	vec3 bitan_raw = (MODEL_MATRIX * vec4(BINORMAL, 0.0)).xyz;
	float bitan_len = length(bitan_raw);
	v_world_bitan = bitan_len > 0.0001 ? bitan_raw / bitan_len : normalize(cross(v_world_norm, v_world_tan));
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : 1.0;
	int packed_tint = int(CUSTOM3.x);
	vec3 tint_idx = vec3(float(packed_tint & 3), float((packed_tint >> 2) & 3), float((packed_tint >> 4) & 3));
	v_baked_light = vec4(min(tint_idx, vec3(2.0)) * 0.175, clamp(CUSTOM3.y / 30.0, 0.0, 1.0));
	vec3 cam_vec = cam_pos - world_pos;
	v_view_dir = cam_vec / max(length(cam_vec), 0.0001);
	vAshfoxAerial = ashfoxEvalNativeAerial(cam_pos, world_pos, fog_ref_y, fog_density, fog_height_falloff, valley_mist, aerial_horizon_base, aerial_horizon_rayleigh, aerial_horizon_mie, aerial_upper_rayleigh, sun_dir, 1.0, camera_subterranean_factor);
}

// @ashfox:foliage
float flora_channel(vec4 value, int channel) {
	if (channel == 4) {
		return dot(value.rgb, vec3(0.333333));
	}
	return value[channel];
}

void fragment() {
	if (v_flora_fade <= 0.002) {
		discard;
	}
	vec2 uv = UV * uv_scale + uv_offset;
	vec4 c = ashfoxFoliageSample(uv) * albedo_col * COLOR;
	vec3 sdir = normalize(sun_dir);
	vec3 vdir = normalize(v_view_dir);
	vec3 wn = normalize(v_world_norm);
	vec3 nm_rgb = has_normal ? texture(normal_tex, uv).rgb : vec3(0.5, 0.5, 1.0);
	if (has_normal) {
		vec3 ts_n = nm_rgb * 2.0 - 1.0;
		ts_n.xy *= normal_scale;
		vec3 mapped_wn = v_world_tan * ts_n.x + v_world_bitan * ts_n.y + wn * ts_n.z;
		float m_len = length(mapped_wn);
		if (m_len > 0.0001) {
			wn = mapped_wn / m_len;
		}
	}
	float day_fade = clamp(sdir.y * 1.5 + 0.2, 0.0, 1.0);
	vec3 col = c.rgb * (vec3(1.0) + v_baked_light.rgb * stage_light_scale);
	float rough = rough_val * (has_rough_tex ? flora_channel(texture(rough_tex, uv), rough_channel) : 1.0);
	float metal = metal_val * (has_metal_tex ? flora_channel(texture(metal_tex, uv), metal_channel) : 1.0);
	float ao = has_ao_tex ? flora_channel(texture(ao_tex, uv), ao_channel) : 1.0;
	float wet_mask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
	if (wet_mask > 0.0) {
		ashfoxApplyWetnessPbr(
			col,
			rough,
			wn,
			wet_mask,
			0.0,
			0.45,
			vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
		);
	}
	ALBEDO = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	ALPHA = c.a;
	ALPHA_SCISSOR_THRESHOLD = alpha_cut;
	// coverage
	ROUGHNESS = rough;
	METALLIC = metal;
	AO = ao;
	AO_LIGHT_AFFECT = ao_light_affect;
	NORMAL = normalize(v_vn);
	if (has_normal) {
		NORMAL_MAP = nm_rgb;
		NORMAL_MAP_DEPTH = normal_scale;
	}
	BACKLIGHT = vec3(0.0);
	vec3 sss_fill = col * ashfoxFloraSssWrap(wn, sdir, vdir, sun_color, 2.2, 0.22, day_fade);
	vec3 block_fill = col * v_baked_light.a * block_light_rgb * block_light_gain;
	EMISSION = sss_fill + block_fill;
}
