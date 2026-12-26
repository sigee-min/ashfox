#include <fog_pars_vertex>
uniform bool uBurst;
uniform vec3 uControls;
varying vec3 vView;
varying vec3 vNormal;
uniform float uTime;
uniform highp sampler2D uKeys;
varying vec2 vUv;
varying vec4 vTint;
varying float vAge;
vec4 ashfoxKey(int i) {
  int w = textureSize(uKeys,0).x;
  return texelFetch(uKeys,ivec2(i%w,i/w),0);
}
// @ashfox:generated-start effect
// Generated from packages/library/sdk/shader-core/effect.core.glsl (glsl); do not edit.
// Bindings fetch immutable RGBA32F keys. Only clip time changes during playback.
vec3 ashfoxTrack(int lo, int stopIndex, float t, out vec3 velocity) {
  int hi = stopIndex - 1;
  while (hi - lo > 1) {
    int mid = (lo + hi) / 2;
    if (ashfoxKey(mid).w <= t) lo = mid;
    else hi = mid;
  }
  vec4 a = ashfoxKey(lo);
  vec4 b = ashfoxKey(hi);
  velocity = b.xyz - a.xyz;
  return mix(a.xyz, b.xyz, clamp((t - a.w) / max(1e-7, b.w - a.w), 0.0, 1.0));
}

float ashfoxEase(float t, float code) {
  if (code == 1.0) return t * t;
  if (code == 2.0) return t * (2.0 - t);
  if (code == 3.0) return smoothstep(0.0, 1.0, t);
  if (code == 4.0) return pow(t, 0.38);
  return t;
}

float ashfoxCurve(float age, int first, int count) {
  if (count == 0) return 1.0;
  vec3 a = ashfoxKey(first).xyz;
  for (int i = 1; i < count; i++) {
    vec3 b = ashfoxKey(i + first).xyz;
    if (age <= b.x) {
      float t = clamp((age - a.x) / max(1e-7, b.x - a.x), 0.0, 1.0);
      return mix(a.y, b.y, ashfoxEase(t, b.z));
    }
    a = b;
  }
  return a.y;
}

vec4 ashfoxEffect(float clockTime, int slot, out vec3 center, out vec2 extent, out vec3 velocity, out float phase, out float roll) {
  roll = 0.0;
  vec4 header = ashfoxKey(0);
  int count = int(header.z);
  int gains = int(ashfoxKey(1).w);
  if (header.w == 0.0) {
    center = vec3(0.0, 0.0, 0.0);
    extent = vec2(0.0, 0.0);
    velocity = center;
    phase = clamp((clockTime - header.x) / max(1e-7, header.y - header.x), 0.0, 1.0);
    float alpha = clockTime >= header.x && clockTime <= header.y ? ashfoxCurve(phase, 2, count) : 0.0;
    float gain = ashfoxCurve(phase, 2 + count, gains);
    return vec4(gain, gain, gain, alpha);
  }
  int index = 2 + count + gains + slot * 2;
  vec4 row = ashfoxKey(index);
  float life = ashfoxKey(index + 1).x - row.w;
  float t = header.x > 0.0 ? mod(clockTime, header.x) : clockTime;
  float age = t - row.w;
  if (age < 0.0) age += header.x;
  phase = clamp(age / max(1e-7, life), 0.0, 1.0);
  roll = age * ashfoxKey(index + 1).y;
  float colorKey = phase * float(count - 1);
  int i = int(colorKey);
  vec3 rgb = mix(ashfoxKey(i + 2).rgb, ashfoxKey(min(i + 1, count - 1) + 2).rgb, fract(colorKey));
  vec3 unused;
  center = ashfoxTrack(int(row.x), int(row.y), t, velocity) * header.w;
  extent = ashfoxTrack(int(row.y), int(row.z), t, unused).xy * (0.5 * header.w);
  return vec4(rgb * ashfoxCurve(phase, 2 + count, gains), age >= 0.0 && age < life ? 1.0 : 0.0);
}

vec2 ashfoxStreak(vec2 dir, vec2 p, float roll) {
  p = cos(roll) * p + sin(roll) * vec2(-p.y, p.x);
  vec2 up = length(dir) > 0.00001 ? normalize(dir) : vec2(0.0, 1.0);
  return up * p.y + vec2(up.y, -up.x) * p.x;
}
// @ashfox:generated-end effect
void main(){
  vec3 center, velocity;
  vec2 extent;
  float roll;
  vTint = ashfoxEffect(uTime, gl_InstanceID, center, extent, velocity, vAge, roll);
  vec4 mvPosition = modelViewMatrix * vec4(uBurst ? center : position, 1.0);
  vUv = uv;
  if (uBurst) {
    mvPosition.xy += ashfoxStreak((mat3(modelViewMatrix)*velocity).xy, position.xy*extent, roll) * length(modelMatrix[1].xyz);
    vUv = position.xy*0.5+0.5;
  }
  if (uControls.y > 0.5) {
    mvPosition = modelViewMatrix[3];
    mvPosition.xy += position.xy * vec2(length(modelMatrix[0].xyz),length(modelMatrix[1].xyz));
  }
  vView = -mvPosition.xyz;
  vNormal = normalMatrix * normal;
  gl_Position=projectionMatrix*mvPosition;
  #include <fog_vertex>
}
