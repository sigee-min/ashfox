uniform highp sampler2D tSceneDepth;
uniform mat4 uPostProjectionInverse;
uniform vec2 uDepthTexel;
uniform vec2 uGtaoTexel;
uniform bool uReversedPostDepth;

vec3 ashfoxViewPosition(ivec2 pixel, float depth) {
  vec2 uv = (vec2(pixel) + 0.5) * uDepthTexel;
  float clipZ = uReversedPostDepth ? depth : depth * 2.0 - 1.0;
  vec4 h = uPostProjectionInverse * vec4(uv * 2.0 - 1.0, clipZ, 1.0);
  return h.xyz / h.w;
}

vec3 ashfoxDepthPoint(ivec2 pixel) {
  return ashfoxViewPosition(pixel, texelFetch(tSceneDepth, pixel, 0).r);
}

// A clamped tap has no slope. Prefer the nearer depth only when both sides exist.
vec3 ashfoxSlope(vec3 low, vec3 high, int pixel, int last) {
  if (pixel == 0) return high;
  if (pixel == last) return -low;
  return abs(low.z) < abs(high.z) ? -low : high;
}

float ashfoxDepthWeight(vec3 delta, float radius) {
  return 1.0 - smoothstep(radius * 0.2, radius, abs(delta.z));
}

float ashfoxHorizon(ivec2 pixel, ivec2 tap, vec3 p, vec3 viewDir, float radius) {
  tap = clamp(tap, ivec2(0), textureSize(tSceneDepth, 0) - 1);
  if (tap == pixel) return -1.0;
  vec3 delta = ashfoxDepthPoint(tap) - p;
  float dist = length(delta);
  return mix(dot(delta, viewDir) / max(dist, 0.0001), -1.0, smoothstep(0.0, radius, dist));
}

float ashfoxGtaoSlice(ivec2 pixel, vec2 axis, vec3 p, vec3 n, vec3 viewDir, float radius) {
  float forwardHorizon = -1.0;
  float backwardHorizon = -1.0;
  for (int step = 1; step <= ASHFOX_GTAO_STEPS; step++) {
    ivec2 offset = ivec2(roundEven(axis * (float(step) * 2.0) / uDepthTexel));
    forwardHorizon = max(forwardHorizon, ashfoxHorizon(pixel, pixel + offset, p, viewDir, radius));
    backwardHorizon = max(backwardHorizon, ashfoxHorizon(pixel, pixel - offset, p, viewDir, radius));
  }
  vec3 tangent = normalize(vec3(axis / uGtaoTexel, 0.0));
  vec3 bitangent = normalize(cross(viewDir, tangent));
  vec3 projectedNormal = n - bitangent * dot(n, bitangent);
  float projectedLength = max(length(projectedNormal), 0.0001);
  float cosNormal = clamp(dot(projectedNormal, viewDir) / projectedLength, -1.0, 1.0);
  // Measure the sign in the same view-orthogonal basis as the horizon angle.
  // A screen tangent can be perpendicular to a flat normal even off axis.
  float signNormal = sign(dot(projectedNormal, cross(bitangent, viewDir)));
  float normalAngle = signNormal * acos(cosNormal);
  float forwardAngle = normalAngle + min(1.5707963, acos(clamp(forwardHorizon, -1.0, 1.0)) - normalAngle);
  float backwardAngle = normalAngle + max(-1.5707963, -acos(clamp(backwardHorizon, -1.0, 1.0)) - normalAngle);
  float integral = (cosNormal + 2.0 * forwardAngle * sin(normalAngle) - cos(2.0 * forwardAngle - normalAngle))
    + (cosNormal + 2.0 * backwardAngle * sin(normalAngle) - cos(2.0 * backwardAngle - normalAngle));
  float openIntegral = max(0.0001, 4.0 * (cosNormal + normalAngle * sin(normalAngle)));
  return clamp(integral / openIntegral, 0.0, 1.0);
}

void main() {
  ivec2 size = textureSize(tSceneDepth, 0);
  ivec2 outputSize = ivec2(round(1.0 / uGtaoTexel));
  // Map pixel centers by the exact size ratio. A boundary belongs to the higher texel.
  ivec2 pixel = ((2 * ivec2(gl_FragCoord.xy) + 1) * size) / (2 * outputSize);
  float depth = texelFetch(tSceneDepth, pixel, 0).r;
  if (any(lessThan(size, ivec2(2))) || (uReversedPostDepth ? depth <= 0.0 : depth >= 1.0)) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec3 p = ashfoxViewPosition(pixel, depth);
  vec3 viewDir = normalize(-p);
  float radius = clamp(-p.z * 0.035, 0.45, 2.5);
  ivec2 last = size - 1;
  vec3 l = ashfoxDepthPoint(max(pixel - ivec2(1, 0), ivec2(0))) - p;
  vec3 r = ashfoxDepthPoint(min(pixel + ivec2(1, 0), last)) - p;
  vec3 d = ashfoxDepthPoint(max(pixel - ivec2(0, 1), ivec2(0))) - p;
  vec3 u = ashfoxDepthPoint(min(pixel + ivec2(0, 1), last)) - p;
  vec3 dx = ashfoxSlope(l, r, pixel.x, last.x);
  vec3 dy = ashfoxSlope(d, u, pixel.y, last.y);
  // Four bilateral taps share the normal reconstruction footprint. Recenter
  // the horizon samples on the filtered depth without filtering across edges.
  vec4 weights = vec4(ashfoxDepthWeight(l, radius), ashfoxDepthWeight(r, radius),
    ashfoxDepthWeight(d, radius), ashfoxDepthWeight(u, radius));
  weights *= vec4(pixel.x > 0, pixel.x < last.x, pixel.y > 0, pixel.y < last.y);
  float weightSum = dot(weights, vec4(1.0));
  p.z += dot(weights, vec4(l.z, r.z, d.z, u.z)) / (1.0 + weightSum);
  vec3 crossNormal = cross(dx, dy);
  vec3 n = crossNormal * inversesqrt(max(dot(crossNormal, crossNormal), 1e-12));
  float theta = 0.3926991;
  vec2 axis = vec2(cos(theta), sin(theta));
  float visibility = ashfoxGtaoSlice(pixel, axis * uGtaoTexel, p, n, viewDir, radius);
  visibility += ashfoxGtaoSlice(pixel, vec2(-axis.y, axis.x) * uGtaoTexel, p, n, viewDir, radius);
  // Reuse the four depth taps as a bilateral resolve footprint. A tap across a
  // silhouette contributes no weight, so AO fades before it can bleed into it.
  gl_FragColor = vec4(0.0, 0.0, 0.0, mix(1.0, visibility * 0.5, weightSum * 0.25));
}
