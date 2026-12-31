//! Canonical physical material response and Bevy 0.20.1 `StandardMaterial` binding.
//!
//! Consumes the exact portable [`ArtDirectionContract`] material palette, moisture,
//! and contact parameters with zero parallel material table or copied shader stack.
//!
//! ## Physical Equations (shared with Three.js)
//! - Dielectric normal-incidence reflectance: `F0 = ((ior - 1) / (ior + 1))^2`.
//! - Bevy `StandardMaterial::reflectance` inverse of `0.16 * r^2 = F0`:
//!   `r = 2.5 * |ior - 1| / (ior + 1)`.
//! - Conductor tint: `F0_rgb = lerp(vec3(F0_dielectric), albedo_linear, metallic)`.
//! - Energy-conserving specular/diffuse with grazing `F90 = 1.0`:
//!   `F = F0 + (1 - F0) * (1 - cos_theta)^5`,
//!   `diffuse = (1 - F) * (1 - metallic) * albedo_linear / PI`.
//! - GGX/Trowbridge-Reitz NDF (`alpha = r^2`, `alpha^2 = r^4`) + height-correlated Smith visibility.
//! - Wetness uses [`evaluate_surface_response`] once (shelter-attenuated albedo and roughness).
//! - Contact visibility applies strictly to indirect/ambient illumination via Bevy's native
//!   `StandardMaterial::occlusion_texture` — never to direct lighting or emission.

use crate::art_direction::{
    ArtDirectionMaterialSpec, ArtDirectionMoisture, ArtDirectionSurfaceState,
    evaluate_surface_response,
};
use crate::{LookError, check_range};
use std::f64::consts::PI;

#[cfg(feature = "render")]
use bevy::color::{Color, LinearRgba};
#[cfg(feature = "render")]
use bevy::material::AlphaMode;
#[cfg(feature = "render")]
use bevy::pbr::StandardMaterial;

/// Canonical water WGSL kernels mirrored from `waterOptics.core.glsl` and `worldWater.frag.glsl`.
pub const WATER_SHADER_WGSL: &str = include_str!("water.wgsl");
/// Canonical dielectric glass WGSL kernels mirrored from `glass_clear` and `worldWindowLod.ts`.
pub const GLASS_SHADER_WGSL: &str = include_str!("glass.wgsl");
/// Canonical wet-film, Lekner-Dorf darkening, and macro puddle WGSL kernels.
pub const WET_SHADER_WGSL: &str = include_str!("wet.wgsl");
/// Air/water index of refraction shared with Three.js (`WORLD_WATER_TUNING.ior`).
pub const WATER_IOR: f64 = 1.333;
/// Lekner & Dorf (1988) hemispherical air->water reflectance (`n = 1.333`).
const WATER_EXT_REFLECTANCE: f64 = 0.066;
/// Lekner & Dorf (1988) hemispherical water->air total-internal reflectance (`n = 1.333`).
const WATER_INT_REFLECTANCE: f64 = 0.474;
/// Thin rain-film roughness matching `surfaceFilm.glsl` / `worldAerial.glsl` / `post.glsl`.
pub const WET_FILM_ROUGHNESS: f64 = 0.16;
/// Standing puddle roughness matching `WETNESS_TUNING.wetRoughnessFloor`.
pub const WET_POOL_ROUGHNESS: f64 = 0.04;
/// Architectural pane dielectric index of refraction shared with `glass_clear`.
pub const GLASS_IOR: f64 = 1.5;
/// Clear dielectric glass roughness shared with `glass_clear`.
pub const GLASS_ROUGHNESS: f64 = 0.06;
/// Two air-glass Fresnel interfaces at normal incidence (`1 - (1 - F0)^2` at IOR 1.5).
pub const GLASS_PANE_ALPHA: f64 = 0.0784;

#[cfg(feature = "render")]
const DEFAULT_DIELECTRIC_IOR: f64 = GLASS_IOR;
const CLEARCOAT_DIELECTRIC_F0: f64 = 0.04;
const CLEARCOAT_GLOSS_ROUGHNESS: f64 = 0.04;
const MIN_ALPHA_SQ: f64 = 1e-6;
const MIN_NDOT: f64 = 1e-6;
#[cfg(feature = "render")]
const IOR_EPS: f32 = 1e-4;
#[cfg(feature = "render")]
const BEVY_DEFAULT_REFLECTANCE: f32 = 0.5;

/// Validated physical material state derived once from [`ArtDirectionMaterialSpec`] and moisture.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ResolvedPhysicalMaterial {
    /// Effective shelter-attenuated wetness in `[0, 1]`.
    pub effective_wetness: f64,
    /// Resulting linear Rec.709 base albedo.
    pub albedo_linear: [f64; 3],
    /// Resulting perceptual roughness in `[0, 1]`.
    pub roughness: f64,
    /// Metallic fraction in `[0, 1]`.
    pub metallic: f64,
    /// Dielectric clearcoat weight in `[0, 1]`.
    pub coat: f64,
    /// Perceptual roughness of the dielectric clearcoat film in `[0, 1]`.
    pub coat_roughness: f64,
    /// Index of refraction (`>= 1.0`).
    pub ior: f64,
    /// Scalar dielectric normal-incidence reflectance derived from `ior`.
    pub dielectric_f0: f64,
    /// Metallic-blended normal-incidence reflectance (`lerp(dielectric_f0, albedo, metallic)`).
    pub f0_rgb: [f64; 3],
    /// Specular transmission fraction in `[0, 1]`.
    pub transmission: f64,
    /// Coverage alpha in `[0, 1]`.
    pub alpha: f64,
    /// Linear HDR emission in `cd/m²` (never attenuated by contact visibility).
    pub emission_linear: [f64; 3],
    /// Ambient-only contact visibility multiplier in `[0, 1]`.
    pub contact_visibility: f64,
}

/// Result of evaluating the canonical energy-conserving GGX + Schlick BRDF at one angle tuple.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BrdfSample {
    /// Fresnel reflectance at `v_dot_h` with `F90 = 1.0`.
    pub fresnel_rgb: [f64; 3],
    /// Clearcoat dielectric Fresnel reflectance at `v_dot_h` (`F0 = 0.04`, `F90 = 1.0`).
    pub coat_fresnel: f64,
    /// Energy-conserving Lambertian diffuse contribution (`f_d * n_dot_l`).
    pub diffuse_rgb: [f64; 3],
    /// GGX specular contribution including base and clearcoat lobes (`f_s * n_dot_l`).
    pub specular_rgb: [f64; 3],
    /// Total reflected radiance ratio (`diffuse_rgb + specular_rgb`).
    pub total_rgb: [f64; 3],
}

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

fn ggx_ndf(n_dot_h: f64, alpha2: f64) -> f64 {
    let denom = n_dot_h * n_dot_h * (alpha2 - 1.0) + 1.0;
    alpha2 / (PI * denom * denom)
}

fn smith_ggx_correlated_v(n_dot_v: f64, n_dot_l: f64, alpha2: f64) -> f64 {
    let g_v = n_dot_l * (n_dot_v * n_dot_v * (1.0 - alpha2) + alpha2).sqrt();
    let g_l = n_dot_v * (n_dot_l * n_dot_l * (1.0 - alpha2) + alpha2).sqrt();
    0.5 / (g_v + g_l).max(MIN_NDOT)
}

/// Exact Lekner & Dorf (1988) diffuse reflectance under a thin water film (`n = 1.333`),
/// matching `ashfoxLeknerDorfWetAlbedo` in `surfaceFilm.glsl`.
pub fn lekner_dorf_wet_albedo(albedo_linear: [f64; 3], wet_amt: f64, porosity: f64) -> [f64; 3] {
    let por = porosity.clamp(0.0, 1.0);
    let w = (wet_amt * (1.0 - (1.0 - por).powi(3))).clamp(0.0, 1.0);
    if w <= 0.001 {
        return albedo_linear;
    }
    let scale = (1.0 - WATER_EXT_REFLECTANCE) * (1.0 - WATER_INT_REFLECTANCE);
    albedo_linear.map(|c| {
        let safe = c.clamp(0.0, 1.0);
        let ld = safe * scale / (1.0 - WATER_INT_REFLECTANCE * safe);
        (safe + (ld.min(safe) - safe) * w).clamp(0.0, 1.0)
    })
}

/// Resolves wet-film roughness matching `worldAerial.glsl` and `post.glsl`.
pub fn wet_film_roughness(dry_rough: f64, film_cov: f64, pool_mask: f64) -> f64 {
    let film_r =
        WET_FILM_ROUGHNESS + (WET_POOL_ROUGHNESS - WET_FILM_ROUGHNESS) * pool_mask.clamp(0.0, 1.0);
    let mixed = dry_rough + (film_r - dry_rough) * film_cov.clamp(0.0, 1.0);
    dry_rough.min(mixed).clamp(0.0, 1.0)
}

/// Resolves one canonical physical material state using [`evaluate_surface_response`] once.
pub fn resolve_physical_material(
    moisture: &ArtDirectionMoisture,
    spec: &ArtDirectionMaterialSpec,
    local_moisture: f64,
    sky_exposure: f64,
    contact_visibility: f64,
) -> Result<ResolvedPhysicalMaterial, LookError> {
    check_range(contact_visibility, 0.0, 1.0, "contactVisibility")?;
    let wet = evaluate_surface_response(moisture, spec, local_moisture, sky_exposure)?;
    let dielectric_f0 = dielectric_f0_from_ior(spec.ior)?;
    let m = spec.metallic;
    let f0_rgb = wet
        .albedo_linear
        .map(|a| dielectric_f0 + (a - dielectric_f0) * m);
    let coat_roughness = if matches!(
        spec.surface_state,
        ArtDirectionSurfaceState::Glass | ArtDirectionSurfaceState::Water
    ) {
        CLEARCOAT_GLOSS_ROUGHNESS
    } else {
        moisture.wet_roughness_floor
    };
    Ok(ResolvedPhysicalMaterial {
        effective_wetness: wet.effective_wetness,
        albedo_linear: wet.albedo_linear,
        roughness: wet.roughness,
        metallic: m,
        coat: wet.coat,
        coat_roughness,
        ior: spec.ior,
        dielectric_f0,
        f0_rgb,
        transmission: spec.transmission,
        alpha: spec.alpha,
        emission_linear: spec.emission_linear,
        contact_visibility,
    })
}

/// Evaluates the shared GGX + Schlick (`F90 = 1.0`) BRDF for direct light angle comparisons.
///
/// Contact visibility is intentionally absent: contact darkening applies strictly to ambient light.
pub fn evaluate_brdf_angles(
    mat: &ResolvedPhysicalMaterial,
    n_dot_v: f64,
    n_dot_l: f64,
    n_dot_h: f64,
    v_dot_h: f64,
) -> BrdfSample {
    let nv = n_dot_v.clamp(0.0, 1.0);
    let nl = n_dot_l.clamp(0.0, 1.0);
    let nh = n_dot_h.clamp(0.0, 1.0);
    let vh = v_dot_h.clamp(0.0, 1.0);
    let fresnel_rgb = mat.f0_rgb.map(|f0| schlick_fresnel(vh, f0, 1.0));
    let coat_fresnel = schlick_fresnel(vh, CLEARCOAT_DIELECTRIC_F0, 1.0) * mat.coat;
    if nl <= 0.0 || nv <= 0.0 {
        return BrdfSample {
            fresnel_rgb,
            coat_fresnel,
            diffuse_rgb: [0.0; 3],
            specular_rgb: [0.0; 3],
            total_rgb: [0.0; 3],
        };
    }
    let a = mat.roughness * mat.roughness;
    let a2 = (a * a).max(MIN_ALPHA_SQ);
    let dv = ggx_ndf(nh, a2) * smith_ggx_correlated_v(nv, nl, a2);
    let base_coat_atten = 1.0 - coat_fresnel;
    let coat_spec = if mat.coat > 0.0 {
        let ca = mat.coat_roughness * mat.coat_roughness;
        let ca2 = (ca * ca).max(MIN_ALPHA_SQ);
        coat_fresnel * ggx_ndf(nh, ca2) * smith_ggx_correlated_v(nv, nl, ca2)
    } else {
        0.0
    };
    let mut diffuse_rgb = [0.0; 3];
    let mut specular_rgb = [0.0; 3];
    let mut total_rgb = [0.0; 3];
    for i in 0..3 {
        let f = fresnel_rgb[i];
        let diff = base_coat_atten * (1.0 - f) * (1.0 - mat.metallic) * mat.albedo_linear[i] / PI;
        let spec = base_coat_atten * f * dv + coat_spec;
        diffuse_rgb[i] = diff * nl;
        specular_rgb[i] = spec * nl;
        total_rgb[i] = (diff + spec) * nl;
    }
    BrdfSample {
        fresnel_rgb,
        coat_fresnel,
        diffuse_rgb,
        specular_rgb,
        total_rgb,
    }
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

/// Writes one [`ResolvedPhysicalMaterial`] directly onto a native Bevy [`StandardMaterial`].
///
/// Bind blended results as [`crate::post::AshfoxAirMaterial`] to evaluate height fog before blending.
/// Contact visibility is not multiplied into `base_color` or `emissive`; bind baked contact AO
/// through `StandardMaterial::occlusion_texture` so Bevy applies it strictly to indirect light.
#[cfg(feature = "render")]
pub fn apply_physical_material_to_standard(
    mat: &mut StandardMaterial,
    resolved: &ResolvedPhysicalMaterial,
) {
    let [r, g, b] = resolved.albedo_linear;
    let [er, eg, eb] = resolved.emission_linear;
    mat.base_color = Color::LinearRgba(LinearRgba::new(
        r as f32,
        g as f32,
        b as f32,
        resolved.alpha as f32,
    ));
    mat.perceptual_roughness = if mat.metallic_roughness_texture.is_some() {
        1.0
    } else {
        resolved.roughness as f32
    };
    mat.metallic = if mat.metallic_roughness_texture.is_some() {
        1.0
    } else {
        resolved.metallic as f32
    };
    mat.ior = resolved.ior as f32;
    mat.reflectance = bevy_reflectance_from_ior(resolved.ior).unwrap_or(BEVY_DEFAULT_REFLECTANCE);
    mat.clearcoat = resolved.coat as f32;
    mat.clearcoat_perceptual_roughness = resolved.coat_roughness as f32;
    mat.specular_transmission = resolved.transmission as f32;
    mat.emissive = LinearRgba::rgb(er as f32, eg as f32, eb as f32);
    if resolved.alpha < 1.0 && resolved.transmission == 0.0 {
        mat.alpha_mode = AlphaMode::Blend;
    }
}

/// Applies the canonical Lekner-Dorf wet darkening, smooth water-film roughness, and water `F0`
/// onto a native Bevy [`StandardMaterial`] matching `worldAerial.glsl` and `post.glsl`.
#[cfg(feature = "render")]
pub fn apply_wet_film_to_standard(
    mat: &mut StandardMaterial,
    absorb_wet: f64,
    pool_mask: f64,
    porosity: f64,
) {
    let wet_amt = absorb_wet.max(pool_mask).clamp(0.0, 1.0);
    if wet_amt <= 0.001 || mat.metallic >= 0.5 {
        return;
    }
    let lin = mat.base_color.to_linear();
    let [r, g, b] = lekner_dorf_wet_albedo(
        [
            f64::from(lin.red),
            f64::from(lin.green),
            f64::from(lin.blue),
        ],
        wet_amt,
        porosity.max(pool_mask),
    );
    mat.base_color = Color::LinearRgba(LinearRgba::new(r as f32, g as f32, b as f32, lin.alpha));
    let film_cov = wet_amt;
    let pool = pool_mask.clamp(0.0, 1.0);
    mat.perceptual_roughness =
        wet_film_roughness(f64::from(mat.perceptual_roughness), film_cov, pool) as f32;
    let f0 = 0.04 + (0.020_373_2 - 0.04) * film_cov;
    let blend = if pool > 0.001 { pool } else { film_cov * 0.5 };
    let target_r = (f0 / 0.16).sqrt() as f32;
    mat.reflectance += (target_r - mat.reflectance) * blend as f32;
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
