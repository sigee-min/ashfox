//! Pure physical evaluators for the portable Color Script contract.
//!
//! Strictly acyclic: depends only on `super` wire types and `crate` numeric checks.

use super::{
    ArtDirectionMaterialSpec, ArtDirectionMoisture, ArtDirectionSurfaceSample,
    ArtDirectionSurfaceState,
};
use crate::{LookError, check_range};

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
