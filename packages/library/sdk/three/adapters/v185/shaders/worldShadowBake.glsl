// @section pcss_pars
#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )
uniform sampler2D uAshfoxSunDepthAtlas;
uniform float uAshfoxSunVisReady;
uniform vec4 uAshfoxSunVisTier;
uniform vec4 uAshfoxSunVisParams;
uniform vec4 uAshfoxCascadeOrtho[4];
uniform vec4 uAshfoxCloudShadow;
uniform vec4 uAshfoxCloudWind;
uniform vec4 uAshfoxCloudAdvect;
uniform vec4 uAshfoxCloudFieldWindow;
uniform sampler2D uAshfoxCloudFieldTex;
uniform float uAshfoxCloudFieldReady;
uniform vec4 uAshfoxSunVisDir;

float ashfoxSunVisLinearDepth(float depth01, float nearM, float farM) {
  return nearM + clamp(depth01, 0.0, 1.0) * max(farM - nearM, 0.0);
}

float ashfoxSunVisPenumbraMeters(
  float blockerDistM,
  float receiverDistM,
  float angularRadiusRad,
  float maxPenumbraM
) {
  float gap = max(0.0, receiverDistM - blockerDistM);
  return clamp(gap * tan(angularRadiusRad), 0.0, maxPenumbraM);
}

float ashfoxSunVisPenumbraUv(
  float penumbraM,
  float orthoWidthM,
  float texelSize,
  float minTexels,
  float maxTexels
) {
  float safeWidth = max(orthoWidthM, 0.001);
  float rawUv = max(0.0, penumbraM) / safeWidth;
  return clamp(rawUv, minTexels * texelSize, maxTexels * texelSize);
}

float ashfoxSunVisHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

int ashfoxFindCascadeIndex(vec4 shadowCoord) {
  int idx = 0;
  #if ( NUM_DIR_LIGHT_SHADOWS > 1 )
    vec4 d1 = abs(vDirectionalShadowCoord[1] - shadowCoord);
    if (d1.x + d1.y + d1.z + d1.w < 0.000001) idx = 1;
  #endif
  #if ( NUM_DIR_LIGHT_SHADOWS > 2 )
    vec4 d2 = abs(vDirectionalShadowCoord[2] - shadowCoord);
    if (d2.x + d2.y + d2.z + d2.w < 0.000001) idx = 2;
  #endif
  #if ( NUM_DIR_LIGHT_SHADOWS > 3 )
    vec4 d3 = abs(vDirectionalShadowCoord[3] - shadowCoord);
    if (d3.x + d3.y + d3.z + d3.w < 0.000001) idx = 3;
  #endif
  return idx;
}

vec4 ashfoxCascadeOrthoFor(int idx) {
  if (idx == 0) return uAshfoxCascadeOrtho[0];
  if (idx == 1) return uAshfoxCascadeOrtho[1];
  if (idx == 2) return uAshfoxCascadeOrtho[2];
  return uAshfoxCascadeOrtho[3];
}

float ashfoxPcssCloudAtten() {
  vec3 sunDir = normalize(uAshfoxSunVisDir.xyz);
  return ashfoxSampleCloudTransmittanceField(
    uAshfoxCloudFieldTex,
    uAshfoxCloudFieldWindow,
    uAshfoxCloudFieldReady,
    vAshfoxWetPos,
    sunDir,
    uAshfoxCloudShadow.x,
    uAshfoxCloudShadow.y,
    uAshfoxCloudShadow.z,
    uAshfoxCloudAdvect.w,
    uAshfoxCloudWind.z,
    uAshfoxCloudShadow.w,
    uAshfoxCloudAdvect.xy,
    uAshfoxCloudAdvect.z
  );
}

vec2 ashfoxPcssDiskOffset(int index, int count, float phi) {
  float r = sqrt((float(index) + 0.5) / float(max(count, 1)));
  float theta = float(index) * 2.399963229728653 + phi;
  return vec2(cos(theta), sin(theta)) * r;
}

#if defined( SHADOWMAP_TYPE_PCF )
float ashfoxGetCsmShadowPcss(
  sampler2DShadow shadowMap,
  vec2 shadowMapSize,
  float shadowIntensity,
  float shadowBias,
  float shadowRadius,
  vec4 shadowCoord
) {
  float cloudTrans = ashfoxPcssCloudAtten();
  vec4 rawShadowCoord = shadowCoord;
  shadowCoord.xyz /= shadowCoord.w;
  shadowCoord.z += shadowBias;
  bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
  if (!inFrustum || shadowCoord.z > 1.0) return cloudTrans;
  vec2 texelSize = vec2(1.0) / shadowMapSize;
  float phi = interleavedGradientNoise(gl_FragCoord.xy) * PI2;
  int idx = ashfoxFindCascadeIndex(rawShadowCoord);
  vec4 ortho = ashfoxCascadeOrthoFor(idx);
  int blockerTaps = int(uAshfoxSunVisTier.x + 0.5);
  int filterTaps = int(uAshfoxSunVisTier.y + 0.5);
  int cascadeCount = max(int(uAshfoxSunVisTier.w + 0.5), 1);
  float filterRadius = max(uAshfoxSunVisParams.z, 0.65) * texelSize.x;

  if (uAshfoxSunVisReady > 0.5 && blockerTaps > 0) {
    float invCount = 1.0 / float(cascadeCount);
    float searchRadius = max(uAshfoxSunVisParams.w, 4.0) * texelSize.x;
    float receiverDistM = ashfoxSunVisLinearDepth(shadowCoord.z, ortho.z, ortho.w);
    float blockerSumM = 0.0;
    float blockerCount = 0.0;
    for (int i = 0; i < 12; i++) {
      if (i >= blockerTaps) break;
      vec2 halfTexel = texelSize * 0.5;
      vec2 sUv = clamp(shadowCoord.xy + ashfoxPcssDiskOffset(i, blockerTaps, phi) * searchRadius, halfTexel, vec2(1.0) - halfTexel);
      vec2 atlasUv = vec2((sUv.x + float(idx)) * invCount, sUv.y);
      float rawDepth = texture2D(uAshfoxSunDepthAtlas, atlasUv).r;
      if (rawDepth < shadowCoord.z) {
        blockerSumM += ashfoxSunVisLinearDepth(rawDepth, ortho.z, ortho.w);
        blockerCount += 1.0;
      }
    }
    if (blockerCount <= 0.0) return cloudTrans;
    float avgBlockerM = blockerSumM / blockerCount;
    float penumbraM = ashfoxSunVisPenumbraMeters(avgBlockerM, receiverDistM, uAshfoxSunVisParams.x, uAshfoxSunVisParams.y);
    filterRadius = ashfoxSunVisPenumbraUv(penumbraM, ortho.x, texelSize.x, uAshfoxSunVisParams.z, uAshfoxSunVisParams.w);
  }

  int taps = max(filterTaps, 4);
  float shadow = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= taps) break;
    vec2 offset = vogelDiskSample(i, taps, phi + 1.13) * filterRadius;
    shadow += texture(shadowMap, vec3(shadowCoord.xy + offset, shadowCoord.z));
  }
  shadow /= float(taps);
  return mix(1.0, shadow, shadowIntensity) * cloudTrans;
}
#else
float ashfoxGetCsmShadowPcss(
  sampler2D shadowMap,
  vec2 shadowMapSize,
  float shadowIntensity,
  float shadowBias,
  float shadowRadius,
  vec4 shadowCoord
) {
  float cloudTrans = ashfoxPcssCloudAtten();
  vec4 rawShadowCoord = shadowCoord;
  shadowCoord.xyz /= shadowCoord.w;
  shadowCoord.z += shadowBias;
  bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
  if (!inFrustum || shadowCoord.z > 1.0) return cloudTrans;
  vec2 texelSize = vec2(1.0) / shadowMapSize;
  float phi = ashfoxSunVisHash21(gl_FragCoord.xy) * PI2;
  int idx = ashfoxFindCascadeIndex(rawShadowCoord);
  vec4 ortho = ashfoxCascadeOrthoFor(idx);
  int blockerTaps = max(int(uAshfoxSunVisTier.x + 0.5), 4);
  int filterTaps = max(int(uAshfoxSunVisTier.y + 0.5), 4);
  float searchRadius = max(uAshfoxSunVisParams.w, 4.0) * texelSize.x;
  float receiverDistM = ashfoxSunVisLinearDepth(shadowCoord.z, ortho.z, ortho.w);
  float blockerSumM = 0.0;
  float blockerCount = 0.0;
  for (int i = 0; i < 12; i++) {
    if (i >= blockerTaps) break;
    vec2 offset = ashfoxPcssDiskOffset(i, blockerTaps, phi) * searchRadius;
    float depth = texture2D(shadowMap, clamp(shadowCoord.xy + offset, vec2(0.0), vec2(1.0))).r;
    if (depth < shadowCoord.z) {
      blockerSumM += ashfoxSunVisLinearDepth(depth, ortho.z, ortho.w);
      blockerCount += 1.0;
    }
  }
  if (blockerCount <= 0.0) return cloudTrans;
  float avgBlockerM = blockerSumM / blockerCount;
  float penumbraM = ashfoxSunVisPenumbraMeters(avgBlockerM, receiverDistM, uAshfoxSunVisParams.x, uAshfoxSunVisParams.y);
  float filterRadius = ashfoxSunVisPenumbraUv(penumbraM, ortho.x, texelSize.x, uAshfoxSunVisParams.z, uAshfoxSunVisParams.w);
  float shadow = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= filterTaps) break;
    vec2 offset = ashfoxPcssDiskOffset(i, filterTaps, phi + 1.13) * filterRadius;
    float depth = texture2D(shadowMap, clamp(shadowCoord.xy + offset, vec2(0.0), vec2(1.0))).r;
    shadow += step(shadowCoord.z, depth);
  }
  shadow /= float(filterTaps);
  return mix(1.0, shadow, shadowIntensity) * cloudTrans;
}
#endif
#endif

// @section bake_vert_pars
#ifdef ASHFOX_HAS_LIGHT_BAKE
attribute vec4 _light_st;
varying vec4 vAshfoxLightBake;
#endif

// @section bake_vert_body
#ifdef ASHFOX_HAS_LIGHT_BAKE
int ashfoxTint = int( _light_st.x );
const int ashfoxMask = (1 << ASHFOX_TINT_BITS) - 1;
vAshfoxLightBake = vec4(
  float( ashfoxTint & ashfoxMask ),
  float( (ashfoxTint >> ASHFOX_TINT_BITS) & ashfoxMask ),
  float( (ashfoxTint >> (2 * ASHFOX_TINT_BITS)) & ashfoxMask ),
  _light_st.y
) / 255.0;
#endif

// @section bake_frag_pars
#ifdef ASHFOX_HAS_LIGHT_BAKE
uniform vec3 uAshfoxBlockLightColor;
uniform float uAshfoxBlockLightGain;
uniform float uAshfoxStageLightScale;
varying vec4 vAshfoxLightBake;
#endif

// @section bake_frag_body
// Single fragment anchor next to #362 / CSM's `lights_fragment_begin` anchor:
// Diffuse bounce tint follows the atmosphere's solar illumination scale;
// baked block irradiance is modulated by the receiver albedo and added to indirect diffuse.
#ifdef ASHFOX_HAS_LIGHT_BAKE
{
  vec3 ashfoxBakeTint = clamp(
    vec3( 1.0 ) + vAshfoxLightBake.rgb * ASHFOX_LIGHT_BAKE_TINT_SCALE,
    vec3( 1.0 ),
    vec3( ASHFOX_LIGHT_BAKE_TINT_MAX )
  );
  float ashfoxBakeBlock = clamp( vAshfoxLightBake.a * ASHFOX_LIGHT_BAKE_BLOCK_SCALE, 0.0, 1.0 );
  material.diffuseColor *= mix( vec3( 1.0 ), ashfoxBakeTint, uAshfoxStageLightScale );
  float ashfoxPool = ashfoxBakeBlock * (0.65 + 0.35 * ashfoxBakeBlock);
  reflectedLight.indirectDiffuse += diffuseColor.rgb * ashfoxPool * uAshfoxBlockLightColor * uAshfoxBlockLightGain;
}
#endif
