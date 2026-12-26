#include <fog_pars_fragment>
uniform vec3 uTint;
uniform vec3 uAtlas;
uniform sampler2D uMap;
uniform vec2 uRadiance;
varying vec2 vUv;
varying vec4 vTint;
varying float vAge;
vec4 cell(float f) {
  vec2 margin=0.5*uAtlas.xy/vec2(textureSize(uMap,0));
  vec2 base=vec2(mod(f,uAtlas.x),floor(f/uAtlas.x));
  return texture2D(uMap,(base+clamp(vUv,margin,1.0-margin))/uAtlas.xy);
}
void main(){
  float frame=vAge*(uAtlas.z-1.0);
  vec4 texel=mix(cell(floor(frame)),cell(ceil(frame)),fract(frame));
  vec4 color=texel*vTint*vec4(uTint,1.0);
  float h=uRadiance.y;
  vec3 rgb=h<1.0 ? mix(color.rgb,color.brg,h) : h<2.0 ? mix(color.brg,color.gbr,h-1.0) : mix(color.gbr,color.rgb,h-2.0);
  gl_FragColor=vec4(rgb*uRadiance.x,color.a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #include <fog_fragment>
}
