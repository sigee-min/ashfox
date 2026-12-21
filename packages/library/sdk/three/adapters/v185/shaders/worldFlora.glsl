// @section flora_vert_pars
#ifndef USE_UV1
attribute vec2 uv1;
#endif
uniform float uFloraTime;
uniform float uFloraAmp;
uniform float uFloraFreq;
// @ashfox:generated-start flora
// Generated from packages/library/sdk/shader-core/flora.core.glsl (glsl); do not edit.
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

// @section flora_vert_body
#include <begin_vertex>
if (uv1.y > 0.0) {
  #ifdef USE_INSTANCING
    mat4 floraM = modelMatrix * instanceMatrix;
  #else
    mat4 floraM = modelMatrix;
  #endif
  #ifdef ASHFOX_HAS_FLORA_FADE
    float ashfoxFade = vAshfoxFloraFade;
  #else
    float ashfoxFade = 1.0;
  #endif
  vec3 ashfoxWorldPos = (floraM * vec4(transformed, 1.0)).xyz;
  vec3 worldDisp = ashfoxFloraWindDisp(uv1, ashfoxWorldPos.xz, uFloraTime, uFloraAmp, uFloraFreq, ashfoxFade);
  transformed += ashfoxFloraLocalDisp(worldDisp, floraM[0].xyz, floraM[1].xyz, floraM[2].xyz);
}

// @section flora_fade_vert_pars
#define ASHFOX_HAS_FLORA_FADE 1
varying float vAshfoxFloraFade;
varying float vAshfoxFloraSway;

// @section flora_fade_vert_body
vec4 ashfoxFloraMv = vec4(transformed, 1.0);
#ifdef USE_BATCHING
ashfoxFloraMv = batchingMatrix * ashfoxFloraMv;
#endif
#ifdef USE_INSTANCING
ashfoxFloraMv = instanceMatrix * ashfoxFloraMv;
#endif
vAshfoxFloraFade = ashfoxFloraFade(length((modelViewMatrix * ashfoxFloraMv).xyz));
vAshfoxFloraSway = clamp(uv1.y, 0.0, 1.0);
#ifndef ASHFOX_HAS_FLORA_SWAY
if (uv1.y > 0.0 && vAshfoxFloraFade < 0.999) {
  #ifdef USE_INSTANCING
    mat4 ashfoxFadeM = modelMatrix * instanceMatrix;
  #else
    mat4 ashfoxFadeM = modelMatrix;
  #endif
  vec3 ashfoxCollapseDisp = ashfoxFloraWindDisp(uv1, vec2(0.0), 0.0, 0.0, 0.0, vAshfoxFloraFade);
  transformed += ashfoxFloraLocalDisp(ashfoxCollapseDisp, ashfoxFadeM[0].xyz, ashfoxFadeM[1].xyz, ashfoxFadeM[2].xyz);
}
#endif

// @section flora_fade_frag_pars
#define ASHFOX_HAS_FLORA_FADE 1
varying float vAshfoxFloraFade;
varying float vAshfoxFloraSway;

// @section flora_fade_frag_body
if (vAshfoxFloraFade <= 0.002) discard;
#include <alphatest_fragment>

// @section foliage_norm_frag
float faceDirection = gl_FrontFacing ? 1.0 : - 1.0;
#ifdef FLAT_SHADED
	vec3 fdx = dFdx( vViewPosition );
	vec3 fdy = dFdy( vViewPosition );
	vec3 normal = normalize( cross( fdx, fdy ) );
#else
	vec3 normal = normalize( vNormal );
#endif
#if defined( USE_NORMALMAP_TANGENTSPACE ) || defined( USE_CLEARCOAT_NORMALMAP ) || defined( USE_ANISOTROPY )
	#ifdef USE_TANGENT
		mat3 tbn = mat3( normalize( vTangent ), normalize( vBitangent ), normal );
	#else
		mat3 tbn = getTangentFrame( - vViewPosition, normal,
		#if defined( USE_NORMALMAP )
			vNormalMapUv
		#elif defined( USE_CLEARCOAT_NORMALMAP )
			vClearcoatNormalMapUv
		#else
			vUv
		#endif
		);
	#endif
#endif
#ifdef USE_CLEARCOAT_NORMALMAP
	#ifdef USE_TANGENT
		mat3 tbn2 = mat3( normalize( vTangent ), normalize( vBitangent ), normal );
	#else
		mat3 tbn2 = getTangentFrame( - vViewPosition, normal, vClearcoatNormalMapUv );
	#endif
#endif
vec3 nonPerturbedNormal = normal;

// @section foliage_sss_frag_pars
uniform vec3 uSunDir;
uniform vec3 uFloraSunColor;
uniform float uFloraSssStrength;
uniform vec2 uLeafGrid;
uniform vec4 uLeafTransmission[64];
uniform float uFloraSssPower;
// @ashfox:generated-start flora
// Generated from packages/library/sdk/shader-core/flora.core.glsl (glsl); do not edit.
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

// @section foliage_sss_frag_body
#include <lights_fragment_end>
vec3 ashfoxSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
float ashfoxTransmission = uFloraSssStrength;
#ifdef USE_MAP
if (uLeafGrid.x > 0.0 && uLeafGrid.y > 0.0) {
  vec2 cell = clamp(floor(vMapUv * uLeafGrid), vec2(0.0), max(uLeafGrid - vec2(1.0), vec2(0.0)));
  int slot = clamp(int(cell.y * uLeafGrid.x + cell.x), 0, 255);
  ashfoxTransmission = uLeafTransmission[slot / 4][slot % 4];
}
#endif
float ashfoxDay = clamp(uSunDir.y * 1.5 + 0.2, 0.0, 1.0);
#ifdef ASHFOX_HAS_FLORA_FADE
float ashfoxTipSss = mix(0.18, 1.0, smoothstep(0.05, 0.85, vAshfoxFloraSway));
#else
float ashfoxTipSss = 1.0;
#endif
reflectedLight.directDiffuse += diffuseColor.rgb * ashfoxFloraSssWrap(geometryNormal, ashfoxSunV, geometryViewDir, uFloraSunColor, uFloraSssPower, ashfoxTransmission, ashfoxDay) * ashfoxTipSss;
