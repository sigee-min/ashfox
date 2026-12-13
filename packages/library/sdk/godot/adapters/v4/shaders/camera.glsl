#version 450
// @kernel

layout(local_size_x=8, local_size_y=8) in;
layout(set=0,binding=0,rgba16f) uniform image2D scene;
layout(set=0,binding=1) uniform sampler2D depthMap;
layout(set=0,binding=2,std430) buffer History { float ev; float focus; float gain; float background; vec2 partials[]; };
layout(set=0,binding=3,rgba16f) uniform image2D nearField;
layout(set=0,binding=4,rgba16f) uniform image2D farField;
layout(set=0,binding=5) uniform sampler2D nearSource;
layout(set=0,binding=6) uniform sampler2D farSource;

layout(push_constant,std430) uniform Camera {
  float stage, dt, reset, automatic;
  float bias, low, high, center;
  float brighten, darken, meterScale, lensScale;
  float taps, maxCoc, aperture, distanceM;
  vec2 focusUv;
  float focal, wasTracking;
  vec4 clipping;
} c;

float viewDepth(vec2 uv) {
  float d = textureLod(depthMap, uv, 0.0).r;
  // Forward+ uses reverse Z, with near at 1 and far at 0.
  return c.clipping.x * c.clipping.y / mix(c.clipping.x, c.clipping.y, d);
}

float radius() {
  return c.maxCoc * float(imageSize(scene).y) / 1080.0;
}

float coc(float depth) {
  float pixels = float(imageSize(scene).y) / 0.024;
  return clamp(ashfoxCircleOfConfusion(depth, focus, c.focal, c.aperture, pixels), -radius(), radius());
}

void updateFocus() {
  bool track = c.focusUv.x >= 0.0 && c.lensScale > 0.0;
  float measured = track ? viewDepth(c.focusUv) : c.distanceM;
  focus = track && c.reset == 0.0 && c.wasTracking > 0.0
    ? mix(focus, measured, 1.0 - exp(-12.0 * c.dt)) : measured;
  background = coc(viewDepth(vec2(0.75, 0.5)));
  if (c.automatic == 0.0) ev = 0.0;
}

void setupFields(ivec2 pixel, vec2 uv) {
  float signedCoc = coc(viewDepth(uv)) / radius();
  ivec2 size = imageSize(scene);
  vec2 center = uv * vec2(size) - 0.5;
  ivec2 a = max(ivec2(floor(center)), ivec2(0));
  ivec2 b = min(a + 1, size - 1);
  vec2 f = fract(center);
  vec4 color = mix(mix(imageLoad(scene,a), imageLoad(scene,ivec2(b.x,a.y)), f.x),
                   mix(imageLoad(scene,ivec2(a.x,b.y)), imageLoad(scene,b), f.x), f.y);
  imageStore(nearField, pixel, vec4(color.rgb, 1.0) * max(-signedCoc, 0.0));
  imageStore(farField, pixel, vec4(color.rgb, 1.0) * max(signedCoc, 0.0));
}

void gatherFields(ivec2 pixel, vec2 uv) {
  vec4 n = textureLod(nearSource, uv, 0.0);
  vec4 f = textureLod(farSource, uv, 0.0);
  float farAlpha = f.a;
  float coverage = min(n.a, 1.0);
  for (int i = 0; i < int(c.taps); ++i) {
    float r = sqrt((float(i) + 0.5) / c.taps);
    float angle = float(i) * 2.399963229728653;
    vec2 offset = vec2(cos(angle), sin(angle)) * r * radius() / vec2(imageSize(scene));
    vec4 front = textureLod(nearSource, uv + offset, 0.0);
    float w = clamp((front.a - r) * radius() * c.lensScale + 0.5, 0.0, 1.0);
    n += front * w;
    coverage += w * min(front.a, 1.0);
    vec4 back = textureLod(farSource, uv + offset * farAlpha, 0.0);
    f += back * smoothstep(0.0, max(farAlpha, 0.0001), back.a);
  }
  coverage = clamp(coverage * 4.0 / (c.taps + 1.0), 0.0, 1.0);
  imageStore(nearField, pixel, vec4(n.rgb * coverage / max(n.a, 0.0001), coverage));
  imageStore(farField, pixel, vec4(f.rgb / max(f.a, 0.0001), min(f.a, 1.0)));
}

vec3 resolve(vec3 sharp, vec2 uv) {
  if (c.lensScale == 0.0) return sharp;
  vec4 n = textureLod(nearSource, uv, 0.0);
  vec4 f = textureLod(farSource, uv, 0.0);
  float blend = smoothstep(0.25, 1.0, coc(viewDepth(uv))) * f.a;
  return mix(sharp, f.rgb, blend) * (1.0 - n.a) + n.rgb;
}

// Reproduce the quarter-bloom alpha channel, including odd-sized edge footprints.
float quarterLog(ivec2 pixel, ivec2 quarter) {
  ivec2 size = imageSize(scene);
  pixel = clamp(pixel, ivec2(0), quarter - 1);
  ivec2 start = pixel * size / quarter;
  ivec2 end = (pixel + 1) * size / quarter;
  vec2 center = (vec2(pixel) + 0.5) / vec2(quarter);
  vec4 n = vec4(0.0), f = vec4(0.0);
  float blend = 0.0;
  if (c.lensScale > 0.0) {
    n = textureLod(nearSource, center, 0.0);
    f = textureLod(farSource, center, 0.0);
    blend = smoothstep(0.25, 1.0, coc(viewDepth(center))) * f.a;
  }
  float sum = 0.0;
  for (int y = start.y; y < end.y; ++y) {
    for (int x = start.x; x < end.x; ++x) {
      vec3 sharp = imageLoad(scene, ivec2(x,y)).rgb;
      vec3 color = mix(sharp, f.rgb, blend) * (1.0 - n.a) + n.rgb;
      sum += dot(max(color, 0.0), vec3(0.2126, 0.7152, 0.0722));
    }
  }
  ivec2 extent = end - start;
  return log2(max(sum / float(extent.x * extent.y), 0.0000152587890625));
}

float logLuma(vec2 uv) {
  ivec2 quarter = max(ivec2(1), imageSize(scene) / 4);
  vec2 coord = uv * vec2(quarter) - 0.5;
  ivec2 p = ivec2(floor(coord));
  vec2 t = fract(coord);
  return mix(mix(quarterLog(p, quarter), quarterLog(p + ivec2(1,0), quarter), t.x),
             mix(quarterLog(p + ivec2(0,1), quarter), quarterLog(p + 1, quarter), t.x), t.y);
}

shared vec2 sums[64];
void meter() {
  uint index = gl_LocalInvocationIndex;
  ivec2 size = max(ivec2(1), ivec2(vec2(imageSize(scene)) * c.meterScale));
  vec2 sum = vec2(0.0);
  if (c.stage == 5.0) {
    int groups = (size.x * size.y + 63) / 64;
    for (int i = int(index); i < groups; i += 64) sum += partials[i];
  } else {
    int i = int(gl_GlobalInvocationID.x + gl_GlobalInvocationID.y * gl_NumWorkGroups.x * 8u);
    if (i < size.x * size.y) {
      vec2 uv = (vec2(i % size.x, i / size.x) + 0.5) / vec2(size);
      sum = vec2(logLuma(uv), 1.0) * ashfoxMeterWeight(uv, c.center);
    }
  }
  sums[index] = sum;
  barrier();
  for (uint stride = 32u; stride > 0u; stride >>= 1u) {
    if (index < stride) sums[index] += sums[index + stride];
    barrier();
  }
  if (index == 0u) {
    if (c.stage == 3.0) {
      partials[gl_WorkGroupID.x] = sums[0];
      return;
    }
    float target = clamp(0.25 * (-2.47393119 - sums[0].x / sums[0].y), c.low, c.high);
    ev = c.reset > 0.0 ? clamp(0.0, c.low, c.high)
      : ashfoxAdaptExposure(ev, target, c.brighten, c.darken, c.dt);
  }
}

void main() {
  ivec2 pixel = ivec2(gl_GlobalInvocationID.xy);
  if (c.stage == 0.0) {
    if (gl_LocalInvocationIndex == 0u) updateFocus();
  } else if (c.stage == 3.0 || c.stage == 5.0) {
    meter();
  } else if (c.stage == 4.0) {
    if (any(greaterThanEqual(pixel, imageSize(scene)))) return;
    vec2 uv = (vec2(pixel) + 0.5) / vec2(imageSize(scene));
    if (all(equal(pixel, ivec2(0)))) gain = exp2(c.bias + ev);
    vec4 source = imageLoad(scene, pixel);
    imageStore(scene, pixel, vec4(resolve(source.rgb, uv), source.a));
  } else {
    if (any(greaterThanEqual(pixel, imageSize(nearField)))) return;
    vec2 uv = (vec2(pixel) + 0.5) / vec2(imageSize(nearField));
    if (c.stage == 1.0) setupFields(pixel, uv);
    else gatherFields(pixel, uv);
  }
}
