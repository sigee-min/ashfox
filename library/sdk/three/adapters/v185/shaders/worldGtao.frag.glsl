uniform sampler2D tSceneDepth;
uniform mat4 uPostProjectionInverse;
uniform vec2 uDepthTexel;
uniform vec2 uGtaoTexel;
uniform bool uReversedPostDepth;
varying vec2 vUv;

vec3 ashfoxViewPosition(vec2 uv, float depth) {
  float clipZ = uReversedPostDepth ? depth : depth * 2.0 - 1.0;
  vec4 h = uPostProjectionInverse * vec4(uv * 2.0 - 1.0, clipZ, 1.0);
  return h.xyz / h.w;
}

vec3 ashfoxDepthPoint(vec2 uv) {
  vec2 bounded = clamp(uv, 0.5 * uDepthTexel, 1.0 - 0.5 * uDepthTexel);
  return ashfoxViewPosition(bounded, texture2D(tSceneDepth, bounded).r);
}

float ashfoxDepthWeight(vec3 delta, float radius) {
  return 1.0 - smoothstep(radius * 0.2, radius, abs(delta.z));
}

float ashfoxHorizon(vec3 delta, vec3 viewDir, float radius) {
  float dist = length(delta);
  return mix(dot(delta, viewDir) / max(dist, 0.0001), -1.0, smoothstep(0.0, radius, dist));
}

float ashfoxGtaoSlice(vec2 axis, vec3 p, vec3 n, vec3 viewDir, float radius) {
  float forwardHorizon = -1.0;
  float backwardHorizon = -1.0;
  for (int step = 1; step <= ASHFOX_GTAO_STEPS; step++) {
    vec2 offset = axis * (float(step) * 2.0);
    forwardHorizon = max(forwardHorizon, ashfoxHorizon(ashfoxDepthPoint(vUv + offset) - p, viewDir, radius));
    backwardHorizon = max(backwardHorizon, ashfoxHorizon(ashfoxDepthPoint(vUv - offset) - p, viewDir, radius));
  }
  vec3 tangent = normalize(vec3(axis / uGtaoTexel, 0.0));
  vec3 bitangent = normalize(cross(viewDir, tangent));
  vec3 projectedNormal = n - bitangent * dot(n, bitangent);
  float projectedLength = max(length(projectedNormal), 0.0001);
  float cosNormal = clamp(dot(projectedNormal, viewDir) / projectedLength, -1.0, 1.0);
  float signNormal = sign(dot(projectedNormal, tangent));
  float normalAngle = signNormal * acos(cosNormal);
  float forwardAngle = normalAngle + min(1.5707963, acos(clamp(forwardHorizon, -1.0, 1.0)) - normalAngle);
  float backwardAngle = normalAngle + max(-1.5707963, -acos(clamp(backwardHorizon, -1.0, 1.0)) - normalAngle);
  float integral = (cosNormal + 2.0 * forwardAngle * sin(normalAngle) - cos(2.0 * forwardAngle - normalAngle))
    + (cosNormal + 2.0 * backwardAngle * sin(normalAngle) - cos(2.0 * backwardAngle - normalAngle));
  float openIntegral = max(0.0001, 4.0 * (cosNormal + normalAngle * sin(normalAngle)));
  return clamp(integral / openIntegral, 0.0, 1.0);
}

void main() {
  float depth = texture2D(tSceneDepth, vUv).r;
  if (uReversedPostDepth ? depth <= 0.0 : depth >= 1.0) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec3 p = ashfoxViewPosition(vUv, depth);
  vec3 viewDir = normalize(-p);
  float radius = clamp(-p.z * 0.035, 0.45, 2.5);
  vec3 l = ashfoxDepthPoint(vUv - vec2(uDepthTexel.x, 0.0)) - p;
  vec3 r = ashfoxDepthPoint(vUv + vec2(uDepthTexel.x, 0.0)) - p;
  vec3 d = ashfoxDepthPoint(vUv - vec2(0.0, uDepthTexel.y)) - p;
  vec3 u = ashfoxDepthPoint(vUv + vec2(0.0, uDepthTexel.y)) - p;
  vec3 dx = abs(l.z) < abs(r.z) ? -l : r;
  vec3 dy = abs(d.z) < abs(u.z) ? -d : u;
  // Four bilateral taps share the normal reconstruction footprint. Recenter
  // the horizon samples on the filtered depth without filtering across edges.
  vec4 weights = vec4(ashfoxDepthWeight(l, radius), ashfoxDepthWeight(r, radius),
    ashfoxDepthWeight(d, radius), ashfoxDepthWeight(u, radius));
  float weightSum = dot(weights, vec4(1.0));
  p.z += dot(weights, vec4(l.z, r.z, d.z, u.z)) / (1.0 + weightSum);
  vec3 crossNormal = cross(dx, dy);
  vec3 n = crossNormal * inversesqrt(max(dot(crossNormal, crossNormal), 1e-12));
  float theta = 0.3926991;
  vec2 axis = vec2(cos(theta), sin(theta));
  float visibility = ashfoxGtaoSlice(axis * uGtaoTexel, p, n, viewDir, radius);
  visibility += ashfoxGtaoSlice(vec2(-axis.y, axis.x) * uGtaoTexel, p, n, viewDir, radius);
  // Reuse the four depth taps as a bilateral resolve footprint. A tap across a
  // silhouette contributes no weight, so AO fades before it can bleed into it.
  gl_FragColor = vec4(0.0, 0.0, 0.0, mix(1.0, visibility * 0.5, weightSum * 0.25));
}
