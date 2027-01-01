// @section flora_vert_pars
#ifndef USE_UV1
attribute vec2 uv1;
#endif
uniform float uFloraTime;
uniform float uFloraAmp;
uniform float uFloraFreq;
// @ashfox:generated-start flora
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
