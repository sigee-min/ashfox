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
uniform vec3 aerial_horizon_base = vec3(0.18, 0.22, 0.28);
uniform vec3 aerial_horizon_rayleigh = vec3(0.0);
uniform vec3 aerial_horizon_mie = vec3(0.0);
uniform vec3 aerial_upper_rayleigh = vec3(0.0);
uniform float fog_density = 0.0012;
uniform float fog_height_falloff = 0.01;
uniform float fog_ref_y = 0.0;
uniform vec2 valley_mist = vec2(0.0, 0.0);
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
		vec3 base_world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
		vec3 world_disp = ashfoxFloraWindDisp(UV2, base_world.xz, flora_time, flora_amp, flora_freq, 1.0);
		VERTEX += ashfoxFloraLocalDisp(world_disp, MODEL_MATRIX[0].xyz, MODEL_MATRIX[1].xyz, MODEL_MATRIX[2].xyz);
	}
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_wet_world_pos = world_pos;
	v_wet_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	v_sky_exposure = scatter_instance_buffer ? INSTANCE_CUSTOM.x : entity_sky_exposure >= 0.0 ? entity_sky_exposure : (t_sway > 0.0 ? 1.0 : clamp(UV2.x, 0.0, 1.0));
	vAshfoxAerial = ashfoxEvalNativeAerial(cam_pos, world_pos, fog_ref_y, fog_density, fog_height_falloff, valley_mist, aerial_horizon_base, aerial_horizon_rayleigh, aerial_horizon_mie, aerial_upper_rayleigh, sun_dir, 1.0, camera_subterranean_factor);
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
	if (uAshfoxGiReady > 0.5) {
		vec4 ashfox_gi = ashfoxSampleVoxelGi(v_wet_world_pos);
		EMISSION += ALBEDO * ashfox_gi.rgb * ashfox_gi.a;
	}
	ALBEDO *= vec3(1.0) + baked_light.rgb * stage_light_scale;
	ROUGHNESS = rough;
}
