uniform float uIsAdditive;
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
varying vec4 vFrames;
varying vec4 vTint;
varying float vAge;
// @ashfox:generated-start erosion
// @ashfox:generated-end erosion
void main(){
  vec4 texel;
  if(uBurst && uControls.y>0.5){
    texel=mix(textureLod(uMap,vFrames.xy,0.0),textureLod(uMap,vFrames.zw,0.0),vAge);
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
  if (uAshfoxUnderwater > 0.0 && !uAshfoxWaterCapture)
    gl_FragColor.rgb = ashfoxWaterPath(gl_FragColor.rgb, length(vView), 1.0 - uIsAdditive);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  if (uAshfoxUnderwater == 0.0) {
    #include <fog_fragment>
  }
}
