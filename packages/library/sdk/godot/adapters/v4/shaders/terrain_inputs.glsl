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
uniform vec3 aerial_horizon_base = vec3(0.18, 0.22, 0.28);
uniform vec3 aerial_horizon_rayleigh = vec3(0.0);
uniform vec3 aerial_horizon_mie = vec3(0.0);
uniform vec3 aerial_upper_rayleigh = vec3(0.0);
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
uniform sampler2D uAshfoxGiPacked : hint_default_black, filter_nearest, repeat_disable;
uniform vec2 uAshfoxGiAtlasSize = vec2(800.0, 80.0);
uniform float uAshfoxGiReady = 0.0;
uniform vec4 uAshfoxGiGrid = vec4(8.0, 1.0, 1.0, 8.0);
uniform vec4 uAshfoxGiOrigin = vec4(0.0, 0.0, 0.0, 0.0);
uniform mat4 uAshfoxGiInvWorld;
uniform vec4 uAshfoxGiBrickKeys[64];

vec4 ashfoxSampleVoxelGi(vec3 world_pos) {
	int count = int(uAshfoxGiOrigin.w + 0.5);
	if (uAshfoxGiReady <= 0.5 || count <= 0) { return vec4(0.0); }
	float core = max(uAshfoxGiGrid.x, 1.0);
	float halo = max(uAshfoxGiGrid.y, 0.0);
	float stride = core + halo * 2.0;
	float scale = max(uAshfoxGiGrid.z, 0.0001);
	float cols = max(uAshfoxGiGrid.w, 1.0);
	vec3 local_pos = (uAshfoxGiInvWorld * vec4(world_pos, 1.0)).xyz;
	vec3 cell_f = (local_pos - uAshfoxGiOrigin.xyz) / scale;
	vec3 brick_f = floor(cell_f / core);
	float slot = -1.0;
	for (int i = 0; i < 64; i++) {
		if (i >= count) { break; }
		vec4 entry = uAshfoxGiBrickKeys[i];
		vec3 d = entry.xyz - brick_f;
		if (dot(d, d) < 0.25) { slot = entry.w; break; }
	}
	if (slot < -0.5) { return vec4(0.0); }
	vec3 lc = floor(cell_f - brick_f * core) + halo;
	if (lc.x < 0.0 || lc.x >= stride || lc.y < 0.0 || lc.y >= stride || lc.z < 0.0 || lc.z >= stride) { return vec4(0.0); }
	float slice_w = stride * stride;
	vec2 tc = vec2(mod(slot, cols) * slice_w + lc.y * stride + lc.x, floor(slot / cols) * stride + lc.z);
	if (tc.x < 0.0 || tc.x >= uAshfoxGiAtlasSize.x || tc.y < 0.0 || tc.y >= uAshfoxGiAtlasSize.y) { return vec4(0.0); }
	return texture(uAshfoxGiPacked, (tc + vec2(0.5)) / max(uAshfoxGiAtlasSize, vec2(1.0)));
}

varying float v_sky_access;
varying float v_sky_exposure;
varying vec3 v_wet_world_pos;
varying vec3 v_wet_world_norm;
varying float vAshfoxMacroVal;
varying vec3 vAshfoxTView;
varying vec3 v_view_t;
varying vec3 v_view_b;
varying vec4 v_uv_footprint;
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
