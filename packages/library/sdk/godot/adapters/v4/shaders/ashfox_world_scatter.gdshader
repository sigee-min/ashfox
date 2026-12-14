shader_type spatial;
render_mode cull_back, fog_disabled;
// @ashfox:tuning
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap, repeat_enable;
uniform sampler2D normal_tex : hint_normal, filter_nearest_mipmap, repeat_enable;
uniform vec4 albedo_col = vec4(1.0);
uniform float flora_time = 0.0;
uniform float flora_amp = 0.10;
uniform float flora_freq = 1.15;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;
uniform float camera_subterranean_factor = 0.0;
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
instance uniform float entity_sky_exposure = -1.0;
instance uniform bool scatter_instance_buffer = false;
uniform bool actor_material = false;
uniform bool has_albedo = true;
uniform bool has_normal = true;
uniform float actor_roughness = 0.82;
uniform float actor_metallic = 0.0;
uniform float actor_normal_scale = 1.0;
uniform float actor_alpha_cutoff = 0.5;
uniform float actor_alpha_hash_scale = 1.0;
uniform bool actor_vertex_color = false;
uniform vec2 actor_uv_scale = vec2(1.0);
uniform vec2 actor_uv_offset = vec2(0.0);
uniform float actor_specular = 0.5;
uniform sampler2D actor_metallic_tex : hint_default_white, filter_nearest_mipmap, repeat_enable;
uniform bool actor_has_metallic_tex = false;
uniform int actor_metallic_channel = 0;
uniform sampler2D actor_roughness_tex : hint_default_white, filter_nearest_mipmap, repeat_enable;
uniform bool actor_has_roughness_tex = false;
uniform int actor_roughness_channel = 0;
uniform sampler2D actor_emission_tex : source_color, hint_default_black, filter_nearest_mipmap, repeat_enable;
uniform bool actor_has_emission_tex = false;
uniform vec4 actor_emission : source_color = vec4(0.0);
uniform float actor_emission_energy = 0.0;
uniform int actor_emission_operator = 0;
uniform sampler2D actor_ao_tex : hint_default_white, filter_nearest_mipmap, repeat_enable;
uniform bool actor_has_ao = false;
uniform int actor_ao_channel = 0;
uniform float actor_ao_light_affect = 0.0;
varying float v_sky_exposure;
varying vec3 v_wet_world_pos;
varying vec3 v_wet_world_norm;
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

// @ashfox:surface-host
varying vec4 voxel_face;
varying flat float atlas_slot;
varying vec4 voxel_optics;

void vertex() {
	baked_light = ashfoxBake(CUSTOM3);
	atlas_slot = CUSTOM2.x;
	voxel_face = surfaceFace(CUSTOM3.zw, CUSTOM1);
	float t_sway = actor_material ? 0.0 : UV2.y;
	if (t_sway > 0.0) {
		float h_packed = floor(UV2.x);
		float phase01 = UV2.x - h_packed;
		float blade_h = max(0.15, h_packed * 0.015625);
		float inst_phase = fract(MODEL_MATRIX[3].x * 0.11 + MODEL_MATRIX[3].z * 0.08);
		float root_phase = fract(phase01 + inst_phase) * 6.2831853;
		float t_wind = flora_time * flora_freq;
		float gust = (0.32 + 0.68 * sin(t_wind + root_phase)) * (0.72 + 0.28 * sin(t_wind * 0.41 + root_phase * 1.7));
		float flutter = 0.24 * sin(t_wind * 1.73 + root_phase * 3.17);
		float bend_w = t_sway * t_sway;
		float y_arm = blade_h * t_sway;
		vec2 raw_disp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (flora_amp * blade_h * bend_w);
		float max_horiz = 0.34 * y_arm;
		float raw_len = length(raw_disp);
		vec2 disp_xz = raw_disp * (max_horiz / (max_horiz + raw_len));
		float dy_world = -y_arm + sqrt(max(0.0, y_arm * y_arm - dot(disp_xz, disp_xz)));
		vec3 world_disp = vec3(disp_xz.x, dy_world, disp_xz.y);
		vec3 c0 = MODEL_MATRIX[0].xyz;
		vec3 c1 = MODEL_MATRIX[1].xyz;
		vec3 c2 = MODEL_MATRIX[2].xyz;
		VERTEX += vec3(
			dot(world_disp, c0) / max(1e-8, dot(c0, c0)),
			dot(world_disp, c1) / max(1e-8, dot(c1, c1)),
			dot(world_disp, c2) / max(1e-8, dot(c2, c2))
		);
	}
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_wet_world_pos = world_pos;
	v_wet_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	v_sky_exposure = scatter_instance_buffer ? INSTANCE_CUSTOM.x : entity_sky_exposure >= 0.0 ? entity_sky_exposure : (t_sway > 0.0 ? 1.0 : clamp(UV2.x, 0.0, 1.0));
	vec3 aerial_vec = world_pos - cam_pos;
	float aerial_dist = length(aerial_vec);
	vec3 aerial_dir = aerial_vec / max(aerial_dist, 0.0001);
	float fg_clear = smoothstep(36.0, 210.0, aerial_dist);
	float far_mix = smoothstep(210.0, 860.0, aerial_dist);
	float fog_den = max(fog_density, 0.0);
	float rayleigh_t = clamp(1.0 - exp(-max(aerial_dist - 36.0, 0.0) * fog_den * 1.15), 0.0, 0.88) * fg_clear * 0.88;
	vec3 mid_steel = mix(sky_color * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon_color, 0.28), 0.54);
	vec3 far_haze = mix(mix(vec3(0.58, 0.74, 0.92), horizon_color, 0.65), fog_color, 0.42);
	vec3 scatter_col = mix(mid_steel, far_haze, far_mix);
	float m = max(dot(aerial_dir, normalize(sun_dir)), 0.0);
	float m2 = m * m;
	float m4 = m2 * m2;
	float m8 = m4 * m4;
	float m24 = m8 * m8 * m8;
	scatter_col += sun_color * (m4 * 0.42 + m24 * 0.38) * 0.28 * far_mix;
	vec3 sub_shadow = vec3(0.0024, 0.0034, 0.0056);
	float sub_mix = clamp(camera_subterranean_factor * 0.85, 0.0, 1.0);
	scatter_col = mix(scatter_col, sub_shadow, sub_mix);
	float fog_d = aerial_dist * fog_den;
	float exp_fog = 1.0 - exp(-(fog_d * fog_d));
	vAshfoxAerial = vec4(scatter_col, clamp(max(rayleigh_t, exp_fog), 0.0, 0.96));
}

float actor_channel(vec4 value, int channel) {
	if (channel == 4) {
		return dot(value.rgb, vec3(0.333333));
	}
	return value[channel];
}

void fragment() {
	sun_transmission = 1.0;
	vec2 uv = actor_material ? UV * actor_uv_scale + actor_uv_offset : UV;
	vec4 d;
	uvec4 kinds;
	uint seed;
	uint mode;
	vec2 dx = dFdx(uv);
	vec2 dy = dFdy(uv);
	float layer = surfaceAtlas(atlas_slot,uv,v_wet_world_pos,normalize(v_wet_world_norm),voxel_face,dx,dy,d,kinds,seed,mode);
	voxel_optics = vec4(0.04,0.0,0.0,1.0);
	vec4 c = layer >= 0.0 && has_albedo ? textureGrad(albedo_tex,uv,dx,dy)*albedo_col :
        (has_albedo ? texture(albedo_tex, uv) : vec4(1.0)) * albedo_col;
	if (!actor_material || actor_vertex_color) { c *= COLOR; }
	vec3 col = c.rgb;
	float rough = actor_material ? actor_roughness : 0.82;
	float metallic = actor_material ? actor_metallic : 0.0;
	if (actor_material) {
		if (actor_has_roughness_tex) { rough *= actor_channel((layer >= 0.0 ? textureGrad(actor_roughness_tex, uv, dx, dy) : texture(actor_roughness_tex, uv)), actor_roughness_channel); }
		if (actor_has_metallic_tex) { metallic *= actor_channel((layer >= 0.0 ? textureGrad(actor_metallic_tex, uv, dx, dy) : texture(actor_metallic_tex, uv)), actor_metallic_channel); }
		SPECULAR = actor_specular;
		vec3 em = actor_has_emission_tex ? (layer >= 0.0 ? textureGrad(actor_emission_tex, uv, dx, dy) : texture(actor_emission_tex, uv)).rgb : vec3(0.0);
		EMISSION = (actor_emission_operator == 0 ? actor_emission.rgb + em : actor_emission.rgb * (actor_has_emission_tex ? em : vec3(1.0))) * actor_emission_energy;
		if (actor_has_ao) {
			AO = actor_channel((layer >= 0.0 ? textureGrad(actor_ao_tex, uv, dx, dy) : texture(actor_ao_tex, uv)), actor_ao_channel);
			AO_LIGHT_AFFECT = actor_ao_light_affect;
		}
	}
	vec3 wn = normalize(v_wet_world_norm);
	vec2 tilt = vec2(0.0);
	if (layer >= 0.0) {
		vec4 offsets;
		vec4 optics = surfaceFinish(v_wet_world_pos,wn,length(VERTEX),layer,d,kinds,voxel_face,surfaceMacro(v_wet_world_pos),col,rough,offsets);
		tilt = offsets.xy + offsets.zw;
		SPECULAR = optics.x < 0.0 ? 0.5 : sqrt(optics.x / 0.16);
		metallic = optics.x < 0.0 ? 1.0 : 0.0;
		voxel_optics = optics;
		CLEARCOAT = optics.z;
		CLEARCOAT_ROUGHNESS = optics.w;
	}
	float wet_mask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
	float puddle_mask = 0.0;
	if (wet_mask > 0.0) {
		float cavity = ashfoxValueNoise(v_wet_world_pos.xz * 0.35);
		puddle_mask = actor_material ? 0.0 : ashfoxWetPuddleMask(wet_mask, uAshfoxPuddleCoverage, cavity, wn.y);
		ashfoxApplyWetnessPbr(
			col,
			rough,
			wn,
			wet_mask,
			puddle_mask,
			0.75 * (1.0 - metallic),
			vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
		);
		if (puddle_mask > 0.001 && uAshfoxRainIntensity > 0.001) {
			vec3 rip_n = ashfoxWetRippleNormal(v_wet_world_pos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
			wn = normalize(mix(wn, rip_n, clamp(puddle_mask * 0.45, 0.0, 0.45)));
		}
		if (puddle_mask > 0.001) {
			SPECULAR = mix(0.5, 0.82, puddle_mask);
		}
	}
	ALBEDO = actor_material ? col : mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	if (has_normal) {
		vec3 sampled = textureGrad(normal_tex,uv,dx,dy).rgb;
		sampled.xy = surfaceNormal(sampled.xy*2.0-1.0,seed,mode)*0.5+0.5;
		NORMAL_MAP = sampled;
		NORMAL_MAP_DEPTH = actor_normal_scale;
	}
	if (puddle_mask > 0.001) {
		float flatten = clamp(puddle_mask * ASHFOX_WET_NORMAL_FLATTEN, 0.0, 1.0);
		NORMAL_MAP_DEPTH = 1.0 - flatten;
		vec3 wet_view_n = normalize((VIEW_MATRIX * vec4(wn, 0.0)).xyz);
		NORMAL = normalize(mix(NORMAL, wet_view_n, flatten));
	}
	NORMAL = normalize(NORMAL + TANGENT * tilt.x + BINORMAL * tilt.y);
	METALLIC = metallic;
	EMISSION += ALBEDO * baked_light.a * block_light_rgb * block_light_gain;
	ALBEDO *= vec3(1.0) + baked_light.rgb * stage_light_scale;
	ROUGHNESS = rough;
}
