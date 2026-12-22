//! Fail-closed semantic validation for [`ArtDirectionContract`].
//!
//! Strictly acyclic: depends on `super` wire types, `super::evaluation::linear_luminance`,
//! and shared `crate` numeric checks.

use super::evaluation::linear_luminance;
use super::{
    ART_DIRECTION_CLEAR_AIR_MIN_M, ART_DIRECTION_SCHEMA_VERSION, ArtDirectionAtmosphere,
    ArtDirectionBand, ArtDirectionBandId, ArtDirectionContact, ArtDirectionContract,
    ArtDirectionMaterialSpec, ArtDirectionMediaKind, ArtDirectionMipSemantics,
    ArtDirectionMoisture, ArtDirectionStageSpec, ArtDirectionSurfaceState,
};
use crate::{LookError, LookStage, check_finite, check_range, check_vec3_nonneg};
use std::collections::{BTreeMap, HashSet};

const EXPECTED_PRIMARIES: &str = "rec709_linear_rgb";
const EXPECTED_TRANSFER: &str = "iec_61966_2_1_srgb_once";
const EXPECTED_LUMA_WEIGHTS: [f64; 3] = [0.2126, 0.7152, 0.0722];
const EXPECTED_AREA_MASKS: (f64, f64, f64, u32) = (0.7, 0.2, 0.1, 10);
const EXPECTED_PRECEDENCE: [&str; 4] = [
    "manifest.artDirection",
    "material.authoredOpticalOverrides",
    "artDirection.materialClass",
    "artDirection.palette",
];
const EXPECTED_COMBINATION_ORDER: [&str; 7] = [
    "dry_base_material",
    "shelter_attenuated_moisture",
    "contact_visibility",
    "direct_and_sky_lighting",
    "atmosphere_extinction_inscatter",
    "emission_linear_hdr",
    "exposure_ev100",
];
const EXPECTED_BAND_ORDER: [ArtDirectionBandId; 4] = [
    ArtDirectionBandId::Roofs,
    ArtDirectionBandId::Terrain,
    ArtDirectionBandId::Roads,
    ArtDirectionBandId::Walls,
];
const EXPECTED_UNITS: [(&str, &str); 25] = [
    ("alpha", "coverage_0_1"),
    ("angleDeg", "degrees"),
    ("areaRatio", "fraction_0_1"),
    ("clearAirM", "metres"),
    ("coat", "clearcoat_0_1"),
    ("contactVisibility", "fraction_0_1"),
    ("distanceM", "metres"),
    ("emission", "cd_per_m2"),
    ("exposureEv100", "ev100"),
    ("extinctionPerM", "per_metre"),
    ("heightM", "metres"),
    ("ior", "refractive_index"),
    ("luminance", "relative_linear_luminance_0_1"),
    ("metallic", "metallic_0_1"),
    ("moisture", "fraction_0_1"),
    ("phaseG", "hg_asymmetry_unitless"),
    ("radiance", "linear_rec709_radiance"),
    ("rangeM", "metres"),
    ("rgb", "linear_rec709_0_1"),
    ("roughness", "perceptual_roughness_0_1"),
    ("scatterAlbedo", "fraction_0_1"),
    ("shelter", "fraction_0_1"),
    ("sunLux", "lux"),
    ("tolerance", "relative_fraction_0_1"),
    ("transmission", "transmission_0_1"),
];
const EXPECTED_MATERIALS: [(&str, Option<ArtDirectionBandId>); 20] = {
    use ArtDirectionBandId::{Roads, Roofs, Terrain, Walls};
    [
        ("roof_slate", Some(Roofs)),
        ("roof_terracotta", Some(Roofs)),
        ("roof_thatch", Some(Roofs)),
        ("terrain_meadow", Some(Terrain)),
        ("terrain_soil", Some(Terrain)),
        ("terrain_rock", Some(Terrain)),
        ("foliage_canopy", Some(Terrain)),
        ("wood_bark", Some(Terrain)),
        ("road_cobble", Some(Roads)),
        ("road_dirt", Some(Roads)),
        ("road_asphalt", Some(Roads)),
        ("wall_stone", Some(Walls)),
        ("wall_plaster", Some(Walls)),
        ("wall_brick", Some(Walls)),
        ("wall_timber", Some(Walls)),
        ("metal_iron", None),
        ("glass_clear", None),
        ("water_surface", None),
        ("wet_stone", None),
        ("terrain_snow", Some(Terrain)),
    ]
};

const NONMETAL_ALBEDO_MIN: f64 = 0.04;
const NONMETAL_ALBEDO_MAX: f64 = 0.65;
const DRY_ROUGHNESS_MIN: f64 = 0.78;
const DRY_ROUGHNESS_MAX: f64 = 0.95;
const DRY_COAT_MAX: f64 = 0.0;
const WET_ROUGHNESS_MIN: f64 = 0.04;
const METAL_ROUGHNESS_MIN: f64 = 0.04;
const GLASS_ROUGHNESS_MAX: f64 = 0.25;
const WATER_ROUGHNESS_MAX: f64 = 0.3;
const PHASE_G_ABS_MAX: f64 = 0.99;
const LUM_TOL_MIN: f64 = 0.08;
const LUM_TOL_MAX: f64 = 0.12;
const EXPOSURE_EV100_MIN: f64 = -8.0;
const EXPOSURE_EV100_MAX: f64 = 18.0;
const RATIO_EPS: f64 = 1e-6;

fn invalid(field: &'static str, expected: &'static str) -> LookError {
    LookError::InvalidType { field, expected }
}

fn check_vec3_range(v: [f64; 3], min: f64, max: f64, field: &'static str) -> Result<(), LookError> {
    v.into_iter()
        .try_for_each(|c| check_range(c, min, max, field))
}

fn check_exact_strings(
    got: &[String],
    expected: &[&str],
    field: &'static str,
) -> Result<(), LookError> {
    if got.len() == expected.len() && got.iter().zip(expected).all(|(a, b)| a == b) {
        Ok(())
    } else {
        Err(invalid(field, "the canonical ordered string list"))
    }
}

fn check_spectral_ratio(
    vec: [f64; 3],
    source: Option<[f64; 3]>,
    field: &'static str,
) -> Result<(), LookError> {
    check_vec3_range(vec, 0.0, 1.0, field)?;
    let max_c = vec[0].max(vec[1]).max(vec[2]);
    let Some(src) = source else {
        return if max_c == 0.0 || (max_c - 1.0).abs() <= RATIO_EPS {
            Ok(())
        } else {
            Err(invalid(field, "[0, 0, 0] or max-channel normalized to 1"))
        };
    };
    let src_max = src[0].max(src[1]).max(src[2]);
    if src_max == 0.0 {
        return if max_c == 0.0 {
            Ok(())
        } else {
            Err(invalid(field, "[0, 0, 0] when skyIrradiance is zero"))
        };
    }
    if (0..3).all(|i| (vec[i] - src[i] / src_max).abs() <= RATIO_EPS) {
        Ok(())
    } else {
        Err(invalid(field, "normalized skyIrradiance ratio"))
    }
}

fn check_optics(mat: &ArtDirectionMaterialSpec) -> Result<(), LookError> {
    match mat.surface_state {
        ArtDirectionSurfaceState::Glass | ArtDirectionSurfaceState::Water => {
            check_vec3_range(mat.albedo_linear, 0.0, 1.0, "palette.albedoLinear")?;
            let max_r = if mat.surface_state == ArtDirectionSurfaceState::Glass {
                GLASS_ROUGHNESS_MAX
            } else {
                WATER_ROUGHNESS_MAX
            };
            check_range(mat.roughness, 0.0, max_r, "palette.roughness")?;
            if mat.transmission <= 0.0 {
                return Err(invalid("palette.transmission", "> 0 for glass/water"));
            }
        }
        _ if mat.metallic == 0.0 => {
            check_vec3_range(
                mat.albedo_linear,
                NONMETAL_ALBEDO_MIN,
                NONMETAL_ALBEDO_MAX,
                "palette.albedoLinear",
            )?;
            let min_r = if mat.surface_state == ArtDirectionSurfaceState::Dry {
                DRY_ROUGHNESS_MIN
            } else {
                WET_ROUGHNESS_MIN
            };
            check_range(mat.roughness, min_r, DRY_ROUGHNESS_MAX, "palette.roughness")?;
            if mat.surface_state == ArtDirectionSurfaceState::Dry && mat.coat > DRY_COAT_MAX {
                return Err(invalid("palette.coat", "0 on dry nonmetal"));
            }
        }
        _ => {
            check_vec3_range(
                mat.albedo_linear,
                NONMETAL_ALBEDO_MIN,
                1.0,
                "palette.albedoLinear",
            )?;
            check_range(mat.roughness, METAL_ROUGHNESS_MIN, 1.0, "palette.roughness")?;
            if mat.metallic < 1.0 {
                let diffuse = mat.albedo_linear.map(|c| c * (1.0 - mat.metallic));
                check_vec3_range(
                    diffuse,
                    0.0,
                    NONMETAL_ALBEDO_MAX,
                    "palette.dielectricDiffuse",
                )?;
                if mat.surface_state == ArtDirectionSurfaceState::Dry && mat.coat > DRY_COAT_MAX {
                    return Err(invalid("palette.coat", "0 on dry mixed metal"));
                }
            }
        }
    }
    Ok(())
}

/// Validates every invariant of a parsed [`ArtDirectionContract`].
pub fn validate_art_direction_contract(contract: &ArtDirectionContract) -> Result<(), LookError> {
    if contract.schema_version != ART_DIRECTION_SCHEMA_VERSION {
        return Err(invalid("artDirection.schemaVersion", "1"));
    }
    let cs = &contract.color_space;
    if cs.primaries != EXPECTED_PRIMARIES
        || cs.transfer != EXPECTED_TRANSFER
        || cs.luma_weights != EXPECTED_LUMA_WEIGHTS
    {
        return Err(invalid(
            "artDirection.colorSpace",
            "canonical Rec.709 colorSpace",
        ));
    }
    if contract.units.len() != EXPECTED_UNITS.len()
        || EXPECTED_UNITS
            .iter()
            .any(|(k, v)| contract.units.get(*k).map(String::as_str) != Some(*v))
    {
        return Err(invalid("artDirection.units", "exact canonical units table"));
    }
    check_exact_strings(
        &contract.precedence,
        &EXPECTED_PRECEDENCE,
        "artDirection.precedence",
    )?;
    check_exact_strings(
        &contract.combination_order,
        &EXPECTED_COMBINATION_ORDER,
        "artDirection.combinationOrder",
    )?;
    check_range(
        contract.luminance_tolerance,
        LUM_TOL_MIN,
        LUM_TOL_MAX,
        "artDirection.luminanceTolerance",
    )?;
    validate_bands(&contract.luminance_bands)?;
    let m = &contract.area_masks;
    if (m.primary, m.secondary, m.accent, m.tile_span) != EXPECTED_AREA_MASKS {
        return Err(invalid(
            "artDirection.areaMasks",
            "exact 0.7 / 0.2 / 0.1 / tileSpan 10",
        ));
    }
    validate_mip_semantics(&contract.mip_semantics)?;
    validate_palette(
        &contract.palette,
        &contract.luminance_bands,
        contract.luminance_tolerance,
    )?;
    validate_stages(&contract.stages)?;
    validate_atmosphere(&contract.atmosphere)?;
    validate_contact(&contract.contact)?;
    validate_moisture(&contract.moisture)?;
    Ok(())
}

fn validate_bands(bands: &BTreeMap<ArtDirectionBandId, ArtDirectionBand>) -> Result<(), LookError> {
    if bands.len() != EXPECTED_BAND_ORDER.len() {
        return Err(invalid(
            "artDirection.luminanceBands",
            "all 4 ordered bands",
        ));
    }
    let mut prev_max = f64::NEG_INFINITY;
    for id in EXPECTED_BAND_ORDER {
        let Some(b) = bands.get(&id) else {
            return Err(invalid("artDirection.luminanceBands", "missing band"));
        };
        check_range(b.min, 0.0, 1.0, "luminanceBands.min")?;
        check_range(b.max, 0.0, 1.0, "luminanceBands.max")?;
        if b.max <= b.min || b.min < prev_max {
            return Err(invalid(
                "artDirection.luminanceBands",
                "strictly ordered non-overlapping",
            ));
        }
        prev_max = b.max;
    }
    Ok(())
}

fn validate_mip_semantics(mip: &ArtDirectionMipSemantics) -> Result<(), LookError> {
    let ok = mip.base_color == "linear_box_decode_once"
        && mip.normal == "unit_vector_renormalize_toksvig"
        && mip.roughness == "toksvig_variance_convolved_perceptual"
        && mip.metallic == "linear_box"
        && mip.emissive == "linear_hdr_box"
        && mip.alpha == "coverage_preserving_mips"
        && mip.max_level_rule == "floor_log2_max_dim"
        && mip.requires_complete_chain;
    if ok {
        Ok(())
    } else {
        Err(invalid(
            "artDirection.mipSemantics",
            "canonical mip semantics",
        ))
    }
}

fn validate_palette(
    palette: &[ArtDirectionMaterialSpec],
    bands: &BTreeMap<ArtDirectionBandId, ArtDirectionBand>,
    tol: f64,
) -> Result<(), LookError> {
    if palette.len() != EXPECTED_MATERIALS.len() {
        return Err(invalid(
            "artDirection.palette",
            "20 canonical material entries",
        ));
    }
    let mut seen = HashSet::new();
    for (idx, mat) in palette.iter().enumerate() {
        let Some(&(_, expected_band)) = EXPECTED_MATERIALS.iter().find(|(id, _)| *id == mat.id)
        else {
            return Err(invalid("palette.id", "canonical material id"));
        };
        if mat.index as usize != idx || !seen.insert(mat.id.as_str()) {
            return Err(invalid("palette.index", "unique sequential index"));
        }
        if mat.band != expected_band {
            return Err(invalid("palette.band", "canonical band for material id"));
        }
        check_range(mat.metallic, 0.0, 1.0, "palette.metallic")?;
        check_range(mat.coat, 0.0, 1.0, "palette.coat")?;
        check_range(mat.alpha, 0.0, 1.0, "palette.alpha")?;
        check_range(mat.ior, 1.0, 4.0, "palette.ior")?;
        check_range(mat.transmission, 0.0, 1.0, "palette.transmission")?;
        check_vec3_nonneg(mat.emission_linear, "palette.emissionLinear")?;
        check_optics(mat)?;
        if let Some(band_id) = mat.band {
            let b = &bands[&band_id];
            let y = linear_luminance(mat.albedo_linear, EXPECTED_LUMA_WEIGHTS)?;
            if y < b.min * (1.0 - tol) || y > b.max * (1.0 + tol) {
                return Err(LookError::OutOfRange {
                    field: "palette.albedoLuminance",
                    value: y,
                    min: b.min * (1.0 - tol),
                    max: b.max * (1.0 + tol),
                });
            }
        }
    }
    Ok(())
}

fn validate_stages(stages: &BTreeMap<LookStage, ArtDirectionStageSpec>) -> Result<(), LookError> {
    if stages.len() != 4 {
        return Err(invalid("artDirection.stages", "all 4 diurnal stages"));
    }
    for stage in [
        LookStage::Dawn,
        LookStage::Noon,
        LookStage::GoldenHour,
        LookStage::Night,
    ] {
        let Some(s) = stages.get(&stage) else {
            return Err(invalid("artDirection.stages", "missing stage"));
        };
        check_vec3_nonneg(s.sky_zenith_radiance, "stages.skyZenithRadiance")?;
        check_vec3_nonneg(s.sky_horizon_radiance, "stages.skyHorizonRadiance")?;
        check_vec3_nonneg(s.sky_irradiance, "stages.skyIrradiance")?;
        check_vec3_nonneg(s.ground_irradiance, "stages.groundIrradiance")?;
        check_spectral_ratio(s.direct_spectral_ratio, None, "stages.directSpectralRatio")?;
        check_spectral_ratio(
            s.sky_spectral_ratio,
            Some(s.sky_irradiance),
            "stages.skySpectralRatio",
        )?;
        check_range(
            s.exposure_ev100,
            EXPOSURE_EV100_MIN,
            EXPOSURE_EV100_MAX,
            "stages.exposureEv100",
        )?;
        check_range(s.sun_lux, 0.0, f64::MAX, "stages.sunLux")?;
        check_range(s.sun_elevation_deg, -90.0, 90.0, "stages.sunElevationDeg")?;
        check_range(s.sun_azimuth_deg, 0.0, 360.0, "stages.sunAzimuthDeg")?;
    }
    Ok(())
}

fn validate_atmosphere(atmo: &ArtDirectionAtmosphere) -> Result<(), LookError> {
    check_range(
        atmo.clear_air_m,
        ART_DIRECTION_CLEAR_AIR_MIN_M,
        f64::MAX,
        "atmosphere.clearAirM",
    )?;
    if atmo.media_kind == ArtDirectionMediaKind::Clear {
        return if atmo.layers.is_empty() {
            Ok(())
        } else {
            Err(invalid(
                "atmosphere.layers",
                "empty when mediaKind is clear",
            ))
        };
    }
    if atmo.layers.is_empty() {
        return Err(invalid(
            "atmosphere.layers",
            "non-empty when mediaKind is authored",
        ));
    }
    let mut prev_top = 0.0;
    for (i, l) in atmo.layers.iter().enumerate() {
        if l.id.is_empty() {
            return Err(invalid("atmosphere.layers.id", "non-empty string"));
        }
        check_range(
            l.base_height_m,
            0.0,
            f64::MAX,
            "atmosphere.layers.baseHeightM",
        )?;
        check_finite(l.top_height_m, "atmosphere.layers.topHeightM")?;
        if l.top_height_m <= l.base_height_m {
            return Err(invalid("atmosphere.layers.topHeightM", "> baseHeightM"));
        }
        if i > 0 && l.base_height_m > prev_top {
            return Err(invalid("atmosphere.layers.baseHeightM", "no vertical gap"));
        }
        check_finite(l.range_m, "atmosphere.layers.rangeM")?;
        if l.range_m <= 0.0 {
            return Err(invalid("atmosphere.layers.rangeM", "> 0"));
        }
        check_range(
            l.extinction_per_m,
            0.0,
            f64::MAX,
            "atmosphere.layers.extinctionPerM",
        )?;
        check_range(
            l.scatter_albedo,
            0.0,
            1.0,
            "atmosphere.layers.scatterAlbedo",
        )?;
        check_range(
            l.phase_g,
            -PHASE_G_ABS_MAX,
            PHASE_G_ABS_MAX,
            "atmosphere.layers.phaseG",
        )?;
        prev_top = prev_top.max(l.top_height_m);
    }
    Ok(())
}

fn validate_contact(c: &ArtDirectionContact) -> Result<(), LookError> {
    check_range(c.min_visibility, 0.0, 1.0, "contact.minVisibility")?;
    check_finite(c.max_distance_m, "contact.maxDistanceM")?;
    check_finite(c.min_scale_m, "contact.minScaleM")?;
    check_finite(c.reference_scale_m, "contact.referenceScaleM")?;
    if c.max_distance_m <= 0.0 || c.min_scale_m <= 0.0 || c.reference_scale_m <= c.min_scale_m {
        return Err(invalid(
            "artDirection.contact",
            "maxDistanceM > 0 and referenceScaleM > minScaleM > 0",
        ));
    }
    Ok(())
}

fn validate_moisture(m: &ArtDirectionMoisture) -> Result<(), LookError> {
    check_range(m.albedo_darkening, 0.0, 1.0, "moisture.albedoDarkening")?;
    check_range(m.roughness_drop, 0.0, 1.0, "moisture.roughnessDrop")?;
    check_range(
        m.wet_roughness_floor,
        0.0,
        1.0,
        "moisture.wetRoughnessFloor",
    )?;
    check_range(m.wet_coat_max, 0.0, 1.0, "moisture.wetCoatMax")?;
    check_range(m.shelter_dry_cutoff, 0.0, 1.0, "moisture.shelterDryCutoff")?;
    if m.shelter_dry_cutoff >= 1.0 {
        return Err(invalid("moisture.shelterDryCutoff", "< 1"));
    }
    Ok(())
}
