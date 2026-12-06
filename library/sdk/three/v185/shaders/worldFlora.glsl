// @section flora_vert_pars
#ifndef USE_UV1
attribute vec2 uv1;
#endif
uniform float uFloraTime;
uniform float uFloraAmp;
uniform float uFloraFreq;

// @section flora_vert_body
#include <begin_vertex>
float tSway = uv1.y;
if (tSway > 0.0) {
  float hPacked = floor(uv1.x);
  float phase01 = uv1.x - hPacked;
  float bladeH = max(0.15, hPacked * 0.015625);
  #ifdef USE_INSTANCING
    mat4 floraM = modelMatrix * instanceMatrix;
  #else
    mat4 floraM = modelMatrix;
  #endif
  float instPhase = fract(floraM[3].x * 0.11 + floraM[3].z * 0.08);
  float rootPhase = fract(phase01 + instPhase) * 6.2831853;
  float tWind = uFloraTime * uFloraFreq;
  float gust = (0.32 + 0.68 * sin(tWind + rootPhase)) * (0.72 + 0.28 * sin(tWind * 0.41 + rootPhase * 1.7));
  float flutter = 0.24 * sin(tWind * 1.73 + rootPhase * 3.17);
  float bendW = tSway * tSway;
  float yArm = bladeH * tSway;
  vec2 rawDisp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (uFloraAmp * bladeH * bendW);
  float maxHoriz = 0.34 * yArm;
  float rawLen = length(rawDisp);
  vec2 dispXZ = rawDisp * (maxHoriz / (maxHoriz + rawLen));
  float dyWorld = -yArm + sqrt(max(0.0, yArm * yArm - dot(dispXZ, dispXZ)));
  vec3 worldDisp = vec3(dispXZ.x, dyWorld, dispXZ.y);
  vec3 c0 = floraM[0].xyz;
  vec3 c1 = floraM[1].xyz;
  vec3 c2 = floraM[2].xyz;
  transformed += vec3(
    dot(worldDisp, c0) / max(1e-8, dot(c0, c0)),
    dot(worldDisp, c1) / max(1e-8, dot(c1, c1)),
    dot(worldDisp, c2) / max(1e-8, dot(c2, c2))
  );
}

// @section flora_fade_vert_pars
varying float vAshfoxFloraFade;

// @section flora_fade_vert_body
vec4 ashfoxFloraMv = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
ashfoxFloraMv = instanceMatrix * ashfoxFloraMv;
#endif
float ashfoxFloraDist = length((modelViewMatrix * ashfoxFloraMv).xyz);
vAshfoxFloraFade = 1.0 - smoothstep(76.0, 96.0, ashfoxFloraDist);

// @section flora_fade_frag_pars
varying float vAshfoxFloraFade;

// @section flora_fade_frag_body
if (vAshfoxFloraFade <= 0.002) discard;
if (vAshfoxFloraFade < 0.999) {
  float ashfoxDither = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
  if (vAshfoxFloraFade <= ashfoxDither) discard;
  diffuseColor.a *= vAshfoxFloraFade;
}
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
uniform float uFloraSssStrength;
uniform vec3 uFloraSssColor;
uniform float uFloraSssPower;

// @section foliage_sss_frag_body
#include <lights_fragment_end>
vec3 ashfoxSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
vec3 ashfoxUpV = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
vec3 ashfoxSssHalf = normalize(ashfoxSunV + geometryNormal * 0.45);
float ashfoxBackDot = pow(clamp(dot(geometryViewDir, -ashfoxSssHalf), 0.0, 1.0), uFloraSssPower);
float ashfoxWrapSun = clamp(0.35 - 0.65 * dot(geometryNormal, ashfoxSunV), 0.0, 1.0);
float ashfoxHemiUp = 0.5 + 0.5 * dot(geometryNormal, ashfoxUpV);
float ashfoxDay = clamp(uSunDir.y * 1.5 + 0.35, 0.15, 1.0);
reflectedLight.directDiffuse += diffuseColor.rgb * uFloraSssColor * (ashfoxBackDot * 1.15 + 0.22 * ashfoxWrapSun) * uFloraSssStrength * ashfoxDay;
reflectedLight.indirectDiffuse += diffuseColor.rgb * mix(vec3(0.18, 0.28, 0.16), vec3(0.42, 0.58, 0.26), ashfoxHemiUp) * mix(0.14, 0.28, ashfoxHemiUp) * ashfoxDay;
