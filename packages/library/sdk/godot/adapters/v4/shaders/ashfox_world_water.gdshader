shader_type spatial;
render_mode blend_mix, depth_draw_always, cull_disabled, unshaded, fog_disabled;
// @ashfox:tuning

uniform sampler2D ripple_map : hint_normal, repeat_enable;
uniform sampler2D depth_texture : hint_depth_texture, filter_nearest;
uniform sampler2D screen_texture : hint_screen_texture, filter_linear_mipmap;
// screen_texture is always bound: the refracted body carries RGB Beer-Lambert, so composite opaque.
const float ASHFOX_WATER_HAS_SCENE_COLOR = 1.0;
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
uniform vec3 aerial_horizon_base = vec3(0.18, 0.22, 0.28);
uniform vec3 aerial_horizon_rayleigh = vec3(0.0);
uniform vec3 aerial_horizon_mie = vec3(0.0);
uniform vec3 aerial_upper_rayleigh = vec3(0.0);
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
uniform float sub_opening_count = 0.0;
uniform vec4 sub_openings[ASHFOX_SUB_MAX_OPENINGS];
uniform float sub_zone_count = 0.0;
uniform vec4 sub_zones_xz[ASHFOX_SUB_MAX_ZONES];
uniform vec4 sub_zones_y[ASHFOX_SUB_MAX_ZONES];

varying vec3 vCascade;
varying vec2 vFlow;
varying vec3 v_world_pos;
varying vec3 v_world_norm;
varying float v_wave_crest;
varying float v_marine;
varying float v_sky_access;
varying float v_sky_exposure;
varying vec4 vAshfoxAerial;

// @ashfox:sky-start
float ashfox_water_sky_access(vec3 wp) {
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

// @ashfox:sky-end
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

void ashfoxSwellFrame(vec2 p, vec2 dir, float k, float travel, float steep, float weight, vec2 gain, inout vec3 disp, inout vec3 dx, inout vec3 dz) {
  float phase = k * (dot(dir, p) - travel);
  float s = sin(phase);
  float c = cos(phase);
  float latAmp = steep * gain.y / k;
  float hAmp = 0.032 * weight * gain.x;
  float dLat = -latAmp * k * s;
  float dH = hAmp * k * c;
  disp += vec3(dir.x * latAmp * c, hAmp * s, dir.y * latAmp * c);
  dx += vec3(dir.x * dLat * dir.x, dH * dir.x, dir.y * dLat * dir.x);
  dz += vec3(dir.x * dLat * dir.y, dH * dir.y, dir.y * dLat * dir.y);
}

void ashfoxChopFrame(vec2 p, vec2 axis, float travel, float amp, inout float dispY, inout float dyDx, inout float dyDz) {
  float phase = dot(axis, p) - travel;
  float c = cos(phase) * amp;
  dispY += sin(phase) * amp;
  dyDx += axis.x * c;
  dyDz += axis.y * c;
}

// Evaluates wave displacement and analytic normal together in one pass (single sin/cos per term).
void ashfoxWaterSurface(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds, vec3 baseNormal, out vec3 outDisp, out vec3 outNormal) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
  float chop = clamp(motion.y / 0.35, 0.15, 3.0);
  float t = seconds * motion.z;
  vec2 gain = vec2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
  vec3 disp = vec3(0.0);
  vec3 dx = vec3(1.0, 0.0, 0.0);
  vec3 dz = vec3(0.0, 0.0, 1.0);
  ashfoxSwellFrame(p, vec2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, disp, dx, dz);
  ashfoxSwellFrame(p, vec2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, disp, dx, dz);
  ashfoxSwellFrame(p, vec2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, disp, dx, dz);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale * 0.011 * chop;
  float chopY = 0.0;
  float chopDx = 0.0;
  float chopDz = 0.0;
  ashfoxChopFrame(p, dir * 2.4 + side * 1.1, t * 3.8, 0.62 * river, chopY, chopDx, chopDz);
  ashfoxChopFrame(p, dir * 4.3 - side * 1.7, t * 5.2, 0.38 * river, chopY, chopDx, chopDz);
  disp.y += chopY;
  dx.y += chopDx;
  dz.y += chopDz;
  outDisp = disp;
  outNormal = normalize(baseNormal + (cross(dz, dx) - vec3(0.0, 1.0, 0.0)) * baseNormal.y);
}

vec3 ashfoxWaterNormal(vec3 n, vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds) {
  vec3 disp;
  vec3 normal;
  ashfoxWaterSurface(p, flow, packedDepth, cascadeMask, motion, seconds, n, disp, normal);
  return normal;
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

vec3 softShoulderCap(vec3 col, float cap) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  if (lum <= knee) {
    return col;
  }
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
}

vec2 waterOpticalDepths(vec3 surfaceWorld, vec3 bedWorld) {
  vec3 waterPath = bedWorld - surfaceWorld;
  return vec2(sqrt(dot(waterPath, waterPath)), max(-waterPath.y, 0.0));
}

vec3 waterBedCausticLight(vec3 caustics, vec3 sunIrrad, vec3 extinction, float viewPathM) {
  return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
}

vec3 ashfoxWaterSkyFallback(vec3 dir, vec3 sunDir, vec3 horizonColor, vec3 skyColor, vec3 sunColor) {
  float h = clamp(dir.y, 0.0, 1.0);
  vec3 skyCol = mix(horizonColor, skyColor, pow(h, 0.55));
  float sunDot = max(dot(normalize(dir), sunDir), 0.0);
  return skyCol + sunColor * (pow(sunDot, 16.0) * 0.16);
}

float ashfoxWaterReflectionAccess(float skyAccess) {
  return smoothstep(0.25, 0.35, skyAccess);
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
// Water surface kernels: thickness-scaled refraction, sun-driven cellular caustics, and procedural foam.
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

// Distance fade for Voronoi bed caustics: full detail within 24 m, skipped beyond 64 m.
float ashfoxWaterCausticDistanceFade(float viewDistM) {
  return 1.0 - smoothstep(24.0, 64.0, viewDistM);
}

// Sun-driven bed caustics: Snell-projects bedWorld to surfaceY along refracted sunDir (n = 1.333),
// evaluates 1 or 2 cellular octaves, and scales by sun N.L, daylight, and sun-path Beer-Lambert.
vec3 ashfoxWaterSunCaustics(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction, float octaves) {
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

// Procedural vertical-depth contact and cascade/rapids foam; zero in open deep water away from cascades.
float ashfoxWaterFoam(float vertDepthM, vec2 flowUv, float time, float cascadeMask, float style, float strength, float bandM, float persistenceS) {
  if (style < 0.5 || strength <= 0.0) {
    return 0.0;
  }
  float depth = max(vertDepthM, 0.0);
  float band = max(bandM, 0.02);
  float drift = 1.0 / clamp(persistenceS / 1.8, 0.25, 2.5);
  float isSurf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
  float isRapids = smoothstep(2.0, 3.0, style);
  float contactMask = 1.0 - smoothstep(0.0, band, depth);
  float crestThresh = 0.48 - isRapids * 0.16;
  float crestEnv = smoothstep(crestThresh, 0.92, clamp(cascadeMask, 0.0, 1.0));
  if (contactMask <= 0.0 && crestEnv <= 0.0) {
    return 0.0;
  }
  float n1 = ashfoxValueNoise(flowUv * 4.5 + vec2(time * 0.26, -time * 0.19) * drift);
  float contactFoam = 0.0;
  if (contactMask > 0.0) {
    float n2 = ashfoxValueNoise(flowUv * 11.0 - vec2(time * 0.17, time * 0.14) * drift);
    float innerEdge = 1.0 - smoothstep(0.0, band * 0.32, depth);
    contactFoam = contactMask * smoothstep(0.38, 0.80, n1 * 0.55 + n2 * 0.45 + innerEdge * 0.42);
  }
  float crestFoam = crestEnv > 0.0 ? crestEnv * smoothstep(0.42, 0.78, n1) * (0.45 + isRapids * 0.55) : 0.0;
  float combined = max(contactFoam * (1.0 + isSurf * 0.30), crestFoam);
  return clamp(combined * strength, 0.0, 1.0);
}

float waterUnderwaterRays(vec2 surfaceXZ, float time, float sunY, float clearSkyGate, float strength) {
  float daylight = smoothstep(0.0, 0.22, sunY);
  if (strength <= 0.0 || daylight <= 0.0 || clearSkyGate <= 0.001) {
    return 0.0;
  }
  return ashfoxWaterCausticPattern(surfaceXZ, time, 1.0) * daylight * clearSkyGate * strength;
}
// @ashfox:generated-end waterSurface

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

void vertex() {
	vec3 wp = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	vec3 wn = normalize(MODEL_NORMAL_MATRIX * NORMAL);
// @ashfox:displace-start
	vec3 disp;
	vec3 wave_n;
	ashfoxWaterSurface(wp.xz, CUSTOM1.xy, CUSTOM1.z, CUSTOM2.zw, vec3(CUSTOM2.xy, CUSTOM1.w), water_time, wn, disp, wave_n);
	wn = wave_n;
// @ashfox:displace-end
	VERTEX += (inverse(MODEL_MATRIX) * vec4(disp, 0.0)).xyz;
	v_wave_crest = clamp(disp.y / max(0.032 * CUSTOM2.x, 0.001), 0.0, 1.0);
	vCascade = vec3(CUSTOM2.zw, CUSTOM3.x);
	vFlow = CUSTOM1.xy;
	v_marine = fract(CUSTOM1.z);
	v_world_pos = wp + disp;
	v_world_norm = wn;
	float sky_access = has_sky_exposure > 0.5 ? clamp(CUSTOM3.y, 0.03, 1.0) : ashfox_water_sky_access(v_world_pos);
	v_sky_access = sky_access;
	v_sky_exposure = has_sky_exposure > 0.5 && CUSTOM0.r >= 0.0 ? clamp(CUSTOM0.r, 0.0, 1.0) : sky_access;
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vAshfoxAerial = ashfoxEvalNativeAerial(cam_pos, v_world_pos, fog_ref_y, fog_density, fog_height_falloff, valley_mist, aerial_horizon_base, aerial_horizon_rayleigh, aerial_horizon_mie, aerial_upper_rayleigh, sun_dir, sky_access, camera_subterranean_factor);
}

// @ashfox:fragment
