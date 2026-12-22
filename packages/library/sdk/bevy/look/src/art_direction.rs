//! Portable linear Color Script reader and physical look evaluators (Rust SSOT consumer).
//!
//! Consumes the exact canonical JSON wire bytes produced by
//! `packages/library/sdk/spec/artDirection.ts` with zero native default palette,
//! stage, or atmosphere table.

use crate::{LookError, LookStage};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Number, Value};
use std::collections::{BTreeMap, HashSet};
use std::f64::consts::PI;

/// Canonical schema version for the portable Color Script wire contract.
pub const ART_DIRECTION_SCHEMA_VERSION: u64 = 1;
/// Minimum and canonical clear near-air distance in metres.
pub const ART_DIRECTION_CLEAR_AIR_MIN_M: f64 = 40.0;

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
const EXPECTED_MATERIALS: [(&str, Option<ArtDirectionBandId>); 19] = [
    ("roof_slate", Some(ArtDirectionBandId::Roofs)),
    ("roof_terracotta", Some(ArtDirectionBandId::Roofs)),
    ("roof_thatch", Some(ArtDirectionBandId::Roofs)),
    ("terrain_meadow", Some(ArtDirectionBandId::Terrain)),
    ("terrain_soil", Some(ArtDirectionBandId::Terrain)),
    ("terrain_rock", Some(ArtDirectionBandId::Terrain)),
    ("foliage_canopy", Some(ArtDirectionBandId::Terrain)),
    ("wood_bark", Some(ArtDirectionBandId::Terrain)),
    ("road_cobble", Some(ArtDirectionBandId::Roads)),
    ("road_dirt", Some(ArtDirectionBandId::Roads)),
    ("road_asphalt", Some(ArtDirectionBandId::Roads)),
    ("wall_stone", Some(ArtDirectionBandId::Walls)),
    ("wall_plaster", Some(ArtDirectionBandId::Walls)),
    ("wall_brick", Some(ArtDirectionBandId::Walls)),
    ("wall_timber", Some(ArtDirectionBandId::Walls)),
    ("metal_iron", None),
    ("glass_clear", None),
    ("water_surface", None),
    ("wet_stone", None),
];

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
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;

/// Ordered linear luminance band identifier.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtDirectionBandId {
    /// Roof surfaces (darkest band).
    Roofs,
    /// Terrain, foliage and bark surfaces.
    Terrain,
    /// Road and paving surfaces.
    Roads,
    /// Wall surfaces (brightest dielectric band).
    Walls,
}

/// Deterministic 70/20/10 area composition class.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtDirectionAreaClass {
    /// 70% primary mass.
    Primary,
    /// 20% secondary framing.
    Secondary,
    /// 10% accent detail.
    Accent,
}

/// Physical surface state controlling roughness, coat and moisture rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtDirectionSurfaceState {
    /// Matte dry surface with zero clearcoat on nonmetals.
    Dry,
    /// Wetted dielectric film.
    Wet,
    /// Open water surface.
    Water,
    /// Conductor surface.
    Metal,
    /// Transmissive dielectric glass.
    Glass,
}

/// Distinguishes authored participating media from explicitly clear air.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArtDirectionMediaKind {
    /// One or more explicit atmosphere layers (explicit zero extinction preserved).
    Authored,
    /// Explicitly empty participating medium (zero optical depth).
    Clear,
}

/// Color space declaration in the canonical wire contract.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionColorSpace {
    /// Primary gamut identifier.
    pub primaries: String,
    /// Transfer function identifier.
    pub transfer: String,
    /// Rec.709 relative luminance weights.
    pub luma_weights: [f64; 3],
}

/// Closed min/max linear luminance band.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionBand {
    /// Inclusive minimum linear luminance.
    pub min: f64,
    /// Inclusive maximum linear luminance.
    pub max: f64,
}

/// Fixed 70/20/10 repeating area mask specification.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionAreaMasks {
    /// Primary fraction (must equal `0.7`).
    pub primary: f64,
    /// Secondary fraction (must equal `0.2`).
    pub secondary: f64,
    /// Accent fraction (must equal `0.1`).
    pub accent: f64,
    /// Tile edge span (must equal `10`).
    pub tile_span: u32,
}

/// Mip filtering and completeness semantics shared by both SDKs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionMipSemantics {
    /// Base color mip rule.
    pub base_color: String,
    /// Normal map mip rule.
    pub normal: String,
    /// Roughness mip rule.
    pub roughness: String,
    /// Metallic mip rule.
    pub metallic: String,
    /// Emissive mip rule.
    pub emissive: String,
    /// Alpha mip rule.
    pub alpha: String,
    /// Max mip level derivation rule.
    pub max_level_rule: String,
    /// Requires full mip chain down to 1×1.
    pub requires_complete_chain: bool,
}

/// One validated material specification inside `palette`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionMaterialSpec {
    /// Canonical stable material ID.
    pub id: String,
    /// Sequential palette index.
    pub index: u32,
    /// Optional luminance band (explicit `null` required for non-banded states).
    #[serde(deserialize_with = "deserialize_required_opt")]
    pub band: Option<ArtDirectionBandId>,
    /// Area composition class.
    pub area_class: ArtDirectionAreaClass,
    /// Surface state.
    pub surface_state: ArtDirectionSurfaceState,
    /// Linear Rec.709 base albedo.
    pub albedo_linear: [f64; 3],
    /// Perceptual roughness in `[0, 1]`.
    pub roughness: f64,
    /// Metallic factor in `[0, 1]`.
    pub metallic: f64,
    /// Clearcoat factor in `[0, 1]`.
    pub coat: f64,
    /// Coverage alpha in `[0, 1]`.
    pub alpha: f64,
    /// Linear HDR emission in `cd/m²`.
    pub emission_linear: [f64; 3],
    /// Index of refraction.
    pub ior: f64,
    /// Transmission fraction in `[0, 1]`.
    pub transmission: f64,
}

/// One validated diurnal stage lighting specification.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionStageSpec {
    /// Linear zenith sky radiance.
    pub sky_zenith_radiance: [f64; 3],
    /// Linear horizon sky radiance.
    pub sky_horizon_radiance: [f64; 3],
    /// Linear sky hemisphere irradiance.
    pub sky_irradiance: [f64; 3],
    /// Linear ground bounce irradiance.
    pub ground_irradiance: [f64; 3],
    /// Direct sun/moon spectral ratio in linear Rec.709.
    pub direct_spectral_ratio: [f64; 3],
    /// Sky spectral ratio in linear Rec.709 matching normalized `sky_irradiance`.
    pub sky_spectral_ratio: [f64; 3],
    /// Camera exposure in EV100 stops.
    pub exposure_ev100: f64,
    /// Direct illuminance in lux (`0` preserved).
    pub sun_lux: f64,
    /// Solar/lunar elevation angle in degrees.
    pub sun_elevation_deg: f64,
    /// Solar/lunar azimuth angle in degrees.
    pub sun_azimuth_deg: f64,
}

/// One slab-bounded participating medium layer.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionAtmosphereLayer {
    /// Layer identifier.
    pub id: String,
    /// Lower slab height in metres.
    pub base_height_m: f64,
    /// Upper slab height in metres.
    pub top_height_m: f64,
    /// Effective integration distance cap in metres.
    pub range_m: f64,
    /// Linear extinction coefficient in `m⁻¹` (`0` preserved).
    pub extinction_per_m: f64,
    /// Single-scattering albedo in `[0, 1]` (`0` preserved).
    pub scatter_albedo: f64,
    /// Henyey-Greenstein phase asymmetry in `[-0.99, 0.99]`.
    pub phase_g: f64,
}

/// Clear-air threshold and participating medium layers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionAtmosphere {
    /// Clear near-air radius in metres (`>= 40`).
    pub clear_air_m: f64,
    /// Distinguishes authored layers from explicitly clear air.
    pub media_kind: ArtDirectionMediaKind,
    /// Participating medium layers (empty iff `media_kind == Clear`).
    pub layers: Vec<ArtDirectionAtmosphereLayer>,
}

/// Contact visibility falloff parameters vs distance and feature scale.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionContact {
    /// Minimum visibility multiplier at zero distance and reference scale.
    pub min_visibility: f64,
    /// Distance in metres where contact darkening fades to `1.0`.
    pub max_distance_m: f64,
    /// Minimum resolved feature scale in metres.
    pub min_scale_m: f64,
    /// Reference feature scale in metres receiving full contact contrast.
    pub reference_scale_m: f64,
}

/// Local moisture and shelter attenuation response parameters.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionMoisture {
    /// Max porous dielectric albedo darkening fraction.
    pub albedo_darkening: f64,
    /// Max roughness reduction fraction when wet.
    pub roughness_drop: f64,
    /// Lower perceptual roughness floor for wet dielectrics.
    pub wet_roughness_floor: f64,
    /// Max water-film clearcoat on wet dielectrics.
    pub wet_coat_max: f64,
    /// Sky-exposure cutoff at or below which surfaces stay strictly dry.
    pub shelter_dry_cutoff: f64,
}

/// Result of evaluating a ray segment through [`ArtDirectionAtmosphere`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ArtDirectionAtmosphereSample {
    /// Integrated optical depth `τ`.
    pub optical_depth: f64,
    /// Beer-Lambert transmittance `exp(-τ)`.
    pub transmittance: f64,
    /// Energy-bounded directional Henyey-Greenstein in-scatter weight.
    pub in_scatter_weight: f64,
}

/// Result of applying shelter-attenuated moisture to a material.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ArtDirectionSurfaceSample {
    /// Effective wetness after shelter attenuation.
    pub effective_wetness: f64,
    /// Resulting linear Rec.709 albedo.
    pub albedo_linear: [f64; 3],
    /// Resulting perceptual roughness.
    pub roughness: f64,
    /// Resulting clearcoat weight.
    pub coat: f64,
}

/// Canonical portable Color Script contract parsed from wire JSON bytes.
///
/// Intentionally has no `Default` implementation: callers must supply authored wire bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtDirectionContract {
    /// Contract schema version (`1`).
    pub schema_version: u64,
    /// Color space primaries, transfer and luma weights.
    pub color_space: ArtDirectionColorSpace,
    /// Exact unit labels per physical quantity.
    pub units: BTreeMap<String, String>,
    /// Override precedence list.
    pub precedence: Vec<String>,
    /// Wet/dry and energy combination order.
    pub combination_order: Vec<String>,
    /// Relative luminance band tolerance in `[0.08, 0.12]`.
    pub luminance_tolerance: f64,
    /// Ordered luminance bands (`roofs`, `terrain`, `roads`, `walls`).
    pub luminance_bands: BTreeMap<ArtDirectionBandId, ArtDirectionBand>,
    /// Fixed 70/20/10 area mask specification.
    pub area_masks: ArtDirectionAreaMasks,
    /// Mip chain filtering semantics.
    pub mip_semantics: ArtDirectionMipSemantics,
    /// Canonical 19-entry material palette.
    pub palette: Vec<ArtDirectionMaterialSpec>,
    /// Canonical 4-stage diurnal lighting table.
    pub stages: BTreeMap<LookStage, ArtDirectionStageSpec>,
    /// Clear-air and piecewise layered atmosphere parameters.
    pub atmosphere: ArtDirectionAtmosphere,
    /// Distance/scale contact visibility curve parameters.
    pub contact: ArtDirectionContact,
    /// Local moisture and shelter response parameters.
    pub moisture: ArtDirectionMoisture,
}

fn deserialize_required_opt<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(deserializer)
}

fn invalid(field: &'static str, expected: &'static str) -> LookError {
    LookError::InvalidType { field, expected }
}

fn check_finite(v: f64, field: &'static str) -> Result<(), LookError> {
    if v.is_finite() {
        Ok(())
    } else {
        Err(LookError::NonFinite { field, value: v })
    }
}

fn check_range(v: f64, min: f64, max: f64, field: &'static str) -> Result<(), LookError> {
    check_finite(v, field)?;
    if v < min || v > max {
        Err(LookError::OutOfRange {
            field,
            value: v,
            min,
            max,
        })
    } else {
        Ok(())
    }
}

fn check_vec3_range(v: [f64; 3], min: f64, max: f64, field: &'static str) -> Result<(), LookError> {
    v.into_iter()
        .try_for_each(|c| check_range(c, min, max, field))
}

fn check_vec3_nonneg(v: [f64; 3], field: &'static str) -> Result<(), LookError> {
    check_vec3_range(v, 0.0, f64::MAX, field)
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
        return Err(invalid("scaleM", "finite and > 0"));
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
            "19 canonical material entries",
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

/// Fail-closed parser for canonical `artDirection` wire JSON bytes.
pub fn read_art_direction_contract(bytes: &[u8]) -> Result<ArtDirectionContract, LookError> {
    let contract: ArtDirectionContract = serde_json::from_slice(bytes)?;
    validate_art_direction_contract(&contract)?;
    Ok(contract)
}

fn canonicalize_value(value: Value) -> Result<Value, LookError> {
    match value {
        Value::Array(items) => Ok(Value::Array(
            items
                .into_iter()
                .map(canonicalize_value)
                .collect::<Result<Vec<_>, _>>()?,
        )),
        Value::Object(map) => {
            let mut sorted = Map::new();
            let ordered: BTreeMap<String, Value> = map.into_iter().collect();
            for (k, v) in ordered {
                sorted.insert(k, canonicalize_value(v)?);
            }
            Ok(Value::Object(sorted))
        }
        Value::Number(num) => {
            let Some(f) = num.as_f64() else {
                return Ok(Value::Number(num));
            };
            check_finite(f, "artDirection")?;
            let clean = if f == 0.0 { 0.0 } else { f };
            if clean.fract() == 0.0 && clean.abs() <= MAX_SAFE_INT {
                Ok(Value::Number(Number::from(clean as i64)))
            } else {
                Ok(Value::Number(Number::from_f64(clean).ok_or(
                    LookError::NonFinite {
                        field: "artDirection",
                        value: clean,
                    },
                )?))
            }
        }
        other => Ok(other),
    }
}

/// Canonical sorted-key compact JSON wire string matching TypeScript byte-for-byte.
pub fn serialize_art_direction_contract(
    contract: &ArtDirectionContract,
) -> Result<String, LookError> {
    validate_art_direction_contract(contract)?;
    let value = canonicalize_value(serde_json::to_value(contract)?)?;
    Ok(serde_json::to_string(&value)?)
}
