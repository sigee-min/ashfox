#version 450
// @ashfox:tuning
layout(push_constant, std430) uniform Camera {
  mat4 projection;
  mat3x4 viewRows;
  vec4 clockRain;
} camera;
layout(set = 0, binding = 0, std430) readonly buffer Surface {
  vec4 optics;
  vec4 material;
  vec4 sky;
  vec4 openings[ASHFOX_SUB_MAX_OPENINGS];
  vec4 zonesXZ[ASHFOX_SUB_MAX_ZONES];
  vec4 zonesY[ASHFOX_SUB_MAX_ZONES];
  float data[];
} body;
#define water_time camera.clockRain.x
#define uAshfoxRainIntensity camera.clockRain.y
#define uAshfoxRippleTime camera.clockRain.z
#define flow_speed body.optics.x
#define wave_height body.optics.y
#define uChoppiness body.optics.z
#define toksvig_m body.optics.w
#define ggx_roughness body.material.x
#define uHasRippleMap body.material.y
#ifdef VERTEX_STAGE
#define IO out
#else
#define IO in
#endif
layout(location = 0) IO vec3 v_world_pos;
layout(location = 1) IO vec3 v_world_norm;
layout(location = 2) IO vec2 vFlow;
layout(location = 3) IO vec2 UV;
layout(location = 4) IO vec3 vCascade;
layout(location = 5) IO float v_sky_exposure;
layout(location = 6) IO vec3 eye;

#ifdef VERTEX_STAGE
#define sub_opening_count body.sky.x
#define sub_zone_count body.sky.y
#define sub_openings body.openings
#define sub_zones_xz body.zonesXZ
#define sub_zones_y body.zonesY
// @ashfox:sky
// @ashfox:motion
vec4 attribute4(int i) {
  return vec4(body.data[i], body.data[i+1], body.data[i+2], body.data[i+3]);
}

void main() {
  int i = int(body.material.z) + int(body.data[gl_VertexIndex]) * 16;
  vec4 pos = attribute4(i);
  vec4 norm = attribute4(i+4);
  vec4 CUSTOM1 = attribute4(i+8);
  vec4 CUSTOM2 = attribute4(i+12);
  vec3 wp = pos.xyz;
  vec3 wn = norm.xyz;
  // @ashfox:displace
  v_world_pos = wp + disp;
  v_world_norm = wn;
  vFlow = CUSTOM1.xy;
  UV = vec2(pos.w, norm.w);
  vCascade = vec3(CUSTOM2.zw, 0.0);
  float exposure = body.data[int(body.material.w) + int(body.data[gl_VertexIndex])];
  v_sky_exposure = exposure >= 0.0 ? exposure : ashfox_water_sky_access(v_world_pos);
  eye = vec4(v_world_pos, 1.0) * camera.viewRows;
  gl_Position = camera.projection * vec4(eye, 1.0);
}
#else
layout(set = 0, binding = 1) uniform sampler2D depthBuffer;
layout(set = 0, binding = 2) uniform sampler2D ripple_map;
layout(set = 0, binding = 3, rgba8) uniform writeonly image2D receivers;
// @ashfox:noise
// @ashfox:wetness
// @ashfox:ripple

// A resolved MSAA sample can be up to half a pixel from the fragment centre.
bool visibleWater(float z, float sceneZ, float slope) {
  return abs(z - sceneZ) <= 0.5 * slope + 0.00000012;
}

vec4 waterReceiver(vec3 normal, vec3 viewRay, float roughness) {
  // Overwrite the opaque receiver even when viewing the water from below.
  if (dot(normal, viewRay) >= 0.0) {
    roughness = 1.0;
  }
  return vec4(normal * 0.5 + 0.5, roughness * (127.0 / 255.0));
}

void main() {
  ivec2 pixel = ivec2(gl_FragCoord.xy);
  float z = gl_FragCoord.z;
  if (!visibleWater(z, texelFetch(depthBuffer, pixel, 0).r, fwidth(z))) discard;
  float dist = length(eye);
  // @ashfox:surface
  vec3 normal = normalize(vec4(N, 0.0) * camera.viewRows);
  vec3 viewRay = camera.projection[3][3] == 1.0 ? vec3(0.0, 0.0, -1.0) : eye;
  imageStore(receivers, pixel, waterReceiver(normal, viewRay, ggx_roughness));
}
#endif
