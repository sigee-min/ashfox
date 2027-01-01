#include <fog_pars_vertex>
uniform bool uBurst;
uniform vec3 uControls;
varying vec3 vView;
varying vec3 vNormal;
uniform int uCount;
uniform sampler2D uMap;
varying vec4 vFrames;
attribute mat4 aEffect;
varying vec2 vRadiance;
uniform highp sampler2D uKeys;
varying vec2 vUv;
varying vec4 vTint;
varying float vAge;
vec4 ashfoxKey(int i) {
  int w = textureSize(uKeys,0).x;
  return texelFetch(uKeys,ivec2(i%w,i/w),0);
}
// @ashfox:generated-start effect
// @ashfox:generated-end effect
void main(){
  vec3 center, velocity;
  vec3 extent;
  vec4 q;
  float roll;
  mat4 pose = aEffect;
  vRadiance = vec2(pose[1].w, pose[2].w);
  pose[0].w = pose[1].w = pose[2].w = 0.0;
  mat4 model = modelMatrix * pose;
  mat4 mv = modelViewMatrix * pose;
  vTint = ashfoxEffect(aEffect[0].w, gl_InstanceID % uCount, center, extent, velocity, vAge, roll, q);
  if (vTint.a <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  vec4 mvPosition = mv * vec4(uBurst ? center : position, 1.0);
  vUv = uv;
  vec3 n = normal;
  if (uBurst && uControls.z < 0.0) {
    vec3 p = position * extent;
    p += 2.0 * cross(q.xyz, cross(q.xyz,p) + q.w*p);
    n = normal / max(extent, vec3(1e-7));
    n += 2.0 * cross(q.xyz, cross(q.xyz,n) + q.w*n);
    mvPosition = mv * vec4(center+p,1.0);
    vTint.rgb *= 0.52 + 0.62 * max(0.0,dot(normalize(mat3(model)*n),normalize(vec3(-0.4,0.9,0.35))));
  } else if (uBurst) {
    mvPosition.xy += ashfoxStreak((mat3(mv)*velocity).xy, position.xy*extent.xy, roll) * length(model[1].xyz);
    vUv = position.xy*0.5+0.5;
    if (uControls.y > 0.5) {
      vec2 size = vec2(textureSize(uMap, 0));
      vec2 cell = (vec2(1.5) + vUv * (size * 0.5 - 3.0)) / size;
      float frame = vAge * 3.0;
      float i = floor(frame), j = min(3.0, i + 1.0);
      vFrames = cell.xyxy + 0.5 * vec4(mod(i, 2.0), floor(i * 0.5), mod(j, 2.0), floor(j * 0.5));
      vTint.a *= 1.0 - smoothstep(0.35, 1.0, vAge);
      vAge = fract(frame);
    }
  }
  if (!uBurst && uControls.y > 0.5) {
    mvPosition = mv[3];
    mvPosition.xy += position.xy * vec2(length(model[0].xyz),length(model[1].xyz));
  }
  vView = -mvPosition.xyz;
  vNormal = transpose(inverse(mat3(mv))) * n;
  gl_Position=projectionMatrix*mvPosition;
  #include <fog_vertex>
}
