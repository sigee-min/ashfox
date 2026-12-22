// Canonical Ashfox dielectric glass pane WGSL kernels for Bevy 0.20.1.
// Matches getArtDirectionMaterial('glass_clear') and worldWindowLod.ts: one nonmetal pane at all distances.

const ASHFOX_GLASS_IOR: f32 = 1.5;
const ASHFOX_GLASS_F0: f32 = 0.04; // ((1.5 - 1.0) / (1.5 + 1.0))^2
const ASHFOX_GLASS_ROUGHNESS: f32 = 0.06;
// Two air-glass Fresnel interfaces at normal incidence: 1 - (1 - F0)^2 = 0.0784.
const ASHFOX_GLASS_NORMAL_ALPHA: f32 = 0.0784;

struct AshfoxGlassParams {
    tint_linear: vec3<f32>,
    emissive_linear: vec3<f32>,
    thickness_m: f32,
    roughness: f32,
}

fn ashfox_glass_fresnel(cos_theta: f32) -> f32 {
    let m = 1.0 - clamp(cos_theta, 0.0, 1.0);
    let m2 = m * m;
    return ASHFOX_GLASS_F0 + (1.0 - ASHFOX_GLASS_F0) * m2 * m2 * m;
}

// Single dielectric pane transmittance via Beer-Lambert attenuation (nonmetal, no unlit amber glow).
fn ashfox_glass_transmittance(tint_linear: vec3<f32>, thickness_m: f32, cos_theta: f32) -> vec3<f32> {
    let safe_cos = max(abs(cos_theta), 0.08);
    let path_m = max(thickness_m, 0.0) / safe_cos;
    let absorption = -log(max(tint_linear, vec3<f32>(0.001)));
    let f = ashfox_glass_fresnel(cos_theta);
    return exp(-absorption * path_m) * (1.0 - f);
}

// Combines transmitted interior depth, angle-dependent sky/lamp reflection, and scheduled authored emission.
// Returns premultiplied RGBA matching Three.js normal-blended dielectric glass (`opacity = alpha`):
// the real room behind the pane stays visible through `(1 - alpha)` instead of being covered by flat emission.
fn ashfox_glass_resolve(
    interior_linear: vec3<f32>,
    reflection_linear: vec3<f32>,
    emissive_linear: vec3<f32>,
    tint_linear: vec3<f32>,
    thickness_m: f32,
    cos_theta: f32,
) -> vec4<f32> {
    let f = ashfox_glass_fresnel(cos_theta);
    let tr = ashfox_glass_transmittance(tint_linear, thickness_m, cos_theta);
    let alpha = clamp(1.0 - (1.0 - ASHFOX_GLASS_NORMAL_ALPHA) * (1.0 - f), 0.0, 1.0);
    let rgb = interior_linear * tr * alpha + reflection_linear * f + max(emissive_linear, vec3<f32>(0.0)) * alpha;
    return vec4<f32>(rgb, alpha);
}
