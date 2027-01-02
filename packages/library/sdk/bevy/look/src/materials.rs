//! Dielectric constants, shader kernels and the Bevy 0.20.1 `StandardMaterial` calibration.
//!
//! Bevy's PBR pipeline and the WGSL kernels own the shading.
//!
//! - Dielectric normal-incidence reflectance: `F0 = ((ior - 1) / (ior + 1))^2`.
//! - Bevy `StandardMaterial::reflectance` inverse of `0.16 * r^2 = F0`:
//!   `r = 2.5 * |ior - 1| / (ior + 1)`.

use crate::{LookError, check_range};

#[cfg(feature = "render")]
use bevy::pbr::StandardMaterial;

/// Canonical water WGSL kernels mirrored from `waterOptics.core.glsl` and `worldWater.frag.glsl`.
pub const WATER_SHADER_WGSL: &str =
    concat!(include_str!("shore.wgsl"), "\n", include_str!("water.wgsl"));
/// Canonical dielectric glass WGSL kernels mirrored from `glass_clear` and `worldWindowLod.ts`.
pub const GLASS_SHADER_WGSL: &str = include_str!("glass.wgsl");
/// Canonical wet-film, Lekner-Dorf darkening, and macro puddle WGSL kernels.
pub const WET_SHADER_WGSL: &str =
    concat!(include_str!("shore.wgsl"), "\n", include_str!("wet.wgsl"));
/// Air/water index of refraction shared with Three.js (`WORLD_WATER_TUNING.ior`).
pub const WATER_IOR: f64 = 1.333;
/// Architectural pane dielectric index of refraction shared with `glass_clear`.
pub const GLASS_IOR: f64 = 1.5;
/// Clear dielectric glass roughness shared with `glass_clear`.
pub const GLASS_ROUGHNESS: f64 = 0.06;
/// Two air-glass Fresnel interfaces at normal incidence (`1 - (1 - F0)^2` at IOR 1.5).
pub const GLASS_PANE_ALPHA: f64 = 0.0784;

#[cfg(feature = "render")]
const DEFAULT_DIELECTRIC_IOR: f64 = GLASS_IOR;
#[cfg(feature = "render")]
const IOR_EPS: f32 = 1e-4;
#[cfg(feature = "render")]
const BEVY_DEFAULT_REFLECTANCE: f32 = 0.5;

/// Exact dielectric normal-incidence Fresnel reflectance `F0 = ((ior - 1) / (ior + 1))^2`.
pub fn dielectric_f0_from_ior(ior: f64) -> Result<f64, LookError> {
    check_range(ior, 1.0, 4.0, "ior")?;
    let r = (ior - 1.0) / (ior + 1.0);
    Ok(r * r)
}

/// Maps physical IOR to Bevy 0.20.1 `StandardMaterial::reflectance` (`0.16 * r^2 = F0`).
pub fn bevy_reflectance_from_ior(ior: f64) -> Result<f32, LookError> {
    let f0 = dielectric_f0_from_ior(ior)?;
    Ok((f0 / 0.16).sqrt() as f32)
}

/// Schlick Fresnel approximation clamped to `[0, 1]` cosine with explicit grazing `f90`.
pub fn schlick_fresnel(cos_theta: f64, f0: f64, f90: f64) -> f64 {
    let m = 1.0 - cos_theta.clamp(0.0, 1.0);
    let m2 = m * m;
    f0 + (f90 - f0) * m2 * m2 * m
}

pub(crate) fn smoothstep(edge0: f64, edge1: f64, x: f64) -> f64 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Chan 2018 micro-shadowing aperture matching `ashfoxMicroShadow` in `terrainPom.core.glsl`.
pub fn micro_shadow(n_dot_l: f64, ao: f64) -> f64 {
    let a = ao.clamp(0.0, 1.0);
    (n_dot_l.clamp(0.0, 1.0) + 2.0 * a * a - 1.0).clamp(0.0, 1.0)
}

/// Lagarde & de Rousiers specular occlusion matching `ashfoxSpecularOcclusion` in GLSL.
pub fn specular_occlusion(n_dot_v: f64, ao: f64, roughness: f64) -> f64 {
    let nv = n_dot_v.clamp(0.0, 1.0);
    let a = ao.clamp(0.0, 1.0);
    let r = roughness.clamp(0.0, 1.0);
    ((nv + a).max(1e-4).powf(2.0_f64.powf(-16.0 * r - 1.0)) - 1.0 + a).clamp(0.0, 1.0)
}

/// Joint crevice cavity factor matching `ashfoxCreviceFactor` in `terrainPom.core.glsl`.
pub fn crevice_factor(ao: f64, height_norm: f64) -> f64 {
    let occ = 1.0 - ao.clamp(0.0, 1.0);
    let low = 1.0 - smoothstep(0.16, 0.72, height_norm.clamp(0.0, 1.0));
    (occ * 0.62 + low * 0.38).clamp(0.0, 1.0)
}

/// Dry crevice dirt response `(albedo_mul, rough_delta)` matching `ashfoxCreviceDirt` in GLSL.
pub fn crevice_dirt(dirt_amount: f64) -> (f64, f64) {
    let d = dirt_amount.clamp(0.0, 1.0);
    (1.0 - d * 0.42, d * 0.22)
}

/// Capillary water retained in recessed joints matching `ashfoxCreviceWater` in GLSL.
pub fn crevice_water(wetness: f64, ao: f64, height_norm: f64) -> f64 {
    let w = wetness.clamp(0.0, 1.0);
    if w <= 0.001 {
        return 0.0;
    }
    (w + (1.0 - w) * crevice_factor(ao, height_norm) * w).clamp(0.0, 1.0)
}

/// Applies calibrated dielectric `F0` from `ior` onto a converted glTF [`StandardMaterial`].
///
/// Only derives `reflectance` when the material still holds Bevy's default `0.5` (`F0 = 0.04`)
/// and `ior` differs from `1.5`, preserving any explicit `KHR_materials_specular` override.
#[cfg(feature = "render")]
pub fn calibrate_standard_material(mat: &mut StandardMaterial) {
    mat.perceptual_roughness = mat.perceptual_roughness.clamp(0.0, 1.0);
    mat.metallic = mat.metallic.clamp(0.0, 1.0);
    mat.clearcoat = mat.clearcoat.clamp(0.0, 1.0);
    mat.clearcoat_perceptual_roughness = mat.clearcoat_perceptual_roughness.clamp(0.0, 1.0);
    mat.specular_transmission = mat.specular_transmission.clamp(0.0, 1.0);
    let ior = f64::from(mat.ior);
    if ior.is_finite()
        && (1.0..=4.0).contains(&ior)
        && (mat.reflectance - BEVY_DEFAULT_REFLECTANCE).abs() <= IOR_EPS
        && (ior - DEFAULT_DIELECTRIC_IOR).abs() > f64::from(IOR_EPS)
        && let Ok(r) = bevy_reflectance_from_ior(ior)
    {
        mat.reflectance = r;
    }
}

/// Both dielectric surfaces use the camera's clustered lights and reflection probes.
/// Radiance from the view transmission texture is already exposed. Probe and light
/// values returned here are in scene units.
#[cfg(feature = "render")]
pub(crate) const DIELECTRIC_LIGHTING: &str = r#"
import bevy_pbr::render::{
    clustered_forward as clusters, mesh_view_bindings as scene,
    mesh_view_types, pbr_lighting as lighting, shadows,
    view_transformations::depth_ndc_to_view_z,
};
@if(ENVIRONMENT_MAP)
import bevy_pbr::light_probe::environment_map::compute_radiances;

struct SurfaceLight {
    sky: vec3<f32>,
    diffuse: vec3<f32>,
    glint: vec3<f32>,
    sun_visibility: f32,
    cloud: f32,
}

fn surface_light(pixel: vec4<f32>, p: vec4<f32>, n: vec3<f32>, v: vec3<f32>, rough: f32, f0: f32) -> SurfaceLight {
    let z = depth_ndc_to_view_z(pixel.z);
    let cluster = clusters::view_fragment_cluster_index(pixel.xy, z, view.clip_from_view[3].w == 1.0);
    var ranges = clusters::unpack_clusterable_object_index_ranges(cluster);
    let nv = clamp(dot(n, v), 0.0001, 1.0);
    var light: lighting::LightingInput;
    light.P = p.xyz;
    light.V = v;
    light.layers[0] = lighting::LayerLightingInput(n, reflect(-v, n), nv, rough, rough * rough);
    light.F0_dielectric = vec3<f32>(f0);
    light.F_ab = lighting::F_AB(rough, nv);
    var result: SurfaceLight;
    @if(ENVIRONMENT_MAP) {
        let probe = compute_radiances(light.layers[0], &ranges, p.xyz, false);
        result.sky = probe.radiance;
        result.diffuse = probe.irradiance;
    }
    for (var i = ranges.first_point_light_index_offset; i < ranges.first_spot_light_index_offset; i++) {
        let id = clusters::get_clusterable_object_id(i);
        var visibility = 1.0;
        if (scene::clustered_lights.data[id].flags & mesh_view_types::POINT_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u {
            visibility = shadows::fetch_point_shadow(id, p, n, pixel.xy);
        }
        result.glint += lighting::point_light(id, &light, false, true) * visibility;
    }
    result.sun_visibility = 1.0;
    result.cloud = 1.0;
    @if(LIGHT_TEXTURES) {
        // The sun's own light texture, as `lighting::directional_light` reads it.
        if scene::lights.n_directional_lights > 0u
            && scene::lights.directional_lights[0].decal_index != 0xFFFFFFFFu {
            let decal = scene::lights.directional_lights[0].decal_index;
            let local = (scene::clustered_decals.decals[decal].local_from_world * vec4<f32>(p.xyz, 1.0)).xy;
            let uv = local * vec2<f32>(-0.5, 0.5) + 0.5;
            result.cloud = textureSampleLevel(
                scene::clustered_decal_textures[scene::clustered_decals.decals[decal].base_color_texture_index],
                scene::clustered_decal_sampler, fract(uv), 0.0).r;
        }
    }
    for (var i = 0u; i < scene::lights.n_directional_lights; i++) {
        var visibility = 1.0;
        if (scene::lights.directional_lights[i].flags & mesh_view_types::DIRECTIONAL_LIGHT_FLAGS_SHADOWS_ENABLED_BIT) != 0u {
            visibility = shadows::fetch_directional_shadow(i, p, n, z, pixel.xy);
        }
        result.glint += lighting::directional_light(i, &light, false) * visibility;
        if i == 0u { result.sun_visibility = visibility * result.cloud; }
    }
    return result;
}
"#;
