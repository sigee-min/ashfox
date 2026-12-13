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

vec4 refineHit(vec3 start, vec3 delta, vec2 interval, vec3 direction) {
  for (int i = 0; i < SSR_REFINE; ++i) {
    vec3 p = start + delta * ((interval.x + interval.y) * 0.5);
    interval = ashfoxSsrRefine(interval, p.z - sceneDepth(p.xy));
  }
  vec3 p = start + delta * interval.y;
  vec3 hit = pointAt(p.xy);
  float dz = hit.z - viewPoint(p).z;
  if (abs(dz) > ashfoxSsrThickness(-hit.z)) return vec4(0.0);
  float facing = dot(-direction, viewNormal(p.xy, hit));
  float confidence = ashfoxSsrConfidence(p.xy, dz, -hit.z, facing);
  return vec4(texture2D(tScene, p.xy).rgb, confidence);
}

vec4 traceRay(vec3 origin, vec3 direction) {
  vec3 start = projectPoint(origin);
  float reach = direction.z > 0.0 ? min(200.0, -0.98 * origin.z / direction.z) : 200.0;
  vec3 delta = projectPoint(origin + direction * reach) - start;
  vec2 size = vec2(textureSize(tDepth, 0));
  vec2 pixel = start.xy * size;
  vec2 pixelDelta = delta.xy * size;
  vec2 perPixel = 1.0 / max(abs(pixelDelta), vec2(0.000001));
  vec2 forward = step(vec2(0.0), pixelDelta);
  float zExit = abs(step(0.0, delta.z) - start.z) / max(abs(delta.z), 0.000001);
  float t = min(perPixel.x, perPixel.y) * 2.0;
  vec3 first = vec3(pixel, start.z) + t * vec3(pixelDelta, delta.z);
  if (any(lessThan(first, vec3(0.0))) || any(greaterThan(first, vec3(size, 1.0)))) return vec4(0.0);
  vec2 exits = abs(forward * size - pixel) * perPixel;
  float end = min(min(1.0, zExit), min(exits.x, exits.y));
  int level = min(SSR_TOP, 1);
  float nextT = t;
  bool found = false;
  for (int i = 0; i < SSR_ITERATIONS && t < end; ++i) {
    vec2 p = pixel + t * pixelDelta;
    ivec2 cell = min(ivec2(p), ivec2(size) - 1) >> (level + 1);
    nextT = min(1.0, t + ashfoxSsrStep(p, perPixel, forward, float(2 << level)));
    float nearest = fetchCell(level, cell);
    if (start.z + delta.z * (delta.z > 0.0 ? nextT : t) >= nearest) {
      if (level == 0) { found = true; break; }
      --level;
    } else {
      t = nextT;
      level = min(level + 1, SSR_TOP);
    }
  }
  return found ? refineHit(start, delta, vec2(t, nextT), direction) : vec4(0.0);
}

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
  vec3 v = normalize(p);
  vec3 r = reflect(v, n);
  vec4 hit = traceRay(p + n * max(0.015, -p.z * 0.0005), r);
  vec3 sky = vec3(0.0);
  if (hit.a < 1.0 && uEnvironment > 0.0) sky = textureCubeUV(tSky, mat3(uWorld) * r, 0.12).rgb * uEnvironment;
  gl_FragColor = vec4(mix(sky, hit.rgb, hit.a) * ashfoxSsrFresnel(dot(-v, n)), -p.z);
}
