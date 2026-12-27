// Canonical Ashfox dielectric glass pane WGSL kernels for Bevy 0.20.1.
// Matches getArtDirectionMaterial('glass_clear') and worldWindowLod.ts: one nonmetal pane at all distances.

const ASHFOX_GLASS_F0: f32 = 0.04; // ((1.5 - 1.0) / (1.5 + 1.0))^2

fn ashfox_glass_fresnel(cos_theta: f32) -> f32 {
    let m = 1.0 - clamp(cos_theta, 0.0, 1.0);
    let m2 = m * m;
    return ASHFOX_GLASS_F0 + (1.0 - ASHFOX_GLASS_F0) * m2 * m2 * m;
}

// The framebuffer supplies the interior. Premultiplied blending has one
// destination weight, so use the luminance of the tinted pane transmission.
fn ashfox_glass_resolve(
    reflection_linear: vec3<f32>,
    emissive_linear: vec3<f32>,
    tint_linear: vec3<f32>,
    thickness_m: f32,
    cos_theta: f32,
) -> vec4<f32> {
    let f = ashfox_glass_fresnel(cos_theta);
    let path_m = max(thickness_m, 0.0) / max(cos_theta, 0.08);
    let tint = pow(clamp(tint_linear, vec3<f32>(0.001), vec3<f32>(1.0)), vec3<f32>(path_m));
    let transmission = (1.0 - f) * (1.0 - f);
    let alpha = 1.0 - transmission * dot(tint, vec3<f32>(0.2126, 0.7152, 0.0722));
    return vec4<f32>(reflection_linear * (1.0 - transmission) + emissive_linear * alpha, alpha);
}
