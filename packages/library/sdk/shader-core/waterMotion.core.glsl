// XZ in glTF world metres. Projection (1,0,0) selects displacement,
// (0,1,0) and (0,0,1) its analytic partials at fixed local parameters.
vec3 ashfoxSwell(vec2 p, vec2 dir, float k, float travel, float steep, float weight, vec2 gain, vec3 projection) {
  float phase = k * (dot(dir, p) - travel);
  float s = sin(phase);
  float c = cos(phase);
  float gradient = k * dot(dir, projection.yz);
  float lateral = steep * gain.y * (projection.x * c - gradient * s) / k;
  float height = 0.032 * weight * gain.x * (projection.x * s + gradient * c);
  return vec3(dir.x * lateral, height, dir.y * lateral);
}

float ashfoxChop(vec2 p, vec2 axis, float travel, vec3 projection) {
  float phase = dot(axis, p) - travel;
  return projection.x * sin(phase) + dot(axis, projection.yz) * cos(phase);
}

// _WATER_DEPTH = round(metres * 64) + marine. _WATER_MOTION = height,
// choppiness and clock multiplier. Cascade XY carries crest and fall.
vec3 ashfoxWaterMotion(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds, vec3 projection) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
  float chop = clamp(motion.y / 0.35, 0.15, 3.0);
  float t = seconds * motion.z;
  vec2 gain = vec2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
  vec3 disp = ashfoxSwell(p, vec2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, projection);
  disp += ashfoxSwell(p, vec2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, projection);
  disp += ashfoxSwell(p, vec2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, projection);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  float a = ashfoxChop(p, dir * 2.4 + side * 1.1, t * 3.8, projection);
  float b = ashfoxChop(p, dir * 4.3 - side * 1.7, t * 5.2, projection);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale;
  return disp + vec3(0.0, (a * 0.62 + b * 0.38) * 0.011 * river * chop, 0.0);
}

vec3 ashfoxWaterNormal(vec3 n, vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds) {
  vec3 dx = vec3(1.0, 0.0, 0.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 1.0, 0.0));
  vec3 dz = vec3(0.0, 0.0, 1.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 0.0, 1.0));
  return normalize(n + (cross(dz, dx) - vec3(0.0, 1.0, 0.0)) * n.y);
}
