// @ashfox:generated-start ssr
// Generated from packages/library/sdk/shader-core/ssr.core.glsl (glsl); do not edit.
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
