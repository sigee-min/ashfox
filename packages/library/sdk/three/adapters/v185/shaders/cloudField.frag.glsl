// Writes one slice of the 3D cloud noise texture: the texel at this fragment.
uniform float uSlice;
uniform float uSide;

// @ashfox:generated-start cloudField
// Generated from packages/library/sdk/shader-core/cloudField.core.glsl (glsl); do not edit.
// The noise field both engines' clouds are made of, as one stored texel: R is gradient noise, read
// back as R * 1.5 - 0.25; G is 1 - F1 cell noise. It is periodic over 16 noise cells, and uvw is the
// texel's centre over the texture's side. Each engine bakes it once into an RG8 3D texture. The
// lattice comes from an integer hash, so every GPU draws the same one.

// pcg3d over 32-bit wrapping integers.
uvec3 ashfoxCloudFieldHash(uvec3 seed) {
  uvec3 v = seed * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v = v ^ (v >> uvec3(16u));
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

vec2 ashfoxCloudField(vec3 uvw) {
  vec3 p = uvw * 16.0;
  ivec3 cell = ivec3(floor(p));
  vec3 f = p - floor(p);
  vec3 fade = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float sum = 0.0;
  for (int c = 0; c < 8; c++) {
    ivec3 corner = ivec3(c & 1, (c >> 1) & 1, c >> 2);
    vec3 weight = mix(1.0 - fade, fade, vec3(corner));
    uvec3 h = ashfoxCloudFieldHash(uvec3((cell + corner) % 16));
    vec3 gradient = vec3(h >> uvec3(8u)) / 16777215.0 * 2.0 - 1.0;
    sum += weight.x * weight.y * weight.z * dot(gradient, f - vec3(corner));
  }
  float nearest = 1.0;
  for (int c = 0; c < 27; c++) {
    ivec3 offset = ivec3(c % 3, (c / 3) % 3, c / 9) - 1;
    uvec3 h = ashfoxCloudFieldHash(uvec3((cell + offset + 16) % 16) + 16u);
    vec3 seat = 0.075 + 0.85 * (vec3(h >> uvec3(8u)) / 16777216.0);
    vec3 gap = vec3(offset) + seat - f;
    nearest = min(nearest, dot(gap, gap));
  }
  return vec2((0.5 + 0.5 * sum + 0.25) / 1.5, 1.0 - sqrt(nearest));
}
// @ashfox:generated-end cloudField

void main() {
  vec3 uvw = vec3(gl_FragCoord.xy, uSlice + 0.5) / uSide;
  gl_FragColor = vec4(ashfoxCloudField(uvw), 0.0, 1.0);
}
