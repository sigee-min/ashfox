shader_type spatial;
render_mode cull_disabled, depth_prepass_alpha, fog_disabled;
// @ashfox:tuning
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap, repeat_disable;
uniform vec4 albedo_col = vec4(1.0);
uniform float alpha_cut = 0.5;
uniform float rough_val = 0.96;
uniform float flora_time = 0.0;
uniform float flora_amp = 0.09;
uniform float flora_freq = 1.45;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;
uniform float fog_height_falloff = 0.01;
uniform float fog_ref_y = 0.0;
uniform vec2 valley_mist = vec2(0.0, 0.0);
uniform float camera_subterranean_factor = 0.0;
instance uniform float has_sky_exposure = 0.0;
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
varying vec3 v_vn;
varying vec3 v_world_norm;
varying vec3 v_view_dir;
varying float v_flora_fade;
varying float v_sky_exposure;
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

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float freq = max(frequencySpeed.x, 0.1) * 1.15;
  float phase = time * frequencySpeed.y * 6.2831853;
  float w1 = ashfoxValueNoise(worldXZ * 1.65 + vec2(time * 0.31, -time * 0.23));
  float w2 = ashfoxValueNoise(worldXZ * 2.25 + vec2(-time * 0.27, time * 0.37));
  float p1 = dot(worldXZ, vec2(0.8660, 0.5000)) * freq - phase + w1 * 6.2831853;
  float p2 = dot(worldXZ, vec2(-0.5000, 0.8660)) * (freq * 1.17) - phase * 1.23 + w2 * 6.2831853;
  float p3 = dot(worldXZ, vec2(0.2588, -0.9659)) * (freq * 1.37) + phase * 0.89 + (w1 - w2) * 4.712389;
  vec2 grad = vec2(0.8660, 0.5000) * cos(p1) + vec2(-0.5000, 0.8660) * cos(p2) * 0.85 + vec2(0.2588, -0.9659) * cos(p3) * 0.7;
  float amp = rain * 0.18;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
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
float ashfoxAerialMiePhase(float sunDot) {
  float m2 = sunDot * sunDot;
  float m4 = m2 * m2;
  float m8 = m4 * m4;
  return m4 * 0.42 + m8 * m8 * m8 * 0.38;
}

float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff
) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) {
    return 0.0;
  }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) {
    return rho * d;
  }
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff,
  float mistAltitude,
  float mistDensity,
  vec3 skyScatter,
  float skyAccess,
  float cameraSubterranean
) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(
    dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04)
  );
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Shared native aerial perspective, height fog, and valley mist (Godot 4, Unity 6).
vec4 ashfoxEvalNativeAerial(
  vec3 camPos, vec3 worldPos, float midM, float farM, float refY, float density, float heightFalloff,
  vec2 valleyMist, vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunDir, vec3 sunColor,
  float skyAccess, float cameraSubterranean
) {
  vec3 ray = worldPos - camPos;
  float dist = length(ray);
  float farMix = smoothstep(midM, farM, dist);
  float sunLen = length(sunDir);
  float sunDot = max(dot(ray / max(dist, 0.0001), sunLen > 0.0001 ? sunDir / sunLen : vec3(0.0, 1.0, 0.0)), 0.0);
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  vec3 scatter = mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
  return ashfoxEvalAerialFog(
    dist, camPos.y, worldPos.y, refY, density, heightFalloff,
    valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean
  );
}
// @ashfox:generated-end aerial
// @ashfox:generated-start flora
// Generated from packages/library/sdk/shader-core/flora.core.glsl (gdshader); do not edit.
// Pure foliage distance-collapse and cantilever wind-sway kernels.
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
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : 1.0;
	vec3 cam_vec = cam_pos - world_pos;
	v_view_dir = cam_vec / max(length(cam_vec), 0.0001);
	vAshfoxAerial = ashfoxEvalNativeAerial(cam_pos, world_pos, ASHFOX_AERIAL_MID_M, ASHFOX_AERIAL_FAR_M,
		fog_ref_y, fog_density, fog_height_falloff, valley_mist, sky_color, horizon_color, fog_color,
		sun_dir, sun_color, 1.0, camera_subterranean_factor);
}

// @ashfox:foliage
void fragment() {
	if (v_flora_fade <= 0.002) {
		discard;
	}
	vec4 c = ashfoxFoliageSample(UV) * albedo_col * COLOR;
	vec3 sdir = normalize(sun_dir);
	vec3 vdir = normalize(v_view_dir);
	float face_sign = FRONT_FACING ? 1.0 : -1.0;
	vec3 wn = normalize(v_world_norm) * face_sign;
	vec3 sss_half = normalize(sdir + wn * 0.45);
	float sss_raw = clamp(dot(vdir, -sss_half), 0.0, 1.0);
	float back_dot = sss_raw * sss_raw;
	float wrap_sun = clamp(0.35 - 0.65 * dot(wn, sdir), 0.0, 1.0);
	float day_fade = clamp(sdir.y * 1.5 + 0.2, 0.0, 1.0);
	float back_face = FRONT_FACING ? 1.0 : 0.65;
	vec3 col = c.rgb * back_face;
	float rough = rough_val;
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
	NORMAL = normalize(v_vn) * face_sign;
	BACKLIGHT = c.rgb * sun_color * 0.42 * day_fade;
	EMISSION = c.rgb * sun_color * (back_dot * 0.32 + wrap_sun * 0.06) * day_fade;
}
