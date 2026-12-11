shader_type spatial;
render_mode fog_disabled;
// @ashfox:tuning
uniform sampler2DArray base_arr : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray ormh_arr : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray norm_arr : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D ao_lut : hint_default_white, filter_linear, repeat_disable;
uniform float pom_enable = 1.0;
uniform float pom_scale : hint_range(0.0, 0.1) = ASHFOX_POM_HEIGHT_SCALE;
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
uniform float sub_opening_count = 0.0;
uniform vec4 sub_openings[32];
uniform float sub_zone_count = 0.0;
uniform vec4 sub_zones_xz[16];
uniform vec4 sub_zones_y[16];

varying float v_sky_access;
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
	for (int zi = 0; zi < 16; zi++) {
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
	for (int oi = 0; oi < 32; oi++) {
		if (float(oi) >= sub_opening_count) {
			break;
		}
		vec4 op = sub_openings[oi];
		min_d = min(min_d, max(length(wp - op.xyz) - op.w, 0.0));
	}
	return clamp(exp(-min_d / 11.0), 0.03, 1.0);
}

// @ashfox:generated-start terrainPom
// Generated from library/sdk/shader-core/terrainPom.core.glsl (gdshader); do not edit.
// Terrain macro variation: vertex-hoisted 24m/96m value noise shared by every terrain-array path.
float ashfoxCellHash(vec2 c) {
  return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
}

float ashfoxSmoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxCellHash(i);
  float b = ashfoxCellHash(i + vec2(1.0, 0.0));
  float c = ashfoxCellHash(i + vec2(0.0, 1.0));
  float d = ashfoxCellHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  float m24 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float m96 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
}
// @ashfox:generated-end terrainPom

// @ashfox:generated-start aerial
// Generated from library/sdk/shader-core/aerial.core.glsl (gdshader); do not edit.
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
  float k = max(heightFalloff, 0.0001);
  float h0 = max(camY - refY, 0.0);
  float dh = worldY - camY;
  float x = clamp(k * dh, -12.0, 12.0);
  float hTerm = abs(x) > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * exp(-clamp(k * h0, 0.0, 12.0)) * hTerm;
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(
  vec3 viewDir,
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff,
  float mistAltitude,
  float mistDensity,
  vec3 zenith,
  vec3 horizon,
  vec3 fogColor,
  vec3 sunDir,
  vec3 sunColor,
  float mieHalo,
  float skyAccess,
  float cameraSubterranean
) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  if (mistDensity > 0.0) {
    float mistFalloff = max(heightFalloff * 3.0, 0.04);
    float mistCam = max(camY - mistAltitude, 0.0);
    float mistDh = max(worldY - mistAltitude, 0.0) - mistCam;
    float mx = clamp(mistFalloff * mistDh, -12.0, 12.0);
    float mTerm = abs(mx) > 0.001 ? (1.0 - exp(-mx)) / mx : 1.0 - 0.5 * mx + mx * mx * 0.1666667;
    od += mistDensity * max(dist, 0.0) * exp(-clamp(mistFalloff * mistCam, 0.0, 12.0)) * mTerm;
  }
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float rayUp = clamp(viewDir.y, 0.0, 1.0);
  float skyLum = clamp(dot(horizon, vec3(0.2126, 0.7152, 0.0722)) * 2.2, 0.0, 1.0);
  vec3 skyGrad = mix(horizon, zenith, 1.0 - exp(-rayUp * 5.0));
  vec3 inscatter = mix(skyGrad, fogColor, 0.45);
  float sunDot = max(dot(viewDir, sunDir), 0.0);
  float miePhase = ashfoxAerialMiePhase(sunDot);
  inscatter += sunColor * miePhase * (0.14 + clamp(mieHalo, 0.0, 1.5) * 0.42) * skyLum;
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  inscatter = ashfoxAerialSubShadow(inscatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Terrain-array mid/far scatter palette (Godot 4, Unity 6) with the sun Mie lobe.
vec3 ashfoxAerialTerrainScatter(vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunColor, float sunDot, float farMix) {
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  return mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
}
// @ashfox:generated-end aerial

void vertex() {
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
	vAshfoxTView = vec3(dot(wv, voxel_t), dot(wv, voxel_b), max(abs(dot(wv, wn)), 0.25));
	v_view_t = normalize((VIEW_MATRIX * vec4(voxel_t, 0.0)).xyz);
	v_view_b = normalize((VIEW_MATRIX * vec4(voxel_b, 0.0)).xyz);

	vAshfoxMacroVal = ashfoxMacroValue(world_pos, macro_scales);

	float sky_access = ashfox_compute_sub_sky_access(world_pos);
	v_sky_access = sky_access;

	float fg_clear = smoothstep(36.0, 210.0, dist);
	float far_mix = smoothstep(210.0, 860.0, dist);
	float fog_den = max(fog_density, 0.0);
	float rayleigh_t = clamp(1.0 - exp(-max(dist - 36.0, 0.0) * fog_den * 1.15), 0.0, 0.88) * fg_clear * 0.88;
	float sun_dot = max(dot(-wv, normalize(sun_dir)), 0.0);
	vec3 scatter_col = ashfoxAerialTerrainScatter(sky_color, horizon_color, fog_color, sun_color, sun_dot, far_mix);
	float sub_mix = ashfoxAerialSubMix(sky_access, camera_subterranean_factor);
	scatter_col = ashfoxAerialSubShadow(scatter_col, sub_mix);
	float fog_d = dist * fog_den;
	float exp_fog = 1.0 - exp(-(fog_d * fog_d));
	float sub_fog = sub_mix * smoothstep(8.0, 52.0, dist);
	vAshfoxAerial = vec4(scatter_col, clamp(max(max(rayleigh_t, exp_fog), sub_fog), 0.0, 0.96));
}

vec2 ashfox_pom_arr_uv(vec2 base_uv, vec3 t_view, float dist, float layer) {
	float fade = 1.0 - smoothstep(pom_fade_start, pom_fade_end, dist);
	if (pom_enable < 0.5 || fade <= 0.002) {
		return base_uv;
	}
	float layers = mix(2.0, 3.0, 1.0 - clamp(abs(t_view.z), 0.0, 1.0));
	float layer_depth = 1.0 / layers;
	float cur_layer = 0.0;
	vec2 delta_uv = ((t_view.xy / t_view.z) * (pom_scale * fade)) / layers;
	vec2 cur_uv = base_uv;
	float cur_h = 1.0 - textureLod(ormh_arr, vec3(cur_uv, layer), 0.0).a;
	for (int i = 0; i < 3; i++) {
		if (float(i) >= layers || cur_layer >= cur_h) {
			break;
		}
		cur_uv -= delta_uv;
		cur_layer += layer_depth;
		cur_h = 1.0 - textureLod(ormh_arr, vec3(cur_uv, layer), 0.0).a;
	}
	vec2 prev_uv = cur_uv + delta_uv;
	float after_h = cur_h - cur_layer;
	float before_h = (1.0 - textureLod(ormh_arr, vec3(prev_uv, layer), 0.0).a) - (cur_layer - layer_depth);
	float denom = before_h - after_h;
	float w = clamp(-after_h / max(denom, 0.0001), 0.0, 1.0);
	return base_uv + clamp(mix(cur_uv, prev_uv, w) - base_uv, vec2(-0.02), vec2(0.02));
}

void fragment() {
	float layer = clamp(floor(UV2.y * 255.0 + 0.5), 0.0, float(textureSize(base_arr, 0).z - 1));
	float dist = v_cam_dist;
	bool far_tier = dist > pom_mid_max;
	vec2 sample_uv = (pom_enable > 0.5 && dist <= pom_fade_end) ? ashfox_pom_arr_uv(UV, vAshfoxTView, dist, layer) : UV;
	vec4 ormh = texture(ormh_arr, vec3(sample_uv, layer));
	float macro = vAshfoxMacroVal;
	vec3 macro_tint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
	vec3 col = texture(base_arr, vec3(sample_uv, layer)).rgb * (1.0 + 0.07 * macro) * macro_tint * v_sky_access;
	ALBEDO = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	if (!far_tier) {
		vec3 map_n = texture(norm_arr, vec3(sample_uv, layer)).rgb * 2.0 - 1.0;
		NORMAL = normalize(mat3(normalize(v_view_t), normalize(v_view_b), normalize(NORMAL)) * map_n);
	}
	ROUGHNESS = clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98);
	METALLIC = ormh.b;
	AO = texture(ao_lut, vec2(UV2.x, 0.5)).r * mix(1.0, ormh.r, 0.55) * v_sky_access;
}
