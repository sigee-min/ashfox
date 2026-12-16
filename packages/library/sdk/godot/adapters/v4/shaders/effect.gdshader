shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, unshaded;
uniform sampler2D keys : filter_nearest;
uniform sampler2D atlas : source_color, filter_linear, repeat_disable;
uniform sampler2D scene_depth : hint_depth_texture, filter_nearest;
uniform vec3 grid;
uniform vec3 tint;
uniform float clock_time;
uniform bool burst;
varying vec4 shade;
varying float life;
vec4 ashfoxKey(int i) {
  int w = textureSize(keys, 0).x;
  return texelFetch(keys, ivec2(i % w, i / w), 0);
}
// @ashfox:generated-start particleSurface
// Generated from packages/library/sdk/shader-core/particleSurface.core.glsl (gdshader); do not edit.
vec3 ashfoxSplashNormal(float dx, float dz, float span) {
  return normalize(vec3(-dx, span, -dz));
}

float ashfoxDepthFade(float gap, float width) {
  if (width > 0.0) { return smoothstep(0.0, width, gap); }
  return step(0.0, gap);
}
// @ashfox:generated-end particleSurface
// @ashfox:generated-start effect
// Generated from packages/library/sdk/shader-core/effect.core.glsl (gdshader); do not edit.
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

float ashfoxOpacity(float age, int count) {
  if (count == 0) return 1.0;
  vec3 a = ashfoxKey(2).xyz;
  for (int i = 1; i < count; i++) {
    vec3 b = ashfoxKey(i + 2).xyz;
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
  if (header.w == 0.0) {
    center = vec3(0.0, 0.0, 0.0);
    extent = vec2(0.0, 0.0);
    velocity = center;
    phase = clamp((clockTime - header.x) / max(1e-7, header.y - header.x), 0.0, 1.0);
    float alpha = clockTime >= header.x && clockTime <= header.y ? ashfoxOpacity(phase, count) : 0.0;
    return vec4(1.0, 1.0, 1.0, alpha);
  }
  int index = 2 + count + slot * 2;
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
  return vec4(rgb, age >= 0.0 && age < life ? 1.0 : 0.0);
}

vec2 ashfoxStreak(vec2 dir, vec2 p, float roll) {
  p = cos(roll) * p + sin(roll) * vec2(-p.y, p.x);
  vec2 up = length(dir) > 0.00001 ? normalize(dir) : vec2(0.0, 1.0);
  return up * p.y + vec2(up.y, -up.x) * p.x;
}
// @ashfox:generated-end effect
void vertex() {
  vec3 center, velocity;
  vec2 extent;
  float roll;
  shade = ashfoxEffect(clock_time, INSTANCE_ID, center, extent, velocity, life, roll);
  if (burst) {
    vec4 view = MODELVIEW_MATRIX * vec4(center,1.0);
    view.xy += ashfoxStreak((mat3(MODELVIEW_MATRIX)*velocity).xy, VERTEX.xy*extent, roll) * length(MODEL_MATRIX[1].xyz);
    MODELVIEW_MATRIX = mat4(1.0);
    VERTEX = view.xyz;
  }
}
vec4 cell(float frame, vec2 uv) {
  vec2 margin = grid.xy * 0.5 / vec2(textureSize(atlas,0));
  vec2 base = vec2(mod(frame,grid.x), floor(frame/grid.x));
  return texture(atlas,(base+clamp(uv,margin,1.0-margin))/grid.xy);
}
void fragment() {
  float frame = life*(grid.z-1.0);
  vec4 texel = mix(cell(floor(frame),UV),cell(ceil(frame),UV),fract(frame));
  float depth = textureLod(scene_depth,SCREEN_UV,0.0).r;
  #if CURRENT_RENDERER == RENDERER_COMPATIBILITY
    depth = depth * 2.0 - 1.0;
  #endif
  vec4 surface = INV_PROJECTION_MATRIX * vec4(SCREEN_UV*2.0-1.0,depth,1.0);
  ALBEDO = shade.rgb*texel.rgb*tint;
  ALPHA = texel.a*shade.a*ashfoxDepthFade(VERTEX.z-surface.z/surface.w,0.08);
}
