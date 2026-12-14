varying vec2 vUv;
uniform sampler2D tScene;
uniform highp sampler2D tDepth;
uniform sampler2D tSky;
uniform bool uReverse;
uniform float uEnvironment;
uniform mat4 uInverse;
uniform mat4 uProjection;
uniform mat4 uWorld;
#define ENVMAP_TYPE_CUBE_UV
#define CUBEUV_TEXEL_WIDTH (1.0 / float(textureSize(tSky, 0).x))
#define CUBEUV_TEXEL_HEIGHT (1.0 / float(textureSize(tSky, 0).y))
#define CUBEUV_MAX_MIP log2(float(textureSize(tSky, 0).y) * 0.25)
#include <cube_uv_reflection_fragment>
// HIZ_FETCH

float sceneDepth(vec2 uv) {
  float z = texture2D(tDepth, uv).r;
  return uReverse ? 1.0 - z : z;
}

vec3 viewPoint(vec3 p) {
  vec4 h = uInverse * vec4(p.xy * 2.0 - 1.0, uReverse ? 1.0 - p.z : p.z * 2.0 - 1.0, 1.0);
  return h.xyz / h.w;
}

vec3 pointAt(vec2 uv) {
  return viewPoint(vec3(uv, sceneDepth(uv)));
}

vec3 closestDelta(vec3 a, vec3 b) {
  return abs(a.z) < abs(b.z) ? a : b;
}

vec3 viewNormal(vec2 uv, vec3 p) {
  vec2 t = 1.0 / vec2(textureSize(tDepth, 0));
  vec3 dx = closestDelta(pointAt(uv + vec2(t.x, 0)) - p, p - pointAt(uv - vec2(t.x, 0)));
  vec3 dy = closestDelta(pointAt(uv + vec2(0, t.y)) - p, p - pointAt(uv - vec2(0, t.y)));
  return normalize(cross(dx, dy));
}

vec3 projectPoint(vec3 p) {
  vec4 clip = uProjection * vec4(p, 1.0);
  vec3 ndc = clip.xyz / clip.w;
  return vec3(ndc.xy * 0.5 + 0.5, uReverse ? 1.0 - ndc.z : ndc.z * 0.5 + 0.5);
}

vec3 sceneColor(vec2 uv) {
  return texture2D(tScene, uv).rgb;
}

// SSR_CORE

void main() {
  gl_FragColor = vec4(0.0);
  float weight = texture2D(tScene, vUv).a;
  float z = sceneDepth(vUv);
  vec3 p = viewPoint(vec3(vUv, z));
  vec3 dx = dFdx(p);
  vec3 dy = dFdy(p);
  if (weight <= 0.0 || z >= 1.0) return;
  vec3 n = normalize(cross(dx, dy));
  if (max(abs(dx.z), abs(dy.z)) > 0.1 * abs(p.z)) n = viewNormal(vUv, p);
  vec3 v = ashfoxSsrViewRay(p, uProjection[3][3]);
  vec3 r = reflect(v, n);
  vec4 hit = traceRay(ashfoxSsrOrigin(p, n), r,
    vec2(textureSize(tDepth, 0)), SSR_TOP, SSR_ITERATIONS, SSR_REFINE);
  vec3 sky = vec3(0.0);
  if (hit.a < 1.0 && uEnvironment > 0.0) sky = textureCubeUV(tSky, mat3(uWorld) * r, 0.12).rgb * uEnvironment;
  gl_FragColor = vec4(mix(sky, hit.rgb, hit.a) * ashfoxSsrFresnel(dot(-v, n)), -p.z);
}
