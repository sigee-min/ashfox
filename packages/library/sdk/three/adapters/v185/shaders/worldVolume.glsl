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
uniform sampler2D tBlueNoise;
uniform float uJitterPhase;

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
    // The exponential height profile recurs with constant log-density step.
    float tau = maxTau * exp2(min(0.0, logDensity));
    float opacity = tau / (1.0 + 0.5 * tau);
    if (all(greaterThanEqual(p, vec3(0.0))) && all(lessThanEqual(p, vec3(1.0)))) {
      integral += transmittance * opacity * ashfoxSampleVolumeShadow(map, p);
    }
    transmittance *= 1.0 - opacity;
    p += stepP;
    logDensity += logStep;
  }
  return integral;
}

// Above ten density halvings less than 1/1024 of the ground density remains.
float ashfoxClipFog(inout vec3 p, vec3 ray, float len) {
  const float cutoff = 6.931472;
  float h = dot(uVolumeCameraHeight, vec4(p, 1.0)) * uHeightFalloff;
  float slope = dot(uVolumeCameraHeight.xyz, ray) * uHeightFalloff;
  float endHeight = h + slope * len;
  if (min(h, endHeight) >= cutoff) return 0.0;
  if (max(h, endHeight) <= cutoff) return len;
  float crossing = (cutoff - h) / slope;
  if (slope > 0.0) return crossing;
  p += ray * crossing;
  return len - crossing;
}

vec3 ashfoxVolumeSun(vec3 p, vec3 ray, float rayLength, float jitter) {
  if (uShadowCount == 0) return vec3(0.0);
  float viewSlope = max(-ray.z, 0.0001);
  float farZ = uShadowEnd[uShadowCount - 1];
  float len = min(rayLength, max(0.0, (farZ + p.z) / viewSlope));
  len = ashfoxClipFog(p, ray, len);
  if (len <= 0.0) return vec3(0.0);
  float ds = len / float(ASHFOX_VOLUME_STEPS);
  vec3 stepRay = ray * ds;
  vec3 start = p + stepRay * jitter;
  float heightScale = -1.442695 * uHeightFalloff;
  float logDensity = dot(uVolumeCameraHeight, vec4(start, 1.0)) * heightScale;
  float logStep = dot(uVolumeCameraHeight.xyz, stepRay) * heightScale;
  float maxTau = min(uExtinction * ds, 2.0);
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
      integral += ashfoxMarchCascade(tSunDepth[ i ], pos, stepShadow, logDensity + float(first) * logStep,
        logStep, maxTau, end - first, transmittance);
      first = end;
    }
#endif
  }
#pragma unroll_loop_end
  float g = ASHFOX_VOLUME_ANISOTROPY;
  float phaseBase = 1.0 + g * g - 2.0 * g * dot(ray, uSunDirection);
  float phase = (1.0 - g * g) * inversesqrt(phaseBase) / (12.566371 * phaseBase);
  return uSunRadiance * (integral * phase);
}

float ashfoxVolumeHaloIntegral(vec3 toLight, vec3 ray, float len, float radius) {
  float abscissa = dot(ray, toLight);
  float b2 = max(0.0, dot(toLight, toLight) - abscissa * abscissa);
  float r2 = radius * radius;
  if (b2 >= r2) return 0.0;
  float extent = sqrt(r2 - b2);
  float start = max(0.0, abscissa - extent);
  float end = min(len, abscissa + extent);
  if (start >= end) return 0.0;
  // Integrate the softened inverse-square field, subtracting its value at range.
  float core2 = max(0.04, r2 * 0.0025);
  float invB = inversesqrt(b2 + core2);
  float integral = (atan((end - abscissa) * invB) - atan((start - abscissa) * invB)) * invB;
  return max(0.0, integral - (end - start) / (r2 + core2));
}

vec3 ashfoxVolumeHalos(vec3 p, vec3 ray, float len) {
  vec3 sum = vec3(0.0);
  for (int i = 0; i < uHaloCount; i++) {
    vec4 sphere = uHaloSphere[i];
    vec3 toLight = sphere.xyz - p;
    float integral = ashfoxVolumeHaloIntegral(toLight, ray, len, sphere.w);
    if (integral <= 0.0) continue;
    float density = ashfoxVolumeDensity(sphere.xyz);
    sum += uHaloRadiance[i] * (integral * density * exp(-density * length(toLight)));
  }
  return sum / 12.566371;
}

void main() {
  float depth = texture2D(tVolumeDepth, vUv).r;
  vec3 p = ashfoxVolumeViewPoint(vUv, uVolumeReversedDepth ? 1.0 : 0.0);
  vec3 endpoint = ashfoxVolumeViewPoint(vUv, depth);
  vec3 direction = endpoint - p;
  float len = length(direction);
  vec3 ray = direction / max(len, 0.0001);
  ivec2 noiseCell = ivec2(gl_FragCoord.xy) % textureSize(tBlueNoise, 0);
  float noise = texelFetch(tBlueNoise, noiseCell, 0).r;
  // Keep the spatial sample stable and cycle a short decorrelated substep.
  float jitter = 0.08 + 0.84 * noise + 0.12 * (fract(noise + uJitterPhase) - 0.5);
  // The sky already includes solar scattering. Only march rays that hit scene geometry.
  float clearDepth = uVolumeReversedDepth ? 0.0 : 1.0;
  vec3 radiance = ashfoxVolumeHalos(p, ray, len);
  if (depth != clearDepth) radiance += ashfoxVolumeSun(p, ray, len, jitter);
  gl_FragColor = vec4(radiance, min(-endpoint.z, 65504.0));
}
