// Bevy's side of the cloud field, in the module of agx.wgsl, atmosphere.wgsl, cloud_field.wgsl and
// aerial_agx.wgsl: the texel the kernel reads its two noises from, and the pass that bakes it
// (clouds.rs).

@group(0) @binding(22) var cloud_field: texture_3d<f32>;
@group(0) @binding(23) var cloud_field_sampler: sampler;
@group(0) @binding(24) var<storage, read_write> cloud_field_out: array<u32>;

fn ashfoxCloudFieldTexel(uvw: vec3<f32>) -> vec2<f32> {
    return textureSampleLevel(cloud_field, cloud_field_sampler, uvw, 0.0).xy;
}

// The kernel's ashfoxCloudField at every texel: two texels to a word, x fastest, so that a row of
// the texture is one aligned row of the copy.
@compute @workgroup_size(64)
fn ashfox_cloud_bake(@builtin(global_invocation_id) id: vec3<u32>) {
    let side = textureDimensions(cloud_field).x;
    let row = id.x / (side / 2u);
    let at = vec3<f32>(vec3<u32>((id.x % (side / 2u)) * 2u, row % side, row / side)) + 0.5;
    let next = at + vec3<f32>(1.0, 0.0, 0.0);
    cloud_field_out[id.x] = pack4x8unorm(vec4<f32>(ashfoxCloudField(at / f32(side)), ashfoxCloudField(next / f32(side))));
}
