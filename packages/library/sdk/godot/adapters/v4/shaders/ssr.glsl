#version 450
layout(local_size_x = 8, local_size_y = 8) in;
layout(set = 0, binding = 0, rgba16f) uniform image2D scene;
layout(set = 0, binding = 1) uniform sampler2D depthBuffer;
layout(set = 0, binding = 2) uniform sampler2D normalRoughness;
layout(set = 0, binding = 3, r32f) uniform image2D hierarchy;
layout(set = 0, binding = 4, rgba16f) uniform image2D reflection;
layout(push_constant, std430) uniform Parameters {
  mat4 projection;
  vec4 viewUp;
  int stage;
  int top;
  int iterations;
  int refine;
} params;

layout(set = 0, binding = 5, std140) uniform View {
  mat4 inverseProjection;
} eye;

// Store ceil-halved levels in consecutive rows so odd edge texels survive reduction.
ivec2 levelSize(int level) {
  int divisor = 2 << level;
  return (imageSize(scene) + divisor - 1) / divisor;
}

ivec2 address(int level, ivec2 cell) {
  for (int i = 0; i < level; ++i) cell.y += levelSize(i).y;
  return cell;
}

float fetchCell(int level, ivec2 cell) {
  return imageLoad(hierarchy, address(level, cell)).r;
}

void reduceDepth(ivec2 pixel, int level) {
  if (any(greaterThanEqual(pixel, levelSize(level)))) return;
  ivec2 limit = (level == 0 ? imageSize(scene) : levelSize(level - 1)) - 1;
  float nearest = 1.0;
  for (int i = 0; i < 4; ++i) {
    ivec2 cell = min(pixel * 2 + ivec2(i & 1, i >> 1), limit);
    float z = level == 0 ? 1.0 - texelFetch(depthBuffer, cell, 0).r : fetchCell(level - 1, cell);
    nearest = min(nearest, z);
  }
  imageStore(hierarchy, address(level, pixel), vec4(nearest));
}

float sceneDepth(vec2 uv) {
  return 1.0 - textureLod(depthBuffer, uv, 0.0).r;
}

vec3 viewPoint(vec3 p) {
  vec4 h = eye.inverseProjection * vec4(p.xy * 2.0 - 1.0, 1.0 - p.z, 1.0);
  return h.xyz / h.w;
}

float ashfoxSsrReceiverWeight(float roughness, float upFacing);

vec4 decodeReceiver(vec4 packedNR, vec3 viewUp) {
  vec3 normal = normalize(packedNR.xyz * 2.0 - 1.0);
  // Forward+ folds the material flag into the high half of the roughness channel.
  float roughness = min(packedNR.a, 1.0 - packedNR.a) * (255.0 / 127.0);
  return vec4(normal, ashfoxSsrReceiverWeight(roughness, dot(normal, viewUp)));
}

vec4 receiver(vec2 uv) {
  return decodeReceiver(textureLod(normalRoughness, uv, 0.0), params.viewUp.xyz);
}

vec3 projectPoint(vec3 p) {
  vec4 clip = params.projection * vec4(p, 1.0);
  vec3 ndc = clip.xyz / clip.w;
  return vec3(ndc.xy * 0.5 + 0.5, 1.0 - ndc.z);
}

vec3 viewNormal(vec2 uv, vec3 hit) {
  return receiver(uv).xyz;
}

vec3 sceneColor(vec2 uv) {
  ivec2 size = imageSize(scene);
  return imageLoad(scene, clamp(ivec2(uv * vec2(size)), ivec2(0), size - 1)).rgb;
}

// @ashfox:generated-start ssr
// Generated from packages/library/sdk/shader-core/ssr.core.glsl (gdshader); do not edit.
// @section receiver
float ashfoxSsrReceiverWeight(float roughness, float upFacing) {
  return (1.0 - smoothstep(0.08, 0.48, roughness)) * smoothstep(0.0, 0.65, upFacing);
}

// @section math
vec3 ashfoxSsrViewRay(vec3 p, float projectionW) {
  if (projectionW > 0.5) { return vec3(0.0, 0.0, -1.0); }
  return normalize(p);
}

vec3 ashfoxSsrOrigin(vec3 p, vec3 n) {
  return p + n * max(0.015, -p.z * 0.0005);
}

float ashfoxSsrFresnel(float cosine) {
  float f = 1.0 - clamp(cosine, 0.0, 1.0);
  return 0.04 + 0.96 * f * f * f * f * f;
}

// Parametric distance to the next projected cell boundary, including a subpixel nudge.
float ashfoxSsrStep(vec2 pixel, vec2 perPixel, vec2 forward, float cellSize) {
  vec2 boundary = (floor(pixel / cellSize) + forward) * cellSize;
  vec2 distanceToEdge = (abs(boundary - pixel) + 0.001 * cellSize) * perPixel;
  return min(distanceToEdge.x, distanceToEdge.y);
}

vec2 ashfoxSsrRefine(vec2 interval, float difference) {
  float mid = (interval.x + interval.y) * 0.5;
  if (difference >= 0.0) { return vec2(interval.x, mid); }
  return vec2(mid, interval.y);
}

float ashfoxSsrThickness(float depth) {
  return max(0.08, depth * 0.012);
}

float ashfoxSsrConfidence(vec2 uv, float dz, float depth, float facing) {
  vec2 edge = min(uv, 1.0 - uv);
  float thickness = ashfoxSsrThickness(depth);
  return smoothstep(0.0, 0.16, min(edge.x, edge.y))
    * (1.0 - smoothstep(0.0, thickness, abs(dz)))
    * smoothstep(0.0, 0.25, facing);
}

// @section trace
// Adapters supply projection, depth hierarchy, normal and radiance access.
vec4 refineHit(vec3 start, vec3 delta, vec2 interval, vec3 direction, int refine) {
  for (int i = 0; i < refine; i++) {
    vec3 p = start + delta * ((interval.x + interval.y) * 0.5);
    interval = ashfoxSsrRefine(interval, p.z - sceneDepth(p.xy));
  }
  vec3 p = start + delta * interval.y;
  float hitZ = sceneDepth(p.xy);
  if (hitZ >= 1.0) { return vec4(0.0); }
  vec3 hit = viewPoint(vec3(p.xy, hitZ));
  float dz = hit.z - viewPoint(p).z;
  if (abs(dz) > ashfoxSsrThickness(-hit.z)) { return vec4(0.0); }
  float facing = dot(-direction, viewNormal(p.xy, hit));
  float confidence = ashfoxSsrConfidence(p.xy, dz, -hit.z, facing);
  return vec4(sceneColor(p.xy), confidence);
}

vec4 traceRay(vec3 origin, vec3 direction, vec2 size, int top, int iterations, int refine) {
  vec3 start = projectPoint(origin);
  float reach = direction.z > 0.0 ? min(200.0, -0.98 * origin.z / direction.z) : 200.0;
  vec3 delta = projectPoint(origin + direction * reach) - start;
  vec2 pixel = start.xy * size;
  vec2 pixelDelta = delta.xy * size;
  vec2 perPixel = 1.0 / max(abs(pixelDelta), vec2(0.000001));
  vec2 forward = step(vec2(0.0), pixelDelta);
  float zExit = abs(step(0.0, delta.z) - start.z) / max(abs(delta.z), 0.000001);
  float t = min(perPixel.x, perPixel.y) * 2.0;
  vec3 first = vec3(pixel, start.z) + t * vec3(pixelDelta, delta.z);
  if (any(lessThan(first, vec3(0.0))) || any(greaterThan(first, vec3(size, 1.0)))) { return vec4(0.0); }
  vec2 exits = abs(forward * size - pixel) * perPixel;
  float end = min(min(1.0, zExit), min(exits.x, exits.y));
  int level = min(top, 1);
  float nextT = t;
  bool found = false;
  for (int i = 0; i < iterations && t < end; ++i) {
    vec2 p = pixel + t * pixelDelta;
    ivec2 cell = min(ivec2(p), ivec2(size) - 1) >> (level + 1);
    nextT = min(end, t + ashfoxSsrStep(p, perPixel, forward, float(2 << level)));
    float nearest = fetchCell(level, cell);
    if (start.z + delta.z * (delta.z > 0.0 ? nextT : t) >= nearest) {
      if (level == 0) { found = true; break; }
      --level;
    } else {
      t = nextT;
      level = min(level + 1, top);
    }
  }
  return found ? refineHit(start, delta, vec2(t, nextT), direction, refine) : vec4(0.0);
}
// @ashfox:generated-end ssr

void tracePixel(ivec2 pixel) {
  if (any(greaterThanEqual(pixel, imageSize(reflection)))) return;
  vec2 uv = (vec2(pixel) + 0.5) / vec2(imageSize(reflection));
  float z = sceneDepth(uv);
  vec4 surface = receiver(uv);
  vec3 p = viewPoint(vec3(uv, z));
  vec3 color = vec3(0.0);
  if (surface.w > 0.0 && z < 1.0) {
    vec3 v = ashfoxSsrViewRay(p, params.projection[3][3]);
    vec3 n = surface.xyz;
    vec4 hit = traceRay(ashfoxSsrOrigin(p, n), reflect(v, n),
      vec2(imageSize(scene)), params.top, params.iterations, params.refine);
    // The water surface already carries the sky contribution on a miss.
    color = hit.rgb * hit.a * ashfoxSsrFresnel(dot(-v, n));
  }
  imageStore(reflection, pixel, vec4(color, -p.z));
}

vec3 upsample(vec2 uv, float viewDepth) {
  ivec2 size = imageSize(reflection);
  highp vec2 pos = uv * vec2(size) - 0.5;
  vec3 sum = vec3(0.0);
  float total = 0.0;
  for (int y = 0; y < 2; ++y) {
    for (int x = 0; x < 2; ++x) {
      ivec2 at = clamp(ivec2(floor(pos)) + ivec2(x, y), ivec2(0), size - 1);
      vec4 sampleValue = imageLoad(reflection, at);
      vec2 w = 1.0 - abs(vec2(x, y) - fract(pos));
      float weight = w.x * w.y * exp2(-abs(sampleValue.a - viewDepth) * 80.0 / max(1.0, viewDepth));
      sum += sampleValue.rgb * weight;
      total += weight;
    }
  }
  return sum / max(total, 0.0001);
}

void main() {
  ivec2 pixel = ivec2(gl_GlobalInvocationID.xy);
  if (params.stage <= params.top) {
    reduceDepth(pixel, params.stage);
  } else if (params.stage == params.top + 1) {
    tracePixel(pixel);
  } else if (all(lessThan(pixel, imageSize(scene)))) {
    vec2 uv = (vec2(pixel) + 0.5) / vec2(imageSize(scene));
    float weight = receiver(uv).w;
    float depth = sceneDepth(uv);
    if (weight <= 0.0 || depth >= 1.0) return;
    vec4 src = imageLoad(scene, pixel);
    src.rgb += weight * upsample(uv, -viewPoint(vec3(uv, depth)).z);
    imageStore(scene, pixel, src);
  }
}
