//! Portable linear Color Script reader and wire types (Rust SSOT consumer).
//!
//! Consumes the exact canonical JSON wire bytes produced by
//! `packages/library/sdk/spec/artDirection.ts` with zero native default palette,
//! stage, or atmosphere table.

mod evaluation;
mod validation;

pub use evaluation::{
    area_mask_at, evaluate_atmosphere_segment, evaluate_contact_visibility,
    evaluate_surface_response, linear_luminance, srgb_to_linear,
};
pub use validation::validate_art_direction_contract;

use crate::{LookError, LookStage, check_finite};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Number, Value};
use std::collections::BTreeMap;

/// Canonical schema version for the portable Color Script wire contract.
pub const ART_DIRECTION_SCHEMA_VERSION: u64 = 1;
/// Minimum and canonical clear near-air distance in metres.
pub const ART_DIRECTION_CLEAR_AIR_MIN_M: f64 = 40.0;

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
            let ordered: BTreeMap<String, Value> = map.into_iter().collect();
            let mut sorted = Map::new();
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
