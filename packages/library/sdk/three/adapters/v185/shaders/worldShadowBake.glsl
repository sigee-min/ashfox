// @section pcss_pars
#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )
uniform sampler2D uAshfoxSunDepthAtlas;
uniform float uAshfoxSunVisReady;
uniform vec4 uAshfoxSunVisTier;
uniform vec4 uAshfoxSunVisParams;
uniform vec4 uAshfoxCascadeOrtho[4];
uniform vec4 uAshfoxCloudShadow;
uniform vec4 uAshfoxCloudWind;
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

float ashfoxSunVisValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxSunVisHash21(i);
  float b = ashfoxSunVisHash21(i + vec2(1.0, 0.0));
  float c = ashfoxSunVisHash21(i + vec2(0.0, 1.0));
  float d = ashfoxSunVisHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxSunVisCloudFbm3(vec2 p) {
  float s = 0.55 * ashfoxSunVisValueNoise(p);
  vec2 q = vec2(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.04 + vec2(13.7, 7.3);
  s += 0.30 * ashfoxSunVisValueNoise(q);
  q = vec2(0.8 * q.x - 0.6 * q.y, 0.6 * q.x + 0.8 * q.y) * 2.03 + vec2(5.1, 19.4);
  s += 0.15 * ashfoxSunVisValueNoise(q);
  return s;
}

vec2 ashfoxSunVisCloudUv(
  vec3 worldPos,
  vec3 sunDir,
  float cloudAltM,
  vec2 layerScale,
  vec2 driftRate,
  vec2 layerOffset,
  float clockS,
  vec2 windScale
) {
  float altScale = clamp(cloudAltM, 60.0, 1200.0) / 220.0;
  float sy = max(sunDir.y, 0.08);
  float dist = max(0.0, cloudAltM - worldPos.y) / sy;
  vec2 hit = worldPos.xz + sunDir.xz * dist;
  vec2 dirXZ = hit / (max(cloudAltM, 1.0) * 1.15);
  return dirXZ * (layerScale / altScale) + clockS * driftRate * windScale + layerOffset;
}

float ashfoxSunVisCloudTransmittance(
  vec3 worldPos,
  vec3 sunDir,
  float cloudAltM,
  float coverage,
  float density,
  float storm,
  float clockS,
  vec2 windScale,
  int layerCount
) {
  float s = clamp(storm, 0.0, 1.0);
  float effCover = mix(coverage, max(coverage, 0.88), s);
  float effDensity = max(density, 0.0) * (1.0 + s * 0.95);
  if (sunDir.y <= 0.01 || effCover <= 0.001 || effDensity <= 0.001 || layerCount <= 0) {
    return 1.0;
  }
  float oneMinusA = 1.0;
  vec2 uv0 = ashfoxSunVisCloudUv(
    worldPos,
    sunDir,
    cloudAltM,
    vec2(0.42, 0.42),
    vec2(0.009, 0.0035),
    vec2(0.0, 0.0),
    clockS,
    windScale
  );
  float thr0 = 0.66 - effCover * 0.42;
  float d0 = smoothstep(thr0, thr0 + 0.14, ashfoxSunVisCloudFbm3(uv0));
  float a0 = 1.0 - exp(-d0 * effDensity * 1.65);
  oneMinusA *= (1.0 - a0);
  if (layerCount >= 2) {
    vec2 uv1 = ashfoxSunVisCloudUv(
      worldPos,
      sunDir,
      cloudAltM * 1.65,
      vec2(0.72 / 1.65, 0.72 / 1.65),
      vec2(0.015, 0.0055),
      vec2(3.7, -2.1),
      clockS,
      windScale
    );
    float thr1 = 0.69 - effCover * 0.36;
    float d1 = smoothstep(thr1, thr1 + 0.16, ashfoxSunVisCloudFbm3(uv1));
    float a1 = 1.0 - exp(-d1 * effDensity * 1.02);
    oneMinusA *= (1.0 - a1);
  }
  if (layerCount >= 3) {
    vec2 uv2 = ashfoxSunVisCloudUv(
      worldPos,
      sunDir,
      cloudAltM * 2.8,
      vec2(1.45 / 2.8, 0.55 / 2.8),
      vec2(0.024, 0.007),
      vec2(-5.3, 4.1),
      clockS,
      windScale
    );
    float thr2 = 0.72 - effCover * 0.30;
    float d2 = smoothstep(thr2, thr2 + 0.18, ashfoxSunVisCloudFbm3(uv2));
    float a2 = 1.0 - exp(-d2 * effDensity * 0.52);
    oneMinusA *= (1.0 - a2);
  }
  float horizonFade = smoothstep(0.01, 0.14, sunDir.y);
  float alpha = clamp(1.0 - oneMinusA, 0.0, 0.92) * horizonFade;
  return clamp(1.0 - alpha * 0.72, 0.0, 1.0);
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
  int cloudLayers = int(uAshfoxCloudWind.w + 0.5);
  return ashfoxSunVisCloudTransmittance(
    vAshfoxWetPos,
    normalize(uAshfoxSunVisDir.xyz),
    uAshfoxCloudShadow.x,
    uAshfoxCloudShadow.y,
    uAshfoxCloudShadow.z,
    uAshfoxCloudWind.z,
    uAshfoxCloudShadow.w,
    uAshfoxCloudWind.xy,
    cloudLayers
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
      vec2 sUv = clamp(shadowCoord.xy + ashfoxPcssDiskOffset(i, blockerTaps, phi) * searchRadius, vec2(0.0), vec2(1.0));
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
