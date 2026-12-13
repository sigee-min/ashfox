shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, specular_schlick_ggx, fog_disabled;
// @ashfox:tuning

uniform sampler2D ripple_map : hint_normal, repeat_enable;
uniform sampler2D reflection_tex : source_color, filter_linear;
uniform sampler2D depth_texture : hint_depth_texture, filter_linear_mipmap;
uniform sampler2D screen_texture : hint_screen_texture, filter_linear_mipmap;
// screen_texture is always bound: the refracted body carries RGB Beer-Lambert, so composite opaque.
const float ASHFOX_WATER_HAS_SCENE_COLOR = 1.0;
uniform float has_planar_refl = 0.0;
uniform mat4 refl_vp = mat4(1.0);
uniform float water_plane_y = 0.0;
uniform float underwater_factor : hint_range(0.0, 1.0) = 0.0;
uniform float flow_speed : hint_range(0.0, 10.0) = ASHFOX_WATER_FLOW_SPEED;
uniform float clarity : hint_range(0.0, 1.0) = ASHFOX_WATER_CLARITY;
uniform float wave_height : hint_range(0.0, 3.0) = ASHFOX_WATER_WAVE_HEIGHT;
uniform float refraction : hint_range(0.0, 2.0) = ASHFOX_WATER_REFRACTION;
uniform float foam_strength : hint_range(0.0, 2.0) = ASHFOX_WATER_FOAM_STRENGTH;
uniform float caustics_strength : hint_range(0.0, 2.0) = ASHFOX_WATER_CAUSTICS_STRENGTH;
uniform float god_ray_strength : hint_range(0.0, 2.0) = ASHFOX_WATER_GOD_RAY_STRENGTH;
uniform float underwater_clarity : hint_range(0.0, 1.0) = ASHFOX_WATER_UNDERWATER_CLARITY;
uniform float water_time = 0.0;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.36, 0.58, 0.83);
uniform vec3 horizon_color : source_color = vec3(0.78, 0.87, 0.96);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;
uniform float camera_subterranean_factor = 0.0;
instance uniform float has_sky_exposure = 0.0;
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
uniform float uAshfoxReflectionTier = 1.0;
uniform float sub_opening_count = 0.0;
uniform vec4 sub_openings[32];
uniform float sub_zone_count = 0.0;
uniform vec4 sub_zones_xz[16];
uniform vec4 sub_zones_y[16];

varying vec3 v_world_pos;
varying vec3 v_world_norm;
varying vec4 v_refl_clip;
varying float v_wave_crest;
varying float v_marine;
varying float v_sky_access;
varying float v_sky_exposure;
varying vec4 vAshfoxAerial;

float ashfox_water_sky_access(vec3 wp) {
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

// @ashfox:generated-start waterMotion
// Generated from packages/library/sdk/shader-core/waterMotion.core.glsl (gdshader); do not edit.
// XZ in glTF world metres. Projection (1,0,0) selects displacement,
// (0,1,0) and (0,0,1) its analytic partials at fixed local parameters.
vec3 ashfoxSwell(vec2 p, vec2 dir, float k, float travel, float steep, float weight, vec2 gain, vec3 projection) {
  float phase = k * (dot(dir, p) - travel);
  float s = sin(phase);
  float c = cos(phase);
  float gradient = k * dot(dir, projection.yz);
  float lateral = steep * gain.y * (projection.x * c - gradient * s) / k;
  float height = 0.032 * weight * gain.x * (projection.x * s + gradient * c);
  return vec3(dir.x * lateral, height, dir.y * lateral);
}

float ashfoxChop(vec2 p, vec2 axis, float travel, vec3 projection) {
  float phase = dot(axis, p) - travel;
  return projection.x * sin(phase) + dot(axis, projection.yz) * cos(phase);
}

// _WATER_DEPTH = round(metres * 64) + marine. _WATER_MOTION = height,
// choppiness and clock multiplier. Cascade XY carries crest and fall.
vec3 ashfoxWaterMotion(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds, vec3 projection) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
  float chop = clamp(motion.y / 0.35, 0.15, 3.0);
  float t = seconds * motion.z;
  vec2 gain = vec2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
  vec3 disp = ashfoxSwell(p, vec2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, projection);
  disp += ashfoxSwell(p, vec2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, projection);
  disp += ashfoxSwell(p, vec2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, projection);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  float a = ashfoxChop(p, dir * 2.4 + side * 1.1, t * 3.8, projection);
  float b = ashfoxChop(p, dir * 4.3 - side * 1.7, t * 5.2, projection);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale;
  return disp + vec3(0.0, (a * 0.62 + b * 0.38) * 0.011 * river * chop, 0.0);
}

vec3 ashfoxWaterNormal(vec3 n, vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds) {
  vec3 dx = vec3(1.0, 0.0, 0.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 1.0, 0.0));
  vec3 dz = vec3(0.0, 0.0, 1.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 0.0, 1.0));
  return normalize(n + (cross(dz, dx) - vec3(0.0, 1.0, 0.0)) * n.y);
}
// @ashfox:generated-end waterMotion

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
// @ashfox:generated-start waterOptics
// Generated from packages/library/sdk/shader-core/waterOptics.core.glsl (gdshader); do not edit.
// Physically based water optics: Beer-Lambert extinction, sun/sky irradiance, Schlick Fresnel, GGX + Toksvig.
vec3 ashfoxBeerLambert(vec3 extinctionPerMeter, float depthMeters) {
  return exp(-extinctionPerMeter * max(depthMeters, 0.0));
}

// Per-channel Beer-Lambert transmittance over the view and refracted sun paths.
vec3 ashfoxWaterTransmittance(vec3 rgbExtinction, float viewPathM, float sunPathM) {
  vec3 ext = max(rgbExtinction, vec3(0.0));
  return exp(-ext * (max(viewPathM, 0.0) + max(sunPathM, 0.0)));
}

// Single-scatter equilibrium radiance from scatter albedo and sun/sky irradiance.
vec3 ashfoxWaterSingleScatter(vec3 scatterAlbedo, vec3 sunIrradiance, vec3 skyIrradiance) {
  return max(scatterAlbedo, vec3(0.0)) * (max(skyIrradiance, vec3(0.0)) + max(sunIrradiance, vec3(0.0)));
}

float ashfoxSchlickFresnel(float cosTheta, float f0, float fresnelMax) {
  float m = 1.0 - clamp(cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return min(f0 + (1.0 - f0) * m2 * m2 * m, fresnelMax);
}

float ashfoxGgxToksvigSpec(vec3 n, vec3 v, vec3 l, float roughness, float viewDistMeters, vec2 toksvigDistGain) {
  float fade = clamp(viewDistMeters / max(toksvigDistGain.x, 0.001), 0.0, 1.0);
  float rough = clamp(roughness + toksvigDistGain.y * fade, 0.0, 1.0);
  float a = max(rough * rough, 0.002);
  float nl = dot(n, l);
  float nv = dot(n, v);
  vec3 hv = v + l;
  float hh = dot(hv, hv);
  if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
    return 0.0;
  }
  float nh = clamp(dot(n, hv) / sqrt(hh), 0.0, 1.0);
  nl = min(nl, 1.0);
  nv = max(min(nv, 1.0), 0.0001);
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  float vis = 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
  return a2 / (3.14159265 * d * d) * vis * nl;
}

float ashfoxSoftShoulderCap(float x, float shoulder, float cap) {
  if (x <= shoulder) {
    return x;
  }
  float range = max(cap - shoulder, 0.0001);
  return shoulder + range * (1.0 - exp(-(x - shoulder) / range));
}

// Solar irradiance reaching the water: fades through civil twilight and is exactly zero at night.
vec3 ashfoxSunIrradiance(vec3 sunColor, float sunHeight) {
  return sunColor * smoothstep(-0.04, 0.25, sunHeight);
}

vec3 ashfoxWaterIrradiance(vec3 skyIrradiance, vec3 sunIrradiance, float sunNdotL) {
  return skyIrradiance + sunIrradiance * clamp(sunNdotL, 0.0, 1.0);
}

vec3 ashfoxWaterExtinction(vec3 riverExtinction, vec3 marineExtinction, float marine, float clarity01) {
  return mix(riverExtinction, marineExtinction, clamp(marine, 0.0, 1.0)) * (1.35 - 0.85 * clamp(clarity01, 0.0, 1.0));
}

vec3 ashfoxWaterInScatter(vec3 shallowScatter, vec3 deepScatter, vec3 irradiance, vec3 transmit) {
  return mix(deepScatter, shallowScatter, clamp(transmit.y, 0.0, 1.0)) * irradiance;
}

vec3 ashfoxBeerLambertBody(vec3 background, vec3 inScatter, vec3 transmit) {
  return background * transmit + inScatter * (1.0 - transmit);
}

vec3 ashfoxWaterSss(vec3 v, vec3 l, vec3 sunIrradiance, vec3 tint, float weight) {
  vec3 lift = l + vec3(0.0, 0.35, 0.0);
  float liftLen = max(sqrt(dot(lift, lift)), 0.0001);
  float core = clamp(dot(-v, l), 0.0, 1.0);
  float halo = clamp(dot(-v, lift) / liftLen, 0.0, 1.0);
  float phase = core * core * core * core * 0.68 + pow(halo, 2.5) * 0.32;
  return tint * sunIrradiance * (phase * max(weight, 0.0));
}

float ashfoxWaterSurfaceAlpha(vec3 transmit, float reflectance, float minAlpha) {
  float opacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return clamp(opacity + clamp(reflectance, 0.0, 1.0) * (1.0 - opacity), minAlpha, 0.98);
}

// Final straight-alpha water colour. With a refracted scene colour (hasSceneColor = 1) the body
// already carries the RGB Beer-Lambert transmission of the displaced background, so the surface
// is written opaque and the transmission is applied exactly once. Without one, the undisplaced
// framebuffer is attenuated by the blend and the body adds only its own in-scatter coverage.
vec3 ashfoxWaterComposite(vec3 body, vec3 reflection, vec3 transmit, float reflectance, float surfaceAlpha, float hasSceneColor) {
  float f = clamp(reflectance, 0.0, 1.0);
  if (hasSceneColor > 0.5) {
    return mix(body, reflection, f);
  }
  float bodyOpacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return (reflection * f + body * bodyOpacity * (1.0 - f)) / max(surfaceAlpha, 0.001);
}

float ashfoxWaterCompositeAlpha(float surfaceAlpha, float hasSceneColor) {
  if (hasSceneColor > 0.5) {
    return 1.0;
  }
  return surfaceAlpha;
}

// Opaque scene composite for a surface written with blending disabled. The shaded surface (its body
// already carries the RGB Beer-Lambert transmission of the refracted bed) covers the coverage share
// of the pixel; the undisplaced scene colour captured after opaques shows through the remainder.
vec3 ashfoxWaterSceneComposite(vec3 surface, vec3 scene, float coverage) {
  return mix(scene, surface, clamp(coverage, 0.0, 1.0));
}
// @ashfox:generated-end waterOptics
// @ashfox:generated-start waterSurface
// Generated from packages/library/sdk/shader-core/waterSurface.core.glsl (gdshader); do not edit.
// Water surface v2 kernels: thickness-scaled refraction, sun-driven cellular caustics, and procedural foam.
// Requires noise and waterOptics.

// Screen-space refraction offset in pixels: grows with water thickness, clamped to maxPx, zero at contact.
vec2 ashfoxWaterRefractOffset(vec3 normalTS, float thicknessM, float strength, float maxPx) {
  float t = max(thicknessM, 0.0);
  float s = max(strength, 0.0);
  float cap = max(maxPx, 0.0);
  if (t <= 0.0 || s <= 0.0 || cap <= 0.0) {
    return vec2(0.0, 0.0);
  }
  float depthScale = 1.0 - exp(-t * 0.85);
  vec2 raw = normalTS.xz * (depthScale * s * cap);
  float len = sqrt(dot(raw, raw));
  if (len > cap) {
    return raw * (cap / len);
  }
  return raw;
}

// Single-octave cellular Voronoi ridge pattern for sun-driven caustics.
float ashfoxWaterCausticCell(vec2 p, float time) {
  vec2 cellBase = floor(p);
  vec2 fracP = fract(p);
  float minDistSq = 4.0;
  for (int iy = 0; iy < 3; iy++) {
    for (int ix = 0; ix < 3; ix++) {
      vec2 offset = vec2(float(ix) - 1.0, float(iy) - 1.0);
      vec2 cell = cellBase + offset;
      float h1 = ashfoxHash21(cell);
      float h2 = ashfoxHash21(cell + vec2(37.2, 17.9));
      vec2 jitter = vec2(sin(time * 0.9 + h1 * 6.2831853), cos(time * 0.8 + h2 * 6.2831853)) * 0.38;
      vec2 delta = offset + vec2(0.5, 0.5) + jitter - fracP;
      minDistSq = min(minDistSq, dot(delta, delta));
    }
  }
  return pow(clamp(sqrt(minDistSq) * 1.15, 0.0, 1.0), 3.2);
}

// Animated pattern in water-surface coordinates, also visible from below.
float ashfoxWaterCausticPattern(vec2 surfXZ, float time, float octaves) {
  float c0 = ashfoxWaterCausticCell(surfXZ * 0.85 + vec2(time * 0.08, -time * 0.06), time);
  float pattern = c0;
  if (octaves >= 1.5) {
    float c1 = ashfoxWaterCausticCell(surfXZ * 1.65 + vec2(-time * 0.11, time * 0.09) + vec2(11.3, 7.1), time * 1.25);
    pattern = c0 * 0.62 + c1 * 0.38;
  }
  return pattern;
}

// Sun-driven bed caustics: Snell-projects bedWorld to surfaceY along refracted sunDir (n = 1.333),
// evaluates 1 or 2 cellular octaves, and scales by sun N.L, daylight, and sun-path Beer-Lambert.
vec3 ashfoxWaterSunCausticsOctaves(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction, float octaves) {
  float depthM = surfaceY - bedWorld.y;
  if (depthM <= 0.0 || strength <= 0.0 || sunDir.y <= 0.0) {
    return vec3(0.0);
  }
  float sunNdotL = clamp(sunDir.y, 0.0, 1.0);
  float daylight = smoothstep(0.0, 0.22, sunDir.y);
  vec2 refrHoriz = sunDir.xz * 0.7501875;
  float refrY = sqrt(max(1.0 - dot(refrHoriz, refrHoriz), 0.06));
  float sunPathM = depthM / refrY;
  vec2 surfXZ = bedWorld.xz + refrHoriz * sunPathM;
  float pattern = ashfoxWaterCausticPattern(surfXZ, time, octaves);
  float shoreFade = smoothstep(0.0, 0.06, depthM);
  vec3 sunTransmit = ashfoxBeerLambert(max(rgbExtinction, vec3(0.0)), sunPathM);
  return sunTransmit * (pattern * strength * sunNdotL * daylight * shoreFade);
}

vec3 ashfoxWaterSunCaustics(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction) {
  return ashfoxWaterSunCausticsOctaves(bedWorld, surfaceY, sunDir, time, strength, rgbExtinction, 2.0);
}

// Procedural contact, flow-advected trail, and wave-crest foam; zero in open deep water away from crests.
float ashfoxWaterFoam(float depthDiffM, vec2 flowUv, float time, float crest, float style, float strength, float bandM, float persistenceS) {
  if (style < 0.5 || strength <= 0.0) {
    return 0.0;
  }
  float depth = max(depthDiffM, 0.0);
  float band = max(bandM, 0.02);
  float persist = clamp(persistenceS / 1.8, 0.25, 2.5);
  float drift = 1.0 / persist;
  float isSurf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
  float isRapids = smoothstep(2.0, 3.0, style);
  float contactMask = 1.0 - smoothstep(0.0, band, depth);
  float trailMaxM = band * (1.0 + 0.65 * persist);
  float trailEnv = (1.0 - smoothstep(band * 0.2, trailMaxM, depth)) * smoothstep(0.0, band * 0.15, depth);
  float crestThresh = 0.48 - isSurf * 0.12 - isRapids * 0.16;
  float crestEnv = smoothstep(crestThresh, 0.92, clamp(crest, 0.0, 1.0));
  if (contactMask <= 0.0 && trailEnv <= 0.0 && crestEnv <= 0.0) {
    return 0.0;
  }
  float contactFoam = 0.0;
  float crestFoam = 0.0;
  if (contactMask > 0.0 || crestEnv > 0.0) {
    float n1 = ashfoxValueNoise(flowUv * 4.5 + vec2(time * 0.26, -time * 0.19) * drift);
    if (contactMask > 0.0) {
      float n2 = ashfoxValueNoise(flowUv * 11.0 - vec2(time * 0.17, time * 0.14) * drift);
      float innerEdge = 1.0 - smoothstep(0.0, band * 0.32, depth);
      contactFoam = contactMask * smoothstep(0.38, 0.80, n1 * 0.55 + n2 * 0.45 + innerEdge * 0.42);
    }
    crestFoam = crestEnv * smoothstep(0.42, 0.78, n1) * (0.45 + isSurf * 0.45 + isRapids * 0.55);
  }
  float trailFoam = 0.0;
  if (trailEnv > 0.0) {
    float trailN = ashfoxValueNoise(flowUv * 7.5 - vec2(time * 0.45, time * 0.28));
    float trailThresh = 0.56 - 0.08 * clamp(persist - 1.0, 0.0, 1.5);
    trailFoam = trailEnv * smoothstep(trailThresh, 0.88, trailN) * (0.45 + 0.35 * isRapids + 0.20 * isSurf);
  }
  float combined = max(max(contactFoam * (1.0 + isSurf * 0.30), trailFoam), crestFoam);
  return clamp(combined * strength, 0.0, 1.0);
}
// @ashfox:generated-end waterSurface

// @ashfox:generated-start waterCausticsV1
// Generated from packages/library/sdk/shader-core/waterCausticsV1.core.glsl (gdshader); do not edit.
// Live caustics for Godot and Unity until the Water Optics v2 runtime bindings land.
float ashfoxWaterCaustics(vec2 worldXZ, float time, float strength, float depthMeters) {
  vec2 p = worldXZ * 0.35;
  float w1 = sin(p.x * 3.1 + time * 1.3) * cos(p.y * 2.7 - time * 0.9);
  float w2 = sin((p.x + p.y) * 4.3 - time * 1.7);
  float c = pow(clamp(0.5 + 0.25 * (w1 + w2), 0.0, 1.0), 6.0);
  return c * strength * exp(-0.35 * max(depthMeters, 0.0));
}
// @ashfox:generated-end waterCausticsV1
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

float fbm2(vec2 p) {
	float v = 0.55 * ashfoxValueNoise(p);
	v += 0.30 * ashfoxValueNoise(p * 2.13 + vec2(3.7, 1.9));
	v += 0.15 * ashfoxValueNoise(p * 4.31 - vec2(2.3, 5.1));
	return v;
}

float wave_height_fn(vec2 p) {
	vec2 p_macro = p * 0.55;
	vec2 warp = vec2(ashfoxValueNoise(p_macro * 0.72), ashfoxValueNoise(p_macro * 0.72 + vec2(7.3, 13.1))) * 0.85;
	vec2 rm = mat2(vec2(0.8, -0.6), vec2(0.6, 0.8)) * (p_macro + warp);
	float macro = ashfoxValueNoise(rm * 1.45) * 0.62 + ashfoxValueNoise(p_macro * 1.15 - warp * 0.5) * 0.38;
	vec2 p_cap = p * 2.25 + warp * 0.65;
	vec2 rc = mat2(vec2(0.68, 0.73), vec2(-0.73, 0.68)) * p_cap;
	float cap = ashfoxValueNoise(rc * 2.3) * 0.34 + ashfoxValueNoise(p_cap * 3.9 + vec2(3.1, -5.7)) * 0.18;
	return macro + cap;
}

vec2 proc_wave_grad(vec2 p) {
	float eps = 0.07;
	float h0 = wave_height_fn(p);
	float hx = wave_height_fn(p + vec2(eps, 0.0));
	float hz = wave_height_fn(p + vec2(0.0, eps));
	return vec2(h0 - hx, h0 - hz) / eps;
}

void vertex() {
	vec3 wp = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	vec3 wn = normalize(MODEL_NORMAL_MATRIX * NORMAL);
	vec3 disp = ashfoxWaterMotion(wp.xz, CUSTOM1.xy, CUSTOM1.z, CUSTOM2.zw, vec3(CUSTOM2.xy, CUSTOM1.w), water_time, vec3(1.0, 0.0, 0.0));
	wn = ashfoxWaterNormal(wn, wp.xz, CUSTOM1.xy, CUSTOM1.z, CUSTOM2.zw, vec3(CUSTOM2.xy, CUSTOM1.w), water_time);
	VERTEX += (inverse(MODEL_MATRIX) * vec4(disp, 0.0)).xyz;
	v_wave_crest = clamp(disp.y / max(0.032 * CUSTOM2.x, 0.001), 0.0, 1.0);
	v_marine = fract(CUSTOM1.z);
	v_world_pos = wp + disp;
	v_world_norm = wn;
	v_refl_clip = refl_vp * vec4(v_world_pos, 1.0);
	float sky_access = ashfox_water_sky_access(v_world_pos);
	v_sky_access = sky_access;
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : sky_access;
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 aerial_vec = v_world_pos - cam_pos;
	float aerial_dist = length(aerial_vec);
	vec3 aerial_dir = aerial_vec / max(aerial_dist, 0.0001);
	float fg_clear = smoothstep(ASHFOX_AERIAL_NEAR_M, ASHFOX_AERIAL_MID_M, aerial_dist);
	float far_mix = smoothstep(ASHFOX_AERIAL_MID_M, ASHFOX_AERIAL_FAR_M, aerial_dist);
	float fog_den = max(fog_density, 0.0);
	float rayleigh_t = clamp(1.0 - exp(-max(aerial_dist - ASHFOX_AERIAL_NEAR_M, 0.0) * fog_den * 1.15), 0.0, 0.88) * fg_clear * ASHFOX_AERIAL_RAYLEIGH_GAIN;
	vec3 mid_steel = mix(sky_color * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon_color, 0.28), 0.54);
	vec3 far_haze = mix(mix(vec3(0.58, 0.74, 0.92), horizon_color, 0.65), fog_color, 0.42);
	vec3 scatter_col = mix(mid_steel, far_haze, far_mix);
	float m = max(dot(aerial_dir, normalize(sun_dir)), 0.0);
	float m2 = m * m;
	float m4 = m2 * m2;
	float m8 = m4 * m4;
	float m24 = m8 * m8 * m8;
	scatter_col += sun_color * (m4 * 0.42 + m24 * 0.38) * ASHFOX_AERIAL_MIE_GAIN * far_mix;
	vec3 sub_shadow = vec3(0.0024, 0.0034, 0.0056);
	float sub_mix = clamp(max(1.0 - sky_access, camera_subterranean_factor * 0.85), 0.0, 1.0);
	scatter_col = mix(scatter_col, sub_shadow, sub_mix);
	float fog_d = aerial_dist * fog_den;
	float exp_fog = 1.0 - exp(-(fog_d * fog_d));
	vAshfoxAerial = vec4(scatter_col, clamp(max(rayleigh_t, exp_fog), 0.0, 0.96));
}

void sample_flow_normals(vec2 uv_coord, vec2 world_xz, vec2 flow_vec, float t, out vec3 out_surf_n, out vec3 out_sparkle_n) {
	float speed = length(flow_vec);
	if (speed < 0.04) {
		vec3 tn = texture(ripple_map, uv_coord + vec2(t * 0.015, -t * 0.011)).xyz * 2.0 - 1.0;
		vec2 proc_grad = proc_wave_grad(world_xz + vec2(t * 0.12, -t * 0.09));
		out_surf_n = normalize(vec3(tn.x * 0.48 + proc_grad.x * 0.16, 1.0, tn.y * 0.48 + proc_grad.y * 0.16));
		out_sparkle_n = normalize(vec3(tn.x * 0.85 + proc_grad.x * 0.30, 1.0, tn.y * 0.85 + proc_grad.y * 0.30));
		return;
	}
	float flow_mix = smoothstep(0.02, 0.25, speed);
	vec2 flow_dir = speed > 0.02 ? flow_vec / speed : normalize(vec2(0.83, -0.56));
	vec2 flow_perp = vec2(-flow_dir.y, flow_dir.x);
	vec2 adv_vec = mix(flow_dir * 0.24, flow_vec, flow_mix);
	float p0 = fract(t * ASHFOX_WATER_FLOW_PHASE_RATE);
	float p1 = fract(p0 + 0.5);
	float blend = abs(2.0 * p0 - 1.0);
	vec2 uv_a = uv_coord - adv_vec * (p0 * 0.85);
	vec2 uv_b = uv_coord - adv_vec * (p1 * 0.85) + vec2(0.37, 0.61);
	vec3 n_a = texture(ripple_map, uv_a).xyz * 2.0 - 1.0;
	vec3 n_b = texture(ripple_map, uv_b).xyz * 2.0 - 1.0;
	vec3 tn = normalize(mix(n_a, n_b, blend));

	float along = dot(world_xz, flow_dir);
	float across = dot(world_xz, flow_perp);
	float kx = mix(1.0, ASHFOX_WATER_FLOW_ALONG_FREQ, flow_mix);
	float ky = mix(1.0, ASHFOX_WATER_FLOW_ACROSS_FREQ, flow_mix);
	float stride = mix(2.4, ASHFOX_WATER_FLOW_STRIDE_M, flow_mix);
	vec2 f_a = vec2((along - p0 * stride) * kx, across * ky);
	vec2 f_b = vec2((along - p1 * stride) * kx + 5.3, across * ky - 3.7);
	vec2 g_flow = mix(proc_wave_grad(f_a), proc_wave_grad(f_b), blend);
	vec2 proc_grad = flow_dir * (g_flow.x * kx) + flow_perp * (g_flow.y * ky);
	float cap_boost = 1.0 + min(speed, 2.5) * 0.18;
	out_surf_n = normalize(vec3(tn.x * 0.48 + proc_grad.x * 0.16 * cap_boost, 1.0, tn.y * 0.48 + proc_grad.y * 0.16 * cap_boost));
	out_sparkle_n = normalize(vec3(tn.x * 0.85 + proc_grad.x * 0.30 * cap_boost, 1.0, tn.y * 0.85 + proc_grad.y * 0.30 * cap_boost));
}

vec3 sample_sky_fallback(vec3 refl_dir, vec3 l_dir) {
	float up = clamp(refl_dir.y, 0.0, 1.0);
	vec3 sky_band = mix(horizon_color, sky_color, pow(up, 0.52));
	vec3 zenith_band = mix(sky_band, sky_color * 0.72, smoothstep(0.42, 0.95, up));
	vec3 horizon_band = mix(zenith_band, horizon_color * 1.05, exp(-up * 16.0) * 0.44);
	vec3 refl_col = mix(horizon_band, horizon_color * 0.44, smoothstep(0.0, -0.28, refl_dir.y));
	float r_dot_l = max(dot(refl_dir, l_dir), 0.0);
	refl_col += sun_color * (pow(r_dot_l, 12.0) * 0.25 + pow(r_dot_l, 72.0) * 0.55);
	return refl_col;
}

void fragment() {
	float t = water_time * max(flow_speed, 0.0);
	vec2 world_xz = v_world_pos.xz;
	vec3 surf_n = normalize(v_world_norm);
	float is_vert = 1.0 - abs(surf_n.y);
	float across = abs(surf_n.x) > abs(surf_n.z) ? v_world_pos.z : v_world_pos.x;
	vec2 fall_uv = vec2(across * 1.5, v_world_pos.y * 0.6 - t * 2.8);
	vec2 active_uv = mix(UV, fall_uv, is_vert);
	vec3 view_vec = CAMERA_POSITION_WORLD - v_world_pos;
	float dist = length(view_vec);
	vec3 view_dir = view_vec / max(dist, 0.0001);
	vec3 l_dir = normalize(sun_dir);

	float dist_norm_fade = 1.0 / (1.0 + pow(dist / ASHFOX_WATER_TOKSVIG_DIST_M, 1.35));
	vec3 ripple_n;
	vec3 sparkle_ripple_n;
	sample_flow_normals(active_uv, world_xz, mix(UV2, vec2(0.0, -2.2), is_vert), t, ripple_n, sparkle_ripple_n);
	ripple_n = normalize(mix(vec3(0.0, 1.0, 0.0), ripple_n, dist_norm_fade));
	sparkle_ripple_n = normalize(mix(vec3(0.0, 1.0, 0.0), sparkle_ripple_n, dist_norm_fade * dist_norm_fade));

	float refr_gain = mix(0.5, 1.45, clamp(refraction, 0.0, 2.0) * 0.5);
	vec3 refr_ripple_n = vec3(ripple_n.x * refr_gain, ripple_n.y, ripple_n.z * refr_gain);
	vec3 slope_n = normalize(vec3(refr_ripple_n.x + surf_n.x * 0.72, max(surf_n.y, 0.25), refr_ripple_n.z + surf_n.z * 0.72));
	vec3 slope_sparkle_n = normalize(vec3(sparkle_ripple_n.x + surf_n.x * 0.72, max(surf_n.y, 0.25), sparkle_ripple_n.z + surf_n.z * 0.72));
	float vert_blend = clamp(is_vert * 0.22, 0.0, 0.22);
	vec3 n_world = normalize(mix(slope_n, surf_n, vert_blend));
	vec3 n_sparkle = normalize(mix(slope_sparkle_n, surf_n, vert_blend));

	float fall_mask = smoothstep(ASHFOX_WATER_FALL_VERT_MIN, ASHFOX_WATER_FALL_VERT_MAX, is_vert);
	float rain_mask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fall_mask) * (1.0 - is_vert);
	if (rain_mask > 0.001) {
		float rip_t = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : water_time;
		vec3 rain_rip_n = ashfoxWetRippleNormal(world_xz * 0.85, rip_t, uAshfoxRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
		n_world = normalize(mix(n_world, rain_rip_n, clamp(rain_mask * 0.48, 0.0, 0.48)));
		n_sparkle = normalize(mix(n_sparkle, rain_rip_n, clamp(rain_mask * 0.48, 0.0, 0.48)));
	}
	vec2 refr_uv = clamp(SCREEN_UV + n_world.xz * (0.028 * max(refraction, 0.0) * mix(1.0, 0.75, fall_mask)), vec2(0.002), vec2(0.998));
	float refr_raw_d = texture(depth_texture, refr_uv).x;
	vec4 refr_view = INV_PROJECTION_MATRIX * vec4(refr_uv * 2.0 - 1.0, refr_raw_d, 1.0);
	refr_view.xyz /= max(refr_view.w, 0.0001);
	bool valid_refr = (-refr_view.z) >= (-VERTEX.z) - 0.015;
	vec2 safe_refr_uv = valid_refr ? refr_uv : SCREEN_UV;
	float raw_d = texture(depth_texture, SCREEN_UV).x;
	vec4 view_pos = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, raw_d, 1.0);
	view_pos.xyz /= max(view_pos.w, 0.0001);
	float depth = clamp(VERTEX.z - (valid_refr ? refr_view.z : view_pos.z), 0.0, 32.0);
	vec3 scene_bg = texture(screen_texture, safe_refr_uv).rgb;

	float uw_clarity = clamp(underwater_clarity, 0.0, 1.0);
	float marine = clamp(v_marine, 0.0, 1.0);
	float sky_access = clamp(v_sky_access, 0.03, 1.0);
	float rain_overcast = clamp(uAshfoxRainIntensity * 0.55 + uAshfoxSurfaceWetness * 0.15, 0.0, 0.65);
	vec3 sun_irrad = ashfoxSunIrradiance(sun_color, l_dir.y) * sky_access * (1.0 - rain_overcast * 0.65);
	vec3 ambient_irrad = mix(horizon_color, sky_color, 0.5) * sky_access * (1.0 - rain_overcast * 0.35);
	vec3 water_irrad = ashfoxWaterIrradiance(ambient_irrad, sun_irrad, l_dir.y);
	vec3 extinction = ashfoxWaterExtinction(vec3(ASHFOX_WATER_EXTINCTION), vec3(ASHFOX_WATER_MARINE_EXTINCTION), marine, clarity);
	vec3 transmit = ashfoxBeerLambert(extinction, depth);
	vec3 in_scatter = ashfoxWaterInScatter(vec3(ASHFOX_WATER_SHALLOW_SCATTER), vec3(ASHFOX_WATER_DEEP_SCATTER), water_irrad, transmit);
	vec3 body = ashfoxBeerLambertBody(scene_bg, in_scatter, transmit);

	float flow_spd = length(UV2);
	float p0 = fract(t * ASHFOX_WATER_FLOW_PHASE_RATE);
	float p1 = fract(p0 + 0.5);
	float p_blend = abs(2.0 * p0 - 1.0);
	float caustic = 0.0;
	float ray_wave = 0.0;
	if (depth <= 6.5 && dist_norm_fade >= 0.05) {
		float caustic_dist_fade = smoothstep(110.0, 18.0, dist);
		float caustic_gain = max(caustics_strength, 0.0) / ASHFOX_WATER_DEFAULT_CAUSTICS;
		float c_a = ashfoxWaterCaustics(world_xz - UV2 * (p0 * 1.4), t, caustic_gain, depth);
		float c_b = ashfoxWaterCaustics(world_xz - UV2 * (p1 * 1.4) + vec2(3.1, 4.7), t, caustic_gain, depth);
		caustic = mix(c_a, c_b, p_blend) * (1.0 - fall_mask) * caustic_dist_fade;
		body += sun_irrad * transmit * caustic;
		float god_ray_mask = smoothstep(3.6, 0.18, depth) * (1.0 - fall_mask) * caustic_dist_fade;
		ray_wave = pow(max(0.0, 0.5 + 0.5 * sin(dot(world_xz, vec2(0.75, 0.55)) * 1.4 - t * 0.7 + caustic * 2.2)), 2.5);
		body += sun_irrad * transmit * ray_wave * god_ray_mask * 0.12 * (max(god_ray_strength, 0.0) / ASHFOX_WATER_DEFAULT_GOD_RAYS);
	}
	float sss_weight = clamp(v_wave_crest * 0.75 + fall_mask * 0.45, 0.0, 1.2) * (0.35 + 0.65 * clamp(clarity, 0.0, 1.0));
	body += ashfoxWaterSss(view_dir, l_dir, sun_irrad, vec3(ASHFOX_WATER_SSS_TINT), sss_weight);

	float eff_ndotv = mix(dot(n_world, view_dir), max(dot(n_world, view_dir), 0.42), is_vert);
	float fresnel = ashfoxSchlickFresnel(eff_ndotv, ASHFOX_WATER_FRESNEL_F0, ASHFOX_WATER_FRESNEL_MAX);
	vec3 refl_dir = normalize(reflect(-view_dir, n_world));
	vec3 sky_refl_col = sample_sky_fallback(refl_dir, l_dir);
	vec3 refl_col = sky_refl_col;
	float refl_access = smoothstep(0.18, 0.35, v_sky_access) * step(0.25, v_sky_access);
	float planar_valid = (1.0 - smoothstep(ASHFOX_WATER_PLANAR_VALID_MIN_M, ASHFOX_WATER_PLANAR_VALID_MAX_M, abs(v_world_pos.y - water_plane_y))) * (1.0 - fall_mask) * refl_access;
	if (has_planar_refl > 0.5 && v_refl_clip.w > 0.001 && underwater_factor < 0.5 && planar_valid > 0.005) {
		vec2 proj_uv = (v_refl_clip.xy / v_refl_clip.w) * 0.5 + 0.5;
		vec2 refl_uv = clamp(proj_uv + vec2(n_world.x, n_world.z) * ASHFOX_WATER_PLANAR_REFL_DISTORT * refr_gain * dist_norm_fade, vec2(0.002), vec2(0.998));
		vec3 planar_col = texture(reflection_tex, refl_uv).rgb;
		refl_col = mix(sky_refl_col, planar_col, clamp(planar_valid, 0.0, 1.0)) * refl_access;
	} else {
		refl_col *= refl_access;
	}

	float refl_weight = fresnel * refl_access;
	float surface_alpha = ashfoxWaterSurfaceAlpha(transmit, refl_weight, ASHFOX_WATER_MIN_ALPHA);
	vec3 col = ashfoxWaterComposite(body, refl_col, transmit, refl_weight, surface_alpha, ASHFOX_WATER_HAS_SCENE_COLOR);

	float spec = ashfoxGgxToksvigSpec(n_sparkle, view_dir, l_dir, ASHFOX_WATER_ROUGHNESS, dist, vec2(ASHFOX_WATER_TOKSVIG_DIST_M, ASHFOX_WATER_TOKSVIG_ROUGHNESS_GAIN));
	col += sun_irrad * spec * fresnel;
	float r_sparkle = clamp(ASHFOX_WATER_ROUGHNESS + (1.0 - dist_norm_fade) * ASHFOX_WATER_TOKSVIG_ROUGHNESS_GAIN, 0.0, 1.0);

	vec2 flow_dir = flow_spd > 0.02 ? UV2 / flow_spd : normalize(vec2(0.83, -0.56));
	vec2 flow_perp = vec2(-flow_dir.y, flow_dir.x);
	vec2 b_a = vec2((dot(world_xz, flow_dir) - p0 * ASHFOX_WATER_FLOW_STRIDE_M) * ASHFOX_WATER_STREAK_ALONG_FREQ, dot(world_xz, flow_perp) * ASHFOX_WATER_STREAK_ACROSS_FREQ);
	vec2 b_b = vec2((dot(world_xz + vec2(4.1, -2.9), flow_dir) - p1 * ASHFOX_WATER_FLOW_STRIDE_M) * ASHFOX_WATER_STREAK_ALONG_FREQ, dot(world_xz + vec2(4.1, -2.9), flow_perp) * ASHFOX_WATER_STREAK_ACROSS_FREQ);
	float s_a = (ashfoxValueNoise(b_a) + ashfoxValueNoise(b_a + vec2(0.65, 0.12)) + ashfoxValueNoise(b_a + vec2(1.3, -0.1))) / 3.0;
	float s_b = (ashfoxValueNoise(b_b) + ashfoxValueNoise(b_b + vec2(0.65, 0.12)) + ashfoxValueNoise(b_b + vec2(1.3, -0.1))) / 3.0;
	float streak_raw = mix(s_a, s_b, p_blend);
	float streaks = smoothstep(0.54, 0.84, streak_raw) * smoothstep(0.05, 0.35, flow_spd) * (1.0 - is_vert) * dist_norm_fade;
	col += water_irrad * streaks * ASHFOX_WATER_STREAK_HIGHLIGHT_GAIN;

	float surf_slope = length(surf_n.xz) / max(abs(surf_n.y), 0.001);
	float rapid_gate = max(smoothstep(ASHFOX_WATER_RAPIDS_SLOPE_MIN, ASHFOX_WATER_RAPIDS_SLOPE_MAX, surf_slope), smoothstep(ASHFOX_WATER_RAPIDS_FLOW_MIN, ASHFOX_WATER_RAPIDS_FLOW_MAX, flow_spd));
	float rapid_intensity = rapid_gate * (1.0 - fall_mask);
	float rapid_cell = mix(ashfoxValueNoise(world_xz * ASHFOX_WATER_RAPIDS_MACRO_FREQ - UV2 * (p0 * 2.4)), ashfoxValueNoise((world_xz + vec2(3.7, 5.1)) * ASHFOX_WATER_RAPIDS_MACRO_FREQ - UV2 * (p1 * 2.4)), p_blend);
	float rapid_fine = ashfoxValueNoise(world_xz * ASHFOX_WATER_RAPIDS_DETAIL_FREQ - UV2 * (p0 * 3.1));
	float rapids_foam = rapid_intensity * smoothstep(ASHFOX_WATER_RAPIDS_THRESHOLD_MIN, ASHFOX_WATER_RAPIDS_THRESHOLD_MAX, rapid_cell * 0.65 + rapid_fine * 0.35);

	float contact_band = 1.0 - smoothstep(0.0, ASHFOX_WATER_CONTACT_FOAM_DEPTH_M, depth);
	float shore_n1 = ashfoxValueNoise(world_xz * 4.5 + vec2(t * 0.28, -t * 0.21));
	float shore_n2 = ashfoxValueNoise(world_xz * 11.5 - vec2(t * 0.38, t * 0.31));
	float contact_foam = contact_band * smoothstep(0.42, 0.84, shore_n1 * 0.52 + shore_n2 * 0.48 + (1.0 - smoothstep(0.0, 0.12, depth)) * 0.38);

	float grav_stretch = sqrt(max(1.0 + 19.6 * max(-v_world_pos.y, 0.0), 1.0));
	vec2 flow_uv = vec2(across * 1.35, v_world_pos.y / (0.85 + 0.25 * grav_stretch) + t * 2.15);
	float wisp_macro = fbm2(flow_uv * vec2(1.4, 0.42));
	float wisp_fine = fbm2(flow_uv * vec2(3.8, 0.85) + vec2(wisp_macro * 0.9, -t * 0.65));
	float fall_foam = fall_mask * smoothstep(0.56, 0.86, wisp_macro * 0.52 + wisp_fine * 0.48);
	float wave_cap_foam = smoothstep(0.45, 0.92, v_wave_crest * marine) * smoothstep(0.45, 0.80, shore_n1) * 0.42;
	float foam_scale = max(foam_strength, 0.0) / ASHFOX_WATER_DEFAULT_FOAM;
	float surface_foam = clamp(max(max(contact_foam, rapids_foam), wave_cap_foam) * foam_scale, 0.0, 1.0) * (0.35 + 0.65 * dist_norm_fade);
	float fall_wisp = clamp(fall_foam * foam_scale, 0.0, 1.0) * 0.14;
	vec3 final_col = mix(col, vec3(ASHFOX_WATER_FOAM_COLOR), clamp(max(surface_foam * 0.68, fall_wisp), 0.0, 0.68));
	float cascade_sheet_alpha = clamp(mix(ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX, fall_wisp / 0.14), ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX);
	float alpha = ashfoxWaterCompositeAlpha(mix(max(surface_alpha, surface_foam * 0.52), cascade_sheet_alpha, fall_mask), ASHFOX_WATER_HAS_SCENE_COLOR);

	if (underwater_factor > 0.001) {
		float cos_theta_i = max(0.0, dot(-view_dir, n_world));
		float win_mask = smoothstep(ASHFOX_WATER_SNELL_CRIT_LO, ASHFOX_WATER_SNELL_CRIT_HI, cos_theta_i);
		vec3 refr_air_dir = dot(-view_dir, -n_world) < -ASHFOX_WATER_SNELL_CRIT_COS ? normalize(refract(-view_dir, -n_world, 1.333)) : normalize(vec3(-view_dir.x, 0.05, -view_dir.z));
		vec3 win_sky = sample_sky_fallback(refr_air_dir, l_dir);
		vec3 tir_col = vec3(ASHFOX_WATER_UW_TINT) * 0.62 + body * 0.45;
		float uw_rays = (caustic * 0.72 + ray_wave * 0.58) * (max(god_ray_strength, 0.0) / ASHFOX_WATER_DEFAULT_GOD_RAYS);
		vec3 uw_surf_col = mix(tir_col, win_sky, win_mask) + vec3(ASHFOX_WATER_UW_TINT) * sun_irrad * uw_rays * (0.35 + 0.65 * win_mask);
		vec3 uw_atten = exp(-dist * vec3(ASHFOX_WATER_UW_EXT) * mix(1.4, 0.6, uw_clarity));
		vec3 uw_final = mix(vec3(ASHFOX_WATER_UW_TINT), uw_surf_col, uw_atten);
		final_col = mix(final_col, uw_final, underwater_factor);
		alpha = mix(alpha, mix(0.94, 0.52, win_mask), underwater_factor);
	} else {
		final_col = mix(final_col, vAshfoxAerial.rgb, vAshfoxAerial.a);
	}

	float lum = max(dot(final_col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
	if (lum > 0.78) {
		float ex = lum - 0.78;
		float sp = ASHFOX_WATER_BLOOM_SAFE_MAX_LUM - 0.78;
		final_col *= (0.78 + sp * (ex / (ex + sp))) / lum;
	}
	ALBEDO = final_col;
	ROUGHNESS = r_sparkle;
	SPECULAR = 0.5;
	ALPHA = alpha;
}
