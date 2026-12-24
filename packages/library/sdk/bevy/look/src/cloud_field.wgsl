// The function the cloud noise texture is baked from, for the bake pass.

// @ashfox:generated-start cloudField
// Generated from packages/library/sdk/shader-core/cloudField.core.glsl (wgsl); do not edit.
// The noise field both engines' clouds are made of, as one stored texel: R is gradient noise, read
// back as R * 1.5 - 0.25; G is 1 - F1 cell noise. It is periodic over 16 noise cells, and uvw is the
// texel's centre over the texture's side. Each engine bakes it once into an RG8 3D texture. The
// lattice comes from an integer hash, so every GPU draws the same one.

// pcg3d over 32-bit wrapping integers.
fn ashfoxCloudFieldHash(seed: vec3<u32>) -> vec3<u32> {
  var v: vec3<u32> = seed * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v = v ^ (v >> vec3<u32>(16u));
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

fn ashfoxCloudField(uvw: vec3<f32>) -> vec2<f32> {
  var p: vec3<f32> = uvw * 16.0;
  var cell: vec3<i32> = vec3<i32>(floor(p));
  var f: vec3<f32> = p - floor(p);
  var fade: vec3<f32> = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  var sum: f32 = 0.0;
  for (var c: i32 = 0; c < 8; c += 1) {
    var corner: vec3<i32> = vec3<i32>(c & 1, (c >> 1) & 1, c >> 2);
    var weight: vec3<f32> = mix(1.0 - fade, fade, vec3<f32>(corner));
    var h: vec3<u32> = ashfoxCloudFieldHash(vec3<u32>((cell + corner) % 16));
    var gradient: vec3<f32> = vec3<f32>(h >> vec3<u32>(8u)) / 16777215.0 * 2.0 - 1.0;
    sum += weight.x * weight.y * weight.z * dot(gradient, f - vec3<f32>(corner));
  }
  var nearest: f32 = 1.0;
  for (var c: i32 = 0; c < 27; c += 1) {
    var offset: vec3<i32> = vec3<i32>(c % 3, (c / 3) % 3, c / 9) - 1;
    var h: vec3<u32> = ashfoxCloudFieldHash(vec3<u32>((cell + offset + 16) % 16) + 16u);
    var seat: vec3<f32> = 0.075 + 0.85 * (vec3<f32>(h >> vec3<u32>(8u)) / 16777216.0);
    var gap: vec3<f32> = vec3<f32>(offset) + seat - f;
    nearest = min(nearest, dot(gap, gap));
  }
  return vec2<f32>((0.5 + 0.5 * sum + 0.25) / 1.5, 1.0 - sqrt(nearest));
}
// @ashfox:generated-end cloudField
