// @section pcss_pars
#if defined( USE_SHADOWMAP ) && defined( ASHFOX_CSM_PCSS )
#define ASHFOX_PCSS_BLOCKER_TAPS 12
#define ASHFOX_PCSS_FILTER_TAPS 16
#if defined( SHADOWMAP_TYPE_PCF )
float ashfoxGetCsmShadowPcss(
  sampler2DShadow shadowMap,
  vec2 shadowMapSize,
  float shadowIntensity,
  float shadowBias,
  float shadowRadius,
  vec4 shadowCoord
) {
  shadowCoord.xyz /= shadowCoord.w;
  shadowCoord.z += shadowBias;
  bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
  if ( !inFrustum || shadowCoord.z > 1.0 ) return 1.0;
  vec2 texelSize = vec2( 1.0 ) / shadowMapSize;
  float phi = interleavedGradientNoise( gl_FragCoord.xy ) * PI2;
  float searchRadius = max( shadowRadius, 1.0 ) * 4.0 * texelSize.x;
  float shallowOcc = 0.0;
  for ( int i = 0; i < 6; i ++ ) {
    vec2 offset = vogelDiskSample( i, 6, phi ) * searchRadius;
    shallowOcc += 1.0 - texture( shadowMap, vec3( shadowCoord.xy + offset, shadowCoord.z ) );
  }
  if ( shallowOcc <= 0.001 ) return 1.0;
  float maxBlockerDepth = 0.02;
  float deepOcc = 0.0;
  for ( int i = 0; i < 6; i ++ ) {
    float frac = ( float( i ) + 1.0 ) / 6.0;
    float probeZ = max( shadowCoord.z - frac * frac * maxBlockerDepth, 0.0 );
    vec2 offset = vogelDiskSample( i, 6, phi + 0.57 ) * searchRadius;
    deepOcc += 1.0 - texture( shadowMap, vec3( shadowCoord.xy + offset, probeZ ) );
  }
  float blockerRatio = clamp( deepOcc / 6.0, 0.0, 1.0 );
  float minRadius = max( shadowRadius * 0.45, 0.75 ) * texelSize.x;
  float maxRadius = max( shadowRadius * 3.25, 4.0 ) * texelSize.x;
  float filterRadius = mix( minRadius, maxRadius, blockerRatio );
  float shadow = 0.0;
  for ( int i = 0; i < ASHFOX_PCSS_FILTER_TAPS; i ++ ) {
    vec2 offset = vogelDiskSample( i, ASHFOX_PCSS_FILTER_TAPS, phi + 1.13 ) * filterRadius;
    shadow += texture( shadowMap, vec3( shadowCoord.xy + offset, shadowCoord.z ) );
  }
  shadow /= float( ASHFOX_PCSS_FILTER_TAPS );
  return mix( 1.0, shadow, shadowIntensity );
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
  shadowCoord.xyz /= shadowCoord.w;
  shadowCoord.z += shadowBias;
  bool inFrustum = shadowCoord.x >= 0.0 && shadowCoord.x <= 1.0 && shadowCoord.y >= 0.0 && shadowCoord.y <= 1.0;
  if ( !inFrustum || shadowCoord.z > 1.0 ) return 1.0;
  vec2 texelSize = vec2( 1.0 ) / shadowMapSize;
  float phi = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) ) * PI2;
  float searchRadius = max( shadowRadius, 1.0 ) * 4.0 * texelSize.x;
  float blockerSum = 0.0;
  float blockerCount = 0.0;
  for ( int i = 0; i < ASHFOX_PCSS_BLOCKER_TAPS; i ++ ) {
    float r = sqrt( ( float( i ) + 0.5 ) / float( ASHFOX_PCSS_BLOCKER_TAPS ) );
    float theta = float( i ) * 2.399963229728653 + phi;
    vec2 offset = vec2( cos( theta ), sin( theta ) ) * r * searchRadius;
    float depth = texture2D( shadowMap, shadowCoord.xy + offset ).r;
    if ( depth < shadowCoord.z ) {
      blockerSum += depth;
      blockerCount += 1.0;
    }
  }
  if ( blockerCount <= 0.0 ) return 1.0;
  float avgBlocker = blockerSum / blockerCount;
  float penumbra = clamp( ( shadowCoord.z - avgBlocker ) / max( avgBlocker, 0.001 ) * 24.0, 0.0, 1.0 );
  float minRadius = max( shadowRadius * 0.45, 0.75 ) * texelSize.x;
  float maxRadius = max( shadowRadius * 3.25, 4.0 ) * texelSize.x;
  float filterRadius = mix( minRadius, maxRadius, penumbra );
  float shadow = 0.0;
  for ( int i = 0; i < ASHFOX_PCSS_FILTER_TAPS; i ++ ) {
    float r = sqrt( ( float( i ) + 0.5 ) / float( ASHFOX_PCSS_FILTER_TAPS ) );
    float theta = float( i ) * 2.399963229728653 + phi + 1.13;
    vec2 offset = vec2( cos( theta ), sin( theta ) ) * r * filterRadius;
    float depth = texture2D( shadowMap, shadowCoord.xy + offset ).r;
    shadow += step( shadowCoord.z, depth );
  }
  shadow /= float( ASHFOX_PCSS_FILTER_TAPS );
  return mix( 1.0, shadow, shadowIntensity );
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
  reflectedLight.indirectDiffuse += diffuseColor.rgb * ashfoxBakeBlock * uAshfoxBlockLightColor * uAshfoxBlockLightGain;
}
#endif
