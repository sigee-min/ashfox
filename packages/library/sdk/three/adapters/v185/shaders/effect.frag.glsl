#include <fog_pars_fragment>
uniform vec3 uTint;
uniform bool uBurst;
uniform vec3 uControls;
uniform vec4 uGlow;
uniform vec4 uAxis;
uniform float uHasSceneDepth;
uniform sampler2D uSceneDepthTex;
uniform mat4 uSceneProjectionInverse;
uniform float uReversedDepth;
varying vec3 vView;
varying vec3 vNormal;
uniform sampler2D uMap;
varying vec2 vRadiance;
varying vec2 vUv;
varying vec4 vTint;
varying float vAge;
// @ashfox:generated-start erosion
// Generated from packages/library/sdk/shader-core/erosion.core.glsl (glsl); do not edit.
// Sample a moving field at fixed sprite texel centres, independent of screen scale.
vec2 ashfoxFeature(vec2 p) {
  vec3 h = fract(p.xyx * vec3(0.1031, 0.1030, 0.0973));
  h += vec3(dot(h, h.yzx + vec3(33.33, 33.33, 33.33)));
  return fract((h.xx + h.yz) * h.zy);
}

float ashfoxCellDistance(vec2 p) {
  float nearest = 2.0;
  for (int y = 0; y < 3; y++) {
    for (int x = 0; x < 3; x++) {
      vec2 cell = floor(p) + vec2(float(x) - 1.0, float(y) - 1.0);
      vec2 delta = cell + ashfoxFeature(cell) - p;
      nearest = min(nearest, dot(delta, delta));
    }
  }
  return sqrt(nearest);
}

float ashfoxCorner(vec2 cell, vec2 offset) {
  vec2 g = ashfoxFeature(cell) * 2.0 - vec2(1.0, 1.0);
  float w = max(0.5 - dot(offset, offset), 0.0);
  return w * w * w * w * dot(g, offset);
}

float ashfoxSimplex(vec2 p) {
  vec2 cell = floor(p + vec2(0.3660254, 0.3660254) * (p.x + p.y));
  vec2 a = p - cell + vec2(0.21132487, 0.21132487) * (cell.x + cell.y);
  vec2 stepDir = vec2(0.0, 1.0);
  if (a.x > a.y) stepDir = vec2(1.0, 0.0);
  float n = ashfoxCorner(cell, a);
  n += ashfoxCorner(cell + stepDir, a - stepDir + vec2(0.21132487, 0.21132487));
  n += ashfoxCorner(cell + vec2(1.0, 1.0), a - vec2(0.57735027, 0.57735027));
  return 0.5 + 43.0 * n;
}

vec4 ashfoxErode(vec4 texel, vec2 uv, float age, vec3 controls, vec4 glow, vec4 axis, float facing) {
  vec2 seed = vec2(glow.w, axis.z);
  vec2 scroll = vec2(0.87, -1.63) * age;
  vec2 p = uv * 6.0 + scroll + ashfoxFeature(seed) * 93.0;
  vec2 d = uv - vec2(0.5, 0.5);
  float field = 0.0;
  if (controls.x == 1.0) {
    field = ashfoxCellDistance(p);
  } else {
    float n = ashfoxSimplex(p);
    field = n;
    if (controls.x == 3.0) field = 0.5 + dot(d, axis.xy) + (n - 0.5) * 0.32;
    if (controls.x == 4.0) field = 1.0 - length(d) * 1.55 + (n - 0.5) * 0.42;
  }
  float width = controls.z;
  float margin = clamp(field, 0.0, 1.0) - mix(-width, 1.0, age);
  float coverage = smoothstep(0.0, width, margin);
  float edge = 1.0 - smoothstep(width, 2.0 * width, margin);
  float rim = pow(clamp(1.0 - abs(facing), 0.0, 1.0), 5.0);
  return vec4(texel.rgb + glow.rgb * (2.5 * edge + 0.35 * rim), texel.a * coverage);
}

float ashfoxContact(float raw, float ndc, vec4 zw, float depth, float nearDepth) {
  float w = ndc * zw.y + zw.w;
  float fade = smoothstep(nearDepth, nearDepth + 0.06, depth);
  if (raw == 0.0 || abs(w) < 1e-8) return fade;
  float scene = -(ndc * zw.x + zw.z) / w;
  return fade * smoothstep(0.0, 0.085, scene - depth);
}
// @ashfox:generated-end erosion
void main(){
  vec4 texel;
  if(uBurst && uControls.y>0.5){
    vec2 size=vec2(textureSize(uMap,0));
    vec2 stride=size*0.5;
    vec2 cell=vec2(1.5)+vUv*(stride-3.0);
    float frame=vAge*3.0;
    float i=floor(frame), j=min(3.0,i+1.0);
    vec2 a=vec2(mod(i,2.0),floor(i*0.5));
    vec2 b=vec2(mod(j,2.0),floor(j*0.5));
    texel=mix(textureLod(uMap,(cell+a*stride)/size,0.0),textureLod(uMap,(cell+b*stride)/size,0.0),fract(frame));
    texel.a*=1.0-smoothstep(0.35,1.0,vAge);
  }else texel=texture2D(uMap,vUv);
  if(uControls.x>0.0){
    ivec2 size=textureSize(uMap,0);
    ivec2 cell=clamp(ivec2(vUv*vec2(size)),ivec2(0),size-1);
    vec2 uv=(vec2(cell)+0.5)/vec2(size);
    vec2 disk=uv*2.0-1.0;
    float facing=uControls.y>0.5?sqrt(max(0.0,1.0-dot(disk,disk))):dot(normalize(vNormal),normalize(vView));
    texel=ashfoxErode(texelFetch(uMap,cell,0),uv,vAge,uControls,uGlow,uAxis,facing);
  }
  if(uControls.y>0.5 && uHasSceneDepth>0.5){
    float raw=texelFetch(uSceneDepthTex,ivec2(gl_FragCoord.xy),0).r;
    bool reversed=uReversedDepth>0.5;
    vec4 zw=vec4(uSceneProjectionInverse[2].zw,uSceneProjectionInverse[3].zw);
    float nearZ=reversed?1.0:-1.0;
    float nearDepth=-(zw.x*nearZ+zw.z)/(zw.y*nearZ+zw.w);
    texel.a*=ashfoxContact(reversed?raw:1.0-raw,reversed?raw:raw*2.0-1.0,zw,vView.z,nearDepth);
  }
  vec4 color=texel*vTint*vec4(uTint,1.0);
  float h=vRadiance.y;
  vec3 rgb=h<1.0 ? mix(color.rgb,color.brg,h) : h<2.0 ? mix(color.brg,color.gbr,h-1.0) : mix(color.gbr,color.rgb,h-2.0);
  gl_FragColor=vec4(rgb*vRadiance.x,color.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
