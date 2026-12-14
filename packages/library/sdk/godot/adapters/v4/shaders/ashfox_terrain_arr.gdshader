shader_type spatial;
render_mode fog_disabled;
// @ashfox:tuning
uniform sampler2DArray base_arr : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray ormh_arr : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray norm_arr : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D ao_lut : hint_default_white, filter_linear, repeat_disable;
uniform int pom_steps;
uniform int pom_shadow_steps;
uniform float pom_depth_m[256];
uniform float fog_height_falloff;
uniform float fog_ref_y;
uniform vec2 valley_mist;
varying vec3 tangent_sun;
uniform float pom_fade_start = ASHFOX_POM_FADE_START_M;
uniform float pom_fade_end = ASHFOX_POM_FADE_END_M;
uniform float uv_scale = 0.00390625;
uniform float pom_mid_max = ASHFOX_POM_MID_TIER_MAX_M;
uniform vec2 macro_scales = vec2(24.0, 96.0);
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;
uniform float camera_subterranean_factor = 0.0;
instance uniform float has_sky_exposure = 0.0;
uniform sampler2D shore_map : filter_nearest, repeat_disable;
uniform vec4 shore_bounds = vec4(0.0, 0.0, 0.0, 0.0);
uniform vec4 shore_range = vec4(0.0, 1.0, 0.0, 0.0);
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
uniform float sub_opening_count = 0.0;
uniform vec4 sub_openings[ASHFOX_SUB_MAX_OPENINGS];
uniform float sub_zone_count = 0.0;
uniform vec4 sub_zones_xz[ASHFOX_SUB_MAX_ZONES];
uniform vec4 sub_zones_y[ASHFOX_SUB_MAX_ZONES];

varying float v_sky_access;
varying float v_sky_exposure;
varying vec3 v_wet_world_pos;
varying vec3 v_wet_world_norm;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 v_view_t;
varying vec3 v_view_b;
varying float v_cam_dist;
varying vec4 vAshfoxAerial;

float ashfox_compute_sub_sky_access(vec3 wp) {
	if (sub_opening_count < 0.5 || sub_zone_count < 0.5) {
		return 1.0;
	}
	bool inside = false;
	for (int zi = 0; zi < ASHFOX_SUB_MAX_ZONES; zi++) {
		if (float(zi) >= sub_zone_count) {
			break;
		}
		vec4 xz = sub_zones_xz[zi];
		vec4 yy = sub_zones_y[zi];
		if (wp.x >= xz.x && wp.x <= xz.z && wp.z >= xz.y && wp.z <= xz.w && wp.y >= yy.x && wp.y <= yy.y) {
			inside = true;
			break;
		}
	}
	if (!inside) {
		return 1.0;
	}
	float min_d = 1e6;
	for (int oi = 0; oi < ASHFOX_SUB_MAX_OPENINGS; oi++) {
		if (float(oi) >= sub_opening_count) {
			break;
		}
		vec4 op = sub_openings[oi];
		min_d = min(min_d, max(length(wp - op.xyz) - op.w, 0.0));
	}
	return clamp(exp(-min_d / 11.0), 0.03, 1.0);
}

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

// @ashfox:generated-start surface
// Generated from packages/library/sdk/shader-core/surface.core.glsl (gdshader); do not edit.
// Pure world surface kernels. Tuning arguments are projected from the spec by the emitter.
uint ashfoxBlockHash(ivec3 cell) {
  uint h = uint(ashfoxHash21(vec2(float(cell.x), float(cell.z))) * 65536.0);
  h = h ^ (uint(cell.x) * 73856093u);
  h = h ^ (uint(cell.y) * 19349663u);
  h = h ^ (uint(cell.z) * 83492791u);
  h = (h ^ (h >> 16u)) * 2146121005u;
  h = (h ^ (h >> 15u)) * 2221713035u;
  return h ^ (h >> 16u);
}

// Mask bits: 1 = quarter turns, 2 = mirror, 4 = offset. Pivot is zero for derivatives.
vec2 ashfoxUvLinear(vec2 uv, uint hash, uint mask, float pivot) {
  uint turn = hash & 3u;
  vec2 result = uv;
  if ((mask & 1u) != 0u) {
    if (turn == 1u) { result = vec2(pivot - uv.y, uv.x); }
    if (turn == 2u) { result = vec2(pivot - uv.x, pivot - uv.y); }
    if (turn == 3u) { result = vec2(uv.y, pivot - uv.x); }
  }
  if ((mask & 2u) != 0u && (hash & 4u) != 0u) {
    result.x = pivot - result.x;
  }
  return result;
}

vec2 ashfoxStochasticUv(vec2 uv, uint hash, uint mask) {
  vec2 result = ashfoxUvLinear(uv, hash, mask, 1.0);
  if ((mask & 4u) != 0u) {
    result += vec2(float((hash >> 8u) & 255u), float((hash >> 16u) & 255u)) / 256.0;
  }
  return result;
}

// Return the transformed UV and the two transformed, unwrapped texture gradients.
vec2 ashfoxStochasticUvGrad(vec2 uv, vec2 dx, vec2 dy, uint hash, uint mask, out vec2 gradX, out vec2 gradY) {
  gradX = ashfoxUvLinear(dx, hash, mask, 0.0);
  gradY = ashfoxUvLinear(dy, hash, mask, 0.0);
  return ashfoxStochasticUv(uv, hash, mask);
}

float ashfoxSurfaceMacroSignal(vec3 worldPos, vec2 macroScales) {
  float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * nearNoise + 0.35 * farNoise, -1.0, 1.0);
}

// Components: relative albedo value, hue shift, relative roughness.
vec3 ashfoxMacroVariation(vec3 worldPos) {
  float signal = ashfoxSurfaceMacroSignal(worldPos, vec2(24.0, 96.0));
  return signal * vec3(0.07, 0.03, -0.06);
}

float ashfoxEdgeBand(float distanceM, float widthM) {
  return 1.0 - smoothstep(0.0, widthM, max(0.0, distanceM));
}

// Edges ordered -U, +U, -V, +V; kinds 0=none, 1=exposed, 2=contact, 3=ground.
// Only exposed edges bevel. Return tangent-plane tilt XY and highlight weight Z.
vec3 ashfoxEdgeBevel(vec4 edgeDist, uvec4 edgeKind) {
  float widthM = 0.035;
  vec4 band = vec4(
    edgeKind.x == 1u ? ashfoxEdgeBand(edgeDist.x, widthM) : 0.0,
    edgeKind.y == 1u ? ashfoxEdgeBand(edgeDist.y, widthM) : 0.0,
    edgeKind.z == 1u ? ashfoxEdgeBand(edgeDist.z, widthM) : 0.0,
    edgeKind.w == 1u ? ashfoxEdgeBand(edgeDist.w, widthM) : 0.0);
  vec2 tilt = vec2(band.y - band.x, band.w - band.z);
  return vec3(tilt, max(max(band.x, band.y), max(band.z, band.w)) * 0.2);
}

float ashfoxContactBand(float distanceM, uint kind) {
  return kind >= 2u ? ashfoxEdgeBand(distanceM, 0.08) : 0.0;
}

float ashfoxWeatherGradient(float heightM, float extentM, float falloff) {
  return exp(-max(0.0, heightM) * falloff / extentM);
}

// Weights in moss, grime, damp, dust order. Contact and ground height are independent.
vec4 ashfoxWeatherMask(vec4 edgeDist, uvec4 edgeKind, float heightAboveGround, float skyExposure) {
  float contact = max(max(ashfoxContactBand(edgeDist.x, edgeKind.x), ashfoxContactBand(edgeDist.y, edgeKind.y)),
    max(ashfoxContactBand(edgeDist.z, edgeKind.z), ashfoxContactBand(edgeDist.w, edgeKind.w)));
  float sky = clamp(skyExposure, 0.0, 1.0);
  float moss = ashfoxWeatherGradient(heightAboveGround, 0.8, 2.0);
  float grime = ashfoxWeatherGradient(heightAboveGround, 1.2, 1.5);
  float damp = ashfoxWeatherGradient(heightAboveGround, 0.6, 2.0);
  float dust = ashfoxWeatherGradient(heightAboveGround, 2.0, 1.0);
  return vec4(max(contact, moss) * (1.0 - sky), max(contact, grime), max(contact, damp) * (1.0 - sky), dust * sky);
}

// Tangent-plane detail in xy, micro-roughness in z. Both come from the same value-noise cell.
vec3 ashfoxDetailSurface(vec3 worldPos, float classAmp, float detailScale) {
  vec2 p = (worldPos.xz + worldPos.y * vec2(0.37, 0.61)) / detailScale;
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  // Convert the cubic derivative to a slope over one fifth of a noise cell.
  vec2 slope = 1.2 * f * (1.0 - f);
  float a = ashfoxHash21(cell);
  float b = ashfoxHash21(cell + vec2(1.0, 0.0));
  float c = ashfoxHash21(cell + vec2(0.0, 1.0));
  float d = ashfoxHash21(cell + vec2(1.0, 1.0));
  vec2 gradient = slope * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
  float value = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  return vec3(gradient * clamp(classAmp, 0.0, 0.12), (value * 2.0 - 1.0) * classAmp);
}
// @ashfox:generated-end surface

// @ashfox:generated-start terrainPom
// Generated from packages/library/sdk/shader-core/terrainPom.core.glsl (gdshader); do not edit.
// Vertex-hoisted terrain macro signal; the surface kernel owns the noise and mixing.
float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  return ashfoxSurfaceMacroSignal(worldPos, macroScales);
}

float ashfoxPomShadowStep(float sampleHeight, float rayHeight, float t) {
  return (sampleHeight - rayHeight) * 2.0 / t;
}

float ashfoxPomTransmissionFloor() {
  return 0.4;
}

float ashfoxPomTransmission(float obstruction, float fade, float nDotL) {
  if (nDotL <= 0.0) return 1.0;
  return mix(1.0, clamp(1.0 - obstruction, ashfoxPomTransmissionFloor(), 1.0), fade);
}

float ashfoxPomDepth(float depthM, float nDotV) {
  return depthM * smoothstep(0.10, 0.35, nDotV);
}

// Preserve the complete outer texel, then ease into relief across the next.
float ashfoxPomEdgeFade(vec3 cell, vec3 faceNormal, float tileSize) {
  vec3 localPos = fract(cell);
  vec3 edge = min(localPos, 1.0 - localPos);
  edge = mix(edge, vec3(0.5, 0.5, 0.5), step(vec3(0.9999, 0.9999, 0.9999), abs(faceNormal)));
  return smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * tileSize);
}

vec2 ashfoxPomClamp(vec2 origin, vec2 offsetUv, float depth, vec4 bounds) {
  vec2 limitUv = vec2(depth, depth);
  return clamp(origin + offsetUv, max(origin - limitUv, bounds.xy), min(origin + limitUv, bounds.zw));
}

float ashfoxPomAo(float ao) {
  return mix(1.0, ao, 0.55);
}
// @ashfox:generated-end terrainPom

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

// Terrain-array mid/far scatter palette (Godot 4, Unity 6) with the sun Mie lobe.
vec3 ashfoxAerialTerrainScatter(vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunColor, float sunDot, float farMix) {
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  return mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
}
// @ashfox:generated-end aerial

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

void vertex() {
	baked_light = ashfoxBake(CUSTOM3);
	UV *= uv_scale;
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	vec3 wn = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	vec3 abs_n = abs(wn);
	vec3 voxel_t;
	vec3 voxel_b;
	if (abs_n.y >= abs_n.x && abs_n.y >= abs_n.z) {
		voxel_t = vec3(1.0, 0.0, 0.0);
		voxel_b = vec3(0.0, 0.0, 1.0);
	} else if (abs_n.x >= abs_n.z) {
		voxel_t = vec3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0);
		voxel_b = vec3(0.0, -1.0, 0.0);
	} else {
		voxel_t = vec3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
		voxel_b = vec3(0.0, -1.0, 0.0);
	}
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 cam_vec = cam_pos - world_pos;
	float dist = length(cam_vec);
	v_cam_dist = dist;
	vec3 wv = cam_vec / max(dist, 0.0001);
	vAshfoxTView = vec3(dot(wv, voxel_t), dot(wv, voxel_b), dot(wv, wn));
	tangent_sun = vec3(dot(sun_dir, voxel_t), dot(sun_dir, voxel_b), dot(sun_dir, wn));
	v_view_t = normalize((VIEW_MATRIX * vec4(voxel_t, 0.0)).xyz);
	v_view_b = normalize((VIEW_MATRIX * vec4(voxel_b, 0.0)).xyz);

	vAshfoxMacroVal = ashfoxMacroValue(world_pos, macro_scales);

	float sky_access = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? CUSTOM1.x : ashfox_compute_sub_sky_access(world_pos);
	v_sky_access = sky_access;
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : 1.0;
	v_wet_world_pos = world_pos;
	v_wet_world_norm = wn;

	float far_mix = smoothstep(ASHFOX_AERIAL_MID_M, ASHFOX_AERIAL_FAR_M, dist);
	float sun_dot = max(dot(-wv, normalize(sun_dir)), 0.0);
	vec3 scatter_col = ashfoxAerialTerrainScatter(sky_color, horizon_color, fog_color, sun_color, sun_dot, far_mix);
	vAshfoxAerial = ashfoxEvalAerialFog(dist, cam_pos.y, world_pos.y, fog_ref_y, fog_density,
		fog_height_falloff, valley_mist.x, valley_mist.y, scatter_col, sky_access, camera_subterranean_factor);
}

float ashfoxPomFetch(vec2 uv, float layer) {
	return textureLod(ormh_arr, vec3(uv, layer), 0.0).a;
}

vec3 ashfoxTerrainPomUv(vec2 origin, vec3 eye, float layer, float depth, vec4 bounds) {
	vec2 travel = -eye.xy * (depth / eye.z);
	float stride = 1.0 / float(pom_steps);
	float hi = 1.0;
	float above = 1.0;
	float below = 0.0;
	for (int i = 1; i <= pom_steps; ++i) {
		hi = float(i) * stride;
		vec2 uv = ashfoxPomClamp(origin, travel * hi, depth, bounds);
		below = hi + ashfoxPomFetch(uv, layer) - 1.0;
		if (below >= 0.0) break;
		above = -below;
	}
	if (hi == stride) above = max(0.0, stride - below);
	stride *= 0.5;
	vec2 mid_uv = ashfoxPomClamp(origin, travel * (hi - stride), depth, bounds);
	float mid = hi - stride + ashfoxPomFetch(mid_uv, layer) - 1.0;
	if (mid >= 0.0) {
		hi -= stride;
		below = mid;
	} else {
		above = -mid;
	}
	float hit = hi - stride * below / max(above + below, 0.00001);
	return vec3(ashfoxPomClamp(origin, travel * hit, depth, bounds), hit);
}

float ashfoxPomSun(vec3 hit, vec2 origin, vec3 ray, float layer, float depth, float fade, vec4 bounds) {
	if (pom_shadow_steps == 0 || ray.z <= 0.0 || sun_dir.y <= 0.0 || hit.z <= 0.0) return 1.0;
	float obstruction = 0.0;
	float rise = hit.z / float(pom_shadow_steps);
	float stride = rise / ray.z;
	for (int i = 1; i <= pom_shadow_steps; ++i) {
		float t = float(i) * stride;
		vec2 offset_uv = hit.xy - origin + ray.xy * (t * depth);
		vec2 uv = ashfoxPomClamp(origin, offset_uv, depth, bounds);
		float height = 1.0 - hit.z + float(i) * rise;
		obstruction = max(obstruction, ashfoxPomShadowStep(ashfoxPomFetch(uv, layer), height, t));
	}
	return ashfoxPomTransmission(obstruction, fade, ray.z);
}

void fragment() {
	float layer = clamp(floor(UV2.y * 255.0 + 0.5), 0.0, float(textureSize(base_arr, 0).z - 1));
	float dist = v_cam_dist;
	bool far_tier = dist > pom_mid_max;
	vec2 sample_uv = UV;
	sun_transmission = 1.0;
	if (pom_steps > 0 && dist < pom_fade_end) {
		float fade = 1.0 - smoothstep(pom_fade_start, pom_fade_end, dist);
		fade *= ashfoxPomEdgeFade(v_wet_world_pos, normalize(v_wet_world_norm), float(textureSize(base_arr, 0).x));
		float depth = ashfoxPomDepth(pom_depth_m[int(layer)], vAshfoxTView.z) * fade;
		if (depth > 0.0) {
			vec4 bounds = vec4(floor(UV), floor(UV) + 1.0 - 0.0001);
			vec3 hit = ashfoxTerrainPomUv(UV, vAshfoxTView, layer, depth, bounds);
			sample_uv = hit.xy;
			sun_transmission = ashfoxPomSun(hit, UV, tangent_sun, layer, depth, fade, bounds);
		}
	}
	vec4 ormh = texture(ormh_arr, vec3(sample_uv, layer));
	float macro = vAshfoxMacroVal;
	vec3 macro_tint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
	vec3 col = texture(base_arr, vec3(sample_uv, layer)).rgb * (1.0 + 0.07 * macro) * macro_tint * v_sky_access;
	float rough = clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98);
	vec3 wet_n = normalize(v_wet_world_norm);
	float puddle_mask = 0.0;
	if (uAshfoxSurfaceWetness > 0.0 || shore_range.z > 0.5) {
		float up_facing = clamp(wet_n.y, -1.0, 1.0);
		float rain_wet = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
		float shore_wet = 0.0;
		if (shore_range.z > 0.5) {
			vec2 shore_uv = (v_wet_world_pos.xz - shore_bounds.xy) * shore_bounds.zw;
			if (shore_uv.x >= 0.0 && shore_uv.x <= 1.0 && shore_uv.y >= 0.0 && shore_uv.y <= 1.0) {
				vec4 shore_tex = texture(shore_map, shore_uv);
				float local_water_y = shore_range.x + ((shore_tex.r * 65280.0 + shore_tex.g * 255.0) / 65535.0) * shore_range.y;
				shore_wet = ashfoxWetShoreMask(v_wet_world_pos.y, local_water_y, shore_tex.b, up_facing, v_sky_exposure, ASHFOX_WET_DRY_CUTOFF);
			}
		}
		float wet_mask = max(rain_wet, shore_wet);
		float cavity = 0.65 * ashfoxValueNoise(v_wet_world_pos.xz * 0.22) + 0.35 * ashfoxValueNoise(v_wet_world_pos.xz * 0.78);
		puddle_mask = ashfoxWetPuddleMask(rain_wet, uAshfoxPuddleCoverage, cavity, up_facing);
		if (wet_mask > 0.0 || puddle_mask > 0.0) {
			float porosity = (1.0 - ormh.b) * clamp(rough, 0.15, 1.0);
			ashfoxApplyWetnessPbr(
				col,
				rough,
				wet_n,
				wet_mask,
				puddle_mask,
				porosity,
				vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
			);
			if (puddle_mask > 0.001 && uAshfoxRainIntensity > 0.001) {
				vec3 rip_n = ashfoxWetRippleNormal(v_wet_world_pos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
				wet_n = normalize(mix(wet_n, rip_n, clamp(puddle_mask * 0.55, 0.0, 0.55)));
			}
			float f1 = 1.0 - clamp(dot(wet_n, normalize(CAMERA_POSITION_WORLD - v_wet_world_pos)), 0.0, 1.0);
			float f2 = f1 * f1;
			float sheen = ashfoxWetVerticalSheen(rain_wet, up_facing, f2 * f2, ASHFOX_WET_VERTICAL_SHEEN);
			rough = clamp(rough - sheen * 0.25, ASHFOX_WET_MIN_ROUGHNESS, 1.0);
			SPECULAR = mix(0.5, 0.85, clamp(max(puddle_mask, sheen), 0.0, 1.0));
		}
	}
	ALBEDO = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	if (!far_tier) {
		vec3 map_n = texture(norm_arr, vec3(sample_uv, layer)).rgb * 2.0 - 1.0;
		NORMAL = normalize(mat3(normalize(v_view_t), normalize(v_view_b), normalize(NORMAL)) * map_n);
	}
	if (puddle_mask > 0.001) {
		vec3 wet_view_n = normalize((VIEW_MATRIX * vec4(wet_n, 0.0)).xyz);
		NORMAL = normalize(mix(NORMAL, wet_view_n, clamp(puddle_mask * ASHFOX_WET_NORMAL_FLATTEN, 0.0, 1.0)));
	}
	EMISSION += ALBEDO * baked_light.a * block_light_rgb * block_light_gain;
	ALBEDO *= vec3(1.0) + baked_light.rgb * stage_light_scale;
	ROUGHNESS = rough;
	METALLIC = ormh.b;
	// Forward+ combines material AO and screen-space occlusion on indirect light.
	AO = min(texture(ao_lut, vec2(UV2.x, 0.5)).r * v_sky_access, ashfoxPomAo(ormh.r));
	AO_LIGHT_AFFECT = 0.0;
}
