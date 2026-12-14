uniform highp sampler2D tVolumeDepth;
uniform mat4 uVolumeProjectionInverse;
uniform bool uVolumeReversedDepth;
varying vec2 vUv;

float ashfoxVolumeClipZ(float depth) {
  return uVolumeReversedDepth ? depth : depth * 2.0 - 1.0;
}

#ifdef ASHFOX_SHADOW_COMPARE
uniform highp sampler2DShadow tSunDepth[ASHFOX_VOLUME_CASCADES];
#else
uniform highp sampler2D tSunDepth[ASHFOX_VOLUME_CASCADES];
#endif
uniform mat4 uShadowMatrix[ASHFOX_VOLUME_CASCADES];
uniform float uShadowEnd[ASHFOX_VOLUME_CASCADES];
uniform float uShadowBias[ASHFOX_VOLUME_CASCADES];
uniform int uShadowCount;
uniform int uHaloCount;
uniform vec4 uHaloSphere[ASHFOX_VOLUME_HALOS];
uniform vec3 uHaloRadiance[ASHFOX_VOLUME_HALOS];
uniform vec3 uSunDirection;
uniform vec3 uSunRadiance;
uniform vec4 uVolumeCameraHeight;
uniform float uExtinction;
uniform float uHeightFalloff;
uniform float uJitterPhase;

// @ashfox:generated-start volume
// Generated from packages/library/sdk/shader-core/volume.core.glsl (glsl); do not edit.
const int ranks[64] = int[64](2,38,20,9,41,5,48,19,32,11,57,50,18,55,15,62,53,43,26,1,34,27,39,8,21,13,37,63,45,6,51,30,47,58,7,22,12,23,60,0,35,25,42,54,49,31,40,17,52,14,4,33,16,3,56,10,29,59,46,28,61,36,24,44);

float ashfoxVolumeHaloIntegral(vec3 toLight, vec3 ray, float len, float radius) {
  float abscissa = dot(ray, toLight);
  float b2 = max(0.0, dot(toLight, toLight) - abscissa * abscissa);
  float r2 = radius * radius;
  if (b2 >= r2) { return 0.0; }
  float extent = sqrt(r2 - b2);
  float start = max(0.0, abscissa - extent);
  float end = min(len, abscissa + extent);
  if (start >= end) { return 0.0; }
  // Integrate the softened inverse-square field, subtracting its value at range.
  float core2 = max(0.04, r2 * 0.0025);
  float invB = inversesqrt(b2 + core2);
  float integral = (atan((end - abscissa) * invB) - atan((start - abscissa) * invB)) * invB;
  return max(0.0, integral - (end - start) / (r2 + core2));
}

// One height-fog march step. Return scattered energy and remaining transmission.
vec2 ashfoxVolumeStep(float maxTau, float logDensity, float transmission, float visibility) {
  float tau = maxTau * exp2(min(0.0, logDensity));
  float opacity = tau / (1.0 + 0.5 * tau);
  return vec2(transmission * opacity * visibility, transmission * (1.0 - opacity));
}

float ashfoxVolumeSolidAngle() {
  return 12.566371;
}

float ashfoxVolumePhase(float g, float alignment) {
  float phaseBase = 1.0 + g * g - 2.0 * g * alignment;
  return (1.0 - g * g) * inversesqrt(phaseBase) / (ashfoxVolumeSolidAngle() * phaseBase);
}

float ashfoxVolumeJitter(ivec2 pixel, float phase) {
  int rank = ranks[(pixel.y % 8) * 8 + pixel.x % 8];
  float noise = float(rank * 4 + 2) / 255.0;
  return 0.08 + 0.84 * noise + 0.12 * (fract(noise + phase) - 0.5);
}

float ashfoxVolumeHaloWeight(float integral, float density, vec3 offset) {
  return integral * density * exp(-density * length(offset));
}

// Above ten density halvings less than 1/1024 of the ground density remains.
float ashfoxVolumeClipFog(inout vec3 p, vec3 ray, float len, vec4 height, float falloff) {
  float cutoff = 6.931472;
  float h = dot(height, vec4(p, 1.0)) * falloff;
  float slope = dot(height.xyz, ray) * falloff;
  float endHeight = h + slope * len;
  if (min(h, endHeight) >= cutoff) { return 0.0; }
  if (max(h, endHeight) <= cutoff) { return len; }
  float crossing = (cutoff - h) / slope;
  if (slope > 0.0) { return crossing; }
  p += ray * crossing;
  return len - crossing;
}

// Initial log2 density and step, plus the capped optical depth per step.
vec3 ashfoxVolumeProfile(vec3 p, vec3 delta, vec4 height, float falloff, float opticalDepth) {
  float scale = -1.442695 * falloff;
  vec2 profile = vec2(dot(height, vec4(p, 1.0)), dot(height.xyz, delta)) * scale;
  return vec3(profile, min(opticalDepth, 2.0));
}
// @ashfox:generated-end volume

vec3 ashfoxVolumeViewPoint(vec2 uv, float depth) {
  vec4 p = uVolumeProjectionInverse * vec4(uv * 2.0 - 1.0, ashfoxVolumeClipZ(depth), 1.0);
  return p.xyz / p.w;
}

float ashfoxVolumeDensity(vec3 p) {
  float h = dot(uVolumeCameraHeight, vec4(p, 1.0));
  return uExtinction * exp(-max(h, 0.0) * uHeightFalloff);
}

#ifdef ASHFOX_SHADOW_COMPARE
#define ASHFOX_SUN_SAMPLER sampler2DShadow
float ashfoxSampleVolumeShadow(highp sampler2DShadow map, vec3 p) {
  return texture(map, p);
}
#else
#define ASHFOX_SUN_SAMPLER sampler2D
float ashfoxSampleVolumeShadow(highp sampler2D map, vec3 p) {
  float stored = texture2D(map, p.xy).r;
  return uVolumeReversedDepth ? step(stored, p.z) : step(p.z, stored);
}
#endif

float ashfoxMarchCascade(
  highp ASHFOX_SUN_SAMPLER map, vec3 p, vec3 stepP,
  float logDensity, float logStep, float maxTau, int steps, inout float transmittance
) {
  float integral = 0.0;
  for (int i = 0; i < steps; i++) {
    float visible = 0.0;
    if (all(greaterThanEqual(p, vec3(0.0))) && all(lessThanEqual(p, vec3(1.0)))) {
      visible = ashfoxSampleVolumeShadow(map, p);
    }
    vec2 value = ashfoxVolumeStep(maxTau, logDensity, transmittance, visible);
    integral += value.x;
    transmittance = value.y;
    p += stepP;
    logDensity += logStep;
  }
  return integral;
}

vec3 ashfoxVolumeSun(vec3 p, vec3 ray, float rayLength, float jitter) {
  if (uShadowCount == 0) return vec3(0.0);
  float viewSlope = max(-ray.z, 0.0001);
  float farZ = uShadowEnd[uShadowCount - 1];
  float len = min(rayLength, max(0.0, (farZ + p.z) / viewSlope));
  len = ashfoxVolumeClipFog(p, ray, len, uVolumeCameraHeight, uHeightFalloff);
  if (len <= 0.0) return vec3(0.0);
  float ds = len / float(ASHFOX_VOLUME_STEPS);
  vec3 stepRay = ray * ds;
  vec3 start = p + stepRay * jitter;
  vec3 profile = ashfoxVolumeProfile(start, stepRay, uVolumeCameraHeight, uHeightFalloff, uExtinction * ds);
  float transmittance = 1.0;
  float integral = 0.0;
  int first = 0;
#pragma unroll_loop_start
  for ( int i = 0; i < 4; i ++ ) {
#if UNROLLED_LOOP_INDEX < ASHFOX_VOLUME_CASCADES
    if (UNROLLED_LOOP_INDEX < uShadowCount && first < ASHFOX_VOLUME_STEPS) {
      float stepsToEnd = (uShadowEnd[ i ] + start.z) / (ds * viewSlope);
      int end = int(clamp(ceil(stepsToEnd), float(first), float(ASHFOX_VOLUME_STEPS)));
      // Project the segment endpoints once and step directly in shadow space.
      mat4 m = uShadowMatrix[ i ];
      vec3 stepShadow = (m * vec4(stepRay, 0.0)).xyz;
      vec3 pos = (m * vec4(start, 1.0)).xyz + float(first) * stepShadow;
      pos.z += uShadowBias[ i ];
      integral += ashfoxMarchCascade(tSunDepth[ i ], pos, stepShadow, profile.x + float(first) * profile.y,
        profile.y, profile.z, end - first, transmittance);
      first = end;
    }
#endif
  }
#pragma unroll_loop_end
  float phase = ashfoxVolumePhase(ASHFOX_VOLUME_ANISOTROPY, dot(ray, uSunDirection));
  return uSunRadiance * (integral * phase);
}

vec3 ashfoxVolumeHalos(vec3 p, vec3 ray, float len) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < uHaloCount; i++) {
    vec4 sphere = uHaloSphere[i];
    vec3 toLight = sphere.xyz - p;
    float integral = ashfoxVolumeHaloIntegral(toLight, ray, len, sphere.w);
    if (integral <= 0.0) continue;
    float density = ashfoxVolumeDensity(sphere.xyz);
    sum += uHaloRadiance[i] * ashfoxVolumeHaloWeight(integral, density, toLight);
  }
  return sum / ashfoxVolumeSolidAngle();
}

void main() {
  float depth = texture2D(tVolumeDepth, vUv).r;
  vec3 p = ashfoxVolumeViewPoint(vUv, uVolumeReversedDepth ? 1.0 : 0.0);
  vec3 endpoint = ashfoxVolumeViewPoint(vUv, depth);
  vec3 direction = endpoint - p;
  float len = length(direction);
  vec3 ray = direction / max(len, 0.0001);
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  float jitter = ashfoxVolumeJitter(pixel, uJitterPhase);
  // The sky already includes solar scattering. Only march rays that hit scene geometry.
  float clearDepth = uVolumeReversedDepth ? 0.0 : 1.0;
  vec3 radiance = ashfoxVolumeHalos(p, ray, len);
  if (depth != clearDepth) radiance += ashfoxVolumeSun(p, ray, len, jitter);
  gl_FragColor = vec4(radiance, min(-endpoint.z, 65504.0));
}
