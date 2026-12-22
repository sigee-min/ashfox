//! Pure physical evaluators for the portable Color Script contract.
//!
//! Strictly acyclic: depends only on `super` wire types and `crate` numeric checks.

use super::{
    ArtDirectionAreaClass, ArtDirectionAreaMasks, ArtDirectionAtmosphere,
    ArtDirectionAtmosphereLayer, ArtDirectionAtmosphereSample, ArtDirectionContact,
    ArtDirectionMaterialSpec, ArtDirectionMediaKind, ArtDirectionMoisture,
    ArtDirectionSurfaceSample, ArtDirectionSurfaceState,
};
use crate::{LookError, check_finite, check_range, check_vec3_nonneg};
use std::f64::consts::PI;

/// Decodes one IEC 61966-2-1 sRGB channel in `[0, 1]` to linear light.
pub fn srgb_to_linear(value: f64) -> Result<f64, LookError> {
    check_range(value, 0.0, 1.0, "srgb")?;
    Ok(if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    })
}

/// Computes Rec.709 relative linear luminance using contract weights.
pub fn linear_luminance(rgb: [f64; 3], weights: [f64; 3]) -> Result<f64, LookError> {
    check_vec3_nonneg(rgb, "rgb")?;
    Ok(weights[0] * rgb[0] + weights[1] * rgb[1] + weights[2] * rgb[2])
}

/// Evaluates the deterministic area class derived directly from `masks` (zero hardcoded cutoffs).
pub fn area_mask_at(masks: &ArtDirectionAreaMasks, x: i32, y: i32) -> ArtDirectionAreaClass {
    let span = i64::from(masks.tile_span);
    let slots = span * span;
    let primary_end = (masks.primary * slots as f64).round() as i64;
    let secondary_end = primary_end + (masks.secondary * slots as f64).round() as i64;
    let slot = (i64::from(y) * span + i64::from(x)).rem_euclid(slots);
    if slot < primary_end {
        ArtDirectionAreaClass::Primary
    } else if slot < secondary_end {
        ArtDirectionAreaClass::Secondary
    } else {
        ArtDirectionAreaClass::Accent
    }
}

fn layer_path_length_m(
    layer: &ArtDirectionAtmosphereLayer,
    clear_air_m: f64,
    distance_m: f64,
    start_height_m: f64,
    end_height_m: f64,
) -> f64 {
    let dh = end_height_m - start_height_m;
    if dh == 0.0 {
        return if start_height_m >= layer.base_height_m && start_height_m <= layer.top_height_m {
            (distance_m - clear_air_m).min(layer.range_m)
        } else {
            0.0
        };
    }
    let t0 = (layer.base_height_m - start_height_m) / dh;
    let t1 = (layer.top_height_m - start_height_m) / dh;
    let lo = clear_air_m.max(t0.min(t1) * distance_m);
    let hi = distance_m.min(t0.max(t1) * distance_m);
    if hi > lo {
        (hi - lo).min(layer.range_m)
    } else {
        0.0
    }
}

fn hg_phase(cos_theta: f64, g: f64) -> f64 {
    let g2 = g * g;
    (1.0 - g2) / (4.0 * PI * (1.0 + g2 - 2.0 * g * cos_theta).powf(1.5))
}

/// Evaluates exact piecewise integrated extinction and Henyey-Greenstein directional in-scatter.
pub fn evaluate_atmosphere_segment(
    atmo: &ArtDirectionAtmosphere,
    distance_m: f64,
    start_height_m: f64,
    end_height_m: f64,
    cos_theta: f64,
) -> Result<ArtDirectionAtmosphereSample, LookError> {
    check_range(distance_m, 0.0, f64::MAX, "distanceM")?;
    check_finite(start_height_m, "startHeightM")?;
    check_finite(end_height_m, "endHeightM")?;
    check_range(cos_theta, -1.0, 1.0, "cosTheta")?;
    if atmo.media_kind == ArtDirectionMediaKind::Clear || distance_m <= atmo.clear_air_m {
        return Ok(ArtDirectionAtmosphereSample {
            optical_depth: 0.0,
            transmittance: 1.0,
            in_scatter_weight: 0.0,
        });
    }
    let (mut optical_depth, mut scatter_sum) = (0.0, 0.0);
    for layer in &atmo.layers {
        let seg_m = layer_path_length_m(
            layer,
            atmo.clear_air_m,
            distance_m,
            start_height_m,
            end_height_m,
        );
        let tau = seg_m * layer.extinction_per_m;
        if tau > 0.0 {
            optical_depth += tau;
            scatter_sum += tau * layer.scatter_albedo * hg_phase(cos_theta, layer.phase_g);
        }
    }
    if optical_depth == 0.0 {
        return Ok(ArtDirectionAtmosphereSample {
            optical_depth: 0.0,
            transmittance: 1.0,
            in_scatter_weight: 0.0,
        });
    }
    let transmittance = (-optical_depth).exp();
    Ok(ArtDirectionAtmosphereSample {
        optical_depth,
        transmittance,
        in_scatter_weight: (scatter_sum / optical_depth) * (1.0 - transmittance),
    })
}

fn smoothstep01(t: f64) -> f64 {
    let c = t.clamp(0.0, 1.0);
    c * c * (3.0 - 2.0 * c)
}

/// Evaluates smooth contact visibility attenuation vs distance and resolved feature scale.
pub fn evaluate_contact_visibility(
    contact: &ArtDirectionContact,
    distance_m: f64,
    scale_m: f64,
) -> Result<f64, LookError> {
    check_range(distance_m, 0.0, f64::MAX, "distanceM")?;
    check_finite(scale_m, "scaleM")?;
    if scale_m <= 0.0 {
        return Err(LookError::InvalidType {
            field: "scaleM",
            expected: "finite and > 0",
        });
    }
    let dist_fade = 1.0 - smoothstep01(distance_m / contact.max_distance_m);
    let scale_weight = smoothstep01(
        (scale_m - contact.min_scale_m) / (contact.reference_scale_m - contact.min_scale_m),
    );
    Ok(1.0 - (1.0 - contact.min_visibility) * dist_fade * scale_weight)
}

/// Applies shelter-attenuated moisture response on a material following `combinationOrder`.
pub fn evaluate_surface_response(
    moisture: &ArtDirectionMoisture,
    mat: &ArtDirectionMaterialSpec,
    local_moisture: f64,
    sky_exposure: f64,
) -> Result<ArtDirectionSurfaceSample, LookError> {
    check_range(local_moisture, 0.0, 1.0, "localMoisture")?;
    check_range(sky_exposure, 0.0, 1.0, "skyExposure")?;
    if sky_exposure <= moisture.shelter_dry_cutoff || local_moisture == 0.0 {
        return Ok(ArtDirectionSurfaceSample {
            effective_wetness: 0.0,
            albedo_linear: mat.albedo_linear,
            roughness: mat.roughness,
            coat: mat.coat,
        });
    }
    let shelter_factor =
        (sky_exposure - moisture.shelter_dry_cutoff) / (1.0 - moisture.shelter_dry_cutoff);
    let effective_wetness = local_moisture * shelter_factor;
    if matches!(
        mat.surface_state,
        ArtDirectionSurfaceState::Glass | ArtDirectionSurfaceState::Water
    ) {
        return Ok(ArtDirectionSurfaceSample {
            effective_wetness,
            albedo_linear: mat.albedo_linear,
            roughness: mat.roughness,
            coat: mat.coat,
        });
    }
    let darken = 1.0 - effective_wetness * moisture.albedo_darkening * (1.0 - mat.metallic);
    let wet_rough =
        (mat.roughness * (1.0 - moisture.roughness_drop)).max(moisture.wet_roughness_floor);
    let roughness = mat.roughness + (wet_rough - mat.roughness) * effective_wetness;
    let coat_target = mat.coat.max(moisture.wet_coat_max * (1.0 - mat.metallic));
    let coat = mat.coat + (coat_target - mat.coat) * effective_wetness;
    Ok(ArtDirectionSurfaceSample {
        effective_wetness,
        albedo_linear: mat.albedo_linear.map(|c| c * darken),
        roughness,
        coat,
    })
}
