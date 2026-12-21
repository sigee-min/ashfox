//! Renderer-free Bevy 0.20.1 world-look planner for Ashfox manifests.
//!
//! This crate keeps its default dependency graph free of `bevy_render`, `bevy_pbr`,
//! `bevy_gltf`, and `Visibility`. Enable the optional `render` feature to bind
//! validated [`AshfoxLookPlan`] values to native Bevy lighting, atmosphere, fog,
//! tonemapping, and glTF `StandardMaterial` resources via [`render`].
//!
//! ## Coordinate Axes & Units
//! - Right-handed Y-up (glTF 2.0 and Bevy): `+X` right/east, `+Y` up, `+Z` south/forward.
//! - [`sun_direction_from_angles`] maps `(azimuth_deg, elevation_deg)` to a unit vector
//!   pointing **toward** the sun: `(sin(az)*cos(el), sin(el), cos(az)*cos(el))`.
//!   [`SunLightPlan::light_forward`] is its negation (`-direction_to_sun`), matching Bevy's
//!   `DirectionalLight` which illuminates along local `-Z`.
//! - Linear RGB colors follow IEC 61966-2-1 sRGB decoding via [`srgb_byte_to_linear`].
//! - Solar illuminance converts Ashfox clear-day irradiance (`5.4`) to Bevy lux
//!   (`10_000.0 lx`, matching `bevy::light::light_consts::lux::AMBIENT_DAYLIGHT`) via
//!   [`SUN_LUX_PER_IRRADIANCE_UNIT`]. Explicit zero inputs remain exactly `0.0`.
//! - Camera exposure maps `exposureEv` (stops) relative to [`BASE_EXPOSURE_EV100`] as
//!   `ev100 = base_ev100 - exposure_ev`, giving linear scale `exp2(-ev100) / 1.2`
//!   (matching Bevy's `Exposure::exposure`).
//! - Exponential fog density is in `m⁻¹`; visibility distance at contrast `c` is
//!   `-ln(c) / density` meters (`None` when density is explicitly `0.0`).
//! - Exactly one diffuse/specular environment energy source is selected per camera via
//!   [`EnvironmentEnergySource`]; ambient/IBL sources are never stacked.

#[cfg(feature = "render")]
pub mod render;

use ashfox_bevy_foundation::{AssetKey, WORLD_TIME_STAGES, configure_ashfox_sets};
use bevy::app::{App, Plugin};
use bevy::ecs::component::Component;
use bevy::ecs::resource::Resource;
use bevy::math::{DVec3, Vec3};
use bevy::platform::collections::HashMap;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Default Ashfox clear-day sun irradiance (`worldAtmoMath.ts: CLEAR_DAY_SUN_IRRADIANCE`).
pub const CLEAR_DAY_SUN_IRRADIANCE: f32 = 5.4;
/// Bevy lux matching `light_consts::lux::AMBIENT_DAYLIGHT` at clear-day irradiance.
pub const CLEAR_DAY_LUX: f32 = 10_000.0;
/// Conversion factor from Ashfox irradiance units to Bevy directional-light lux.
pub const SUN_LUX_PER_IRRADIANCE_UNIT: f32 = CLEAR_DAY_LUX / CLEAR_DAY_SUN_IRRADIANCE;
/// Baseline EV100 matching Bevy's `Exposure::EV100_BLENDER`.
pub const BASE_EXPOSURE_EV100: f32 = 9.7;
/// Reference contrast threshold (5% transmittance) for exponential fog visibility distance.
pub const FOG_VISIBILITY_CONTRAST: f32 = 0.05;
/// Earth inner planet radius in meters matching `bevy::light::Atmosphere::earth`.
pub const EARTH_INNER_RADIUS_M: f32 = 6_360_000.0;
/// Earth outer atmosphere radius in meters matching `bevy::light::Atmosphere::earth`.
pub const EARTH_OUTER_RADIUS_M: f32 = 6_460_000.0;
/// Default Earth ground albedo matching `bevy::light::Atmosphere::earth`.
pub const EARTH_GROUND_ALBEDO: Vec3 = Vec3::splat(0.3);

// Canonical defaults from `packages/library/sdk/spec/atmo.ts` (`WORLD_ATMO_TUNING`).
const FALLBACK_FOG_COLOR: &str = "#d8e2ec";
const FALLBACK_FOG_DENSITY: f64 = 0.0024;
const FALLBACK_SUN_AZIMUTH_DEG: f64 = 210.0;
const FALLBACK_SUN_ELEVATION_DEG: f64 = 52.0;
const FALLBACK_SUN_KEY_RGB: [f64; 3] = [1.0, 1.01, 1.04];
const FALLBACK_SKY_BOUNCE_RGB: [f64; 3] = [0.36, 0.4, 0.46];
const FALLBACK_GROUND_BOUNCE_RGB: [u8; 3] = [125, 128, 120];
const FALLBACK_BLOCK_LIGHT_RGB: [u8; 3] = [255, 194, 122];
const FALLBACK_NIGHT_EMISSIVE_GAIN: f64 = 1.0;
const FALLBACK_FOG_HEIGHT_FALLOFF: f64 = 0.01;
const REF_SUN_KEY_MAX: f64 = 1.04;
const REF_SKY_BOUNCE_LUMA: f64 = 0.392;
const NIGHT_FILL_RATIO: f64 = 0.72;
const NIGHT_MOON_KEY_BOOST: f64 = 0.42;
const TWILIGHT_KEY_BOOST: f64 = 0.62;
const SUN_NIGHT_BASE: f64 = 0.48;
const SUN_NIGHT_MIN: f64 = 0.32;
const EMISSIVE_GOLDEN_HOUR_GAIN: f64 = 0.55;
const EMISSIVE_DAWN_GAIN: f64 = 0.25;
const WORLD_SCENE_ENV_BASE: f64 = 0.3;
const CLEAR_DAY_SOLAR_SPECTRUM: [f64; 3] = [1.118, 0.985, 0.799];
const MIN_EXPOSURE_EV: f64 = -126.0;
const MAX_EXPOSURE_EV: f64 = 127.0;

/// Fail-closed validation error produced when parsing or planning world look parameters.
#[derive(Debug, Error)]
pub enum LookError {
    /// Strict JSON decode or closed-schema violation.
    #[error("invalid look JSON schema: {0}")]
    InvalidJson(#[from] serde_json::Error),
    /// Hex color was not `#RRGGBB`.
    #[error("invalid color for '{field}': '{value}' (expected #RRGGBB)")]
    InvalidColor {
        /// Field label.
        field: &'static str,
        /// Rejected value.
        value: String,
    },
    /// Numeric field was NaN or infinite.
    #[error("field '{field}' must be finite, got {value}")]
    NonFinite {
        /// Field label.
        field: &'static str,
        /// Rejected value.
        value: f64,
    },
    /// Non-negative field was negative.
    #[error("field '{field}' must be >= 0, got {value}")]
    Negative {
        /// Field label.
        field: &'static str,
        /// Rejected value.
        value: f64,
    },
    /// Field fell outside its closed contract range.
    #[error("field '{field}' must be in [{min}, {max}], got {value}")]
    OutOfRange {
        /// Field label.
        field: &'static str,
        /// Rejected value.
        value: f64,
        /// Inclusive lower bound.
        min: f64,
        /// Inclusive upper bound.
        max: f64,
    },
    /// Stage identifier was not one of [`WORLD_TIME_STAGES`].
    #[error("unknown diurnal stage '{0}'")]
    UnknownStage(String),
    /// JSON section had an unexpected type.
    #[error("field '{field}' must be {expected}")]
    InvalidType {
        /// Field label.
        field: &'static str,
        /// Expected JSON type.
        expected: &'static str,
    },
}

/// Non-fatal diagnostic describing fallbacks, missing maps, or unsupported authored inputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LookDiagnostic {
    /// World manifest omitted `atmosphere`, so canonical `WORLD_ATMO_TUNING` defaults were used.
    MissingAtmosphereFallback,
    /// Requested diurnal stage was not present in `worldState.timeStages`.
    MissingStageFallback {
        /// Stage originally requested.
        requested: LookStage,
        /// Stage data actually resolved.
        used: LookStage,
    },
    /// `EnvironmentEnergySource::EnvironmentMap` lacked a required diffuse or specular cubemap.
    MissingEnvironmentMap {
        /// Instance asset key.
        key: AssetKey,
        /// Whether the diffuse map was absent.
        missing_diffuse: bool,
        /// Whether the specular map was absent.
        missing_specular: bool,
    },
    /// Authored field has no 1:1 native Bevy 0.20.1 `Atmosphere`/`DistanceFog` parameter.
    UnsupportedField {
        /// Canonical manifest field name.
        field: &'static str,
        /// Explanation of why it cannot be bound natively.
        detail: &'static str,
    },
}

/// Canonical diurnal stages matching `ashfox_bevy_foundation::WORLD_TIME_STAGES`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LookStage {
    /// Dawn transition.
    Dawn,
    /// Full daylight anchor.
    #[default]
    Noon,
    /// Late-afternoon golden hour.
    GoldenHour,
    /// Nighttime moonlight and emissive stage.
    Night,
}

impl LookStage {
    /// Parses a wire stage string against [`WORLD_TIME_STAGES`].
    pub fn parse(raw: &str) -> Result<Self, LookError> {
        debug_assert_eq!(WORLD_TIME_STAGES, ["dawn", "noon", "golden_hour", "night"]);
        match raw {
            "dawn" => Ok(Self::Dawn),
            "noon" => Ok(Self::Noon),
            "golden_hour" => Ok(Self::GoldenHour),
            "night" => Ok(Self::Night),
            _ => Err(LookError::UnknownStage(raw.to_owned())),
        }
    }

    /// Canonical wire string.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dawn => WORLD_TIME_STAGES[0],
            Self::Noon => WORLD_TIME_STAGES[1],
            Self::GoldenHour => WORLD_TIME_STAGES[2],
            Self::Night => WORLD_TIME_STAGES[3],
        }
    }
}

/// Closed `atmosphere.clouds` input matching `LOOK_CLOUDS_WIRE`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookCloudsInput {
    /// Cloud deck altitude in meters.
    pub altitude: f64,
    /// Cloud coverage fraction in `[0, 1]`.
    pub coverage: f64,
    /// Optional optical density (`>= 0`).
    #[serde(default)]
    pub density: Option<f64>,
    /// Optional contrast factor (`>= 0`).
    #[serde(default)]
    pub contrast: Option<f64>,
}

/// Closed `atmosphere.valleyMist` input matching `LOOK_VALLEY_MIST_WIRE`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookValleyMistInput {
    /// Mist band altitude in meters.
    pub altitude: f64,
    /// Mist density in `[0, 1]`.
    pub density: f64,
}

/// Closed `atmosphere.weather` input matching `LOOK_WEATHER_WIRE`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookWeatherInput {
    /// Rain intensity in `[0, 1]`.
    pub rain: f64,
    /// Surface wetness in `[0, 1]`.
    pub wetness: f64,
    /// Puddle coverage in `[0, 1]`.
    pub puddle_level: f64,
    /// Ripple animation rate in Hz (`>= 0`).
    pub ripple_rate: f64,
}

/// Closed `atmosphere.grade` input matching `LOOK_GRADE_WIRE`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookGradeInput {
    /// Warm tint sRGB bytes (`0..=255`).
    pub warm_rgb: [u8; 3],
    /// Cool tint sRGB bytes (`0..=255`).
    pub cool_rgb: [u8; 3],
    /// Optional saturation multiplier (`>= 0`).
    #[serde(default)]
    pub saturation: Option<f64>,
    /// Optional shadow fade (`>= 0`).
    #[serde(default)]
    pub shadow_fade: Option<f64>,
    /// Optional highlight fade (`>= 0`).
    #[serde(default)]
    pub highlight_fade: Option<f64>,
    /// Optional wet roughness floor (`>= 0`).
    #[serde(default)]
    pub wet_roughness_floor: Option<f64>,
}

/// Closed `atmosphere` input matching `WORLD_ATMOSPHERE_WIRE` (`spec/lookWire.ts`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookAtmosphereInput {
    /// Look preset ID or `<alias>.<Design>`.
    pub preset: String,
    /// Sun elevation angle in degrees.
    pub sun_elevation_deg: f64,
    /// Sun azimuth angle in degrees.
    pub sun_azimuth_deg: f64,
    /// Linear sun key RGB multiplier.
    pub sun_key_rgb: [f64; 3],
    /// Linear cool sky bounce fill.
    pub sky_bounce_rgb: [f64; 3],
    /// sRGB byte triple (`0..=255`) for warm ground bounce.
    pub ground_bounce_rgb: [u8; 3],
    /// `#RRGGBB` fog color.
    pub fog_color: String,
    /// Exponential fog density in `m⁻¹` (`>= 0`).
    pub fog_density: f64,
    /// Exponential height falloff in `m⁻¹` (`>= 0`).
    pub fog_height_falloff: f64,
    /// Cloud deck parameters.
    pub clouds: LookCloudsInput,
    /// Optional valley mist parameters.
    #[serde(default)]
    pub valley_mist: Option<LookValleyMistInput>,
    /// Optional initial weather state.
    #[serde(default)]
    pub weather: Option<LookWeatherInput>,
    /// Sky-dome alpenglow strength.
    pub alpenglow: f64,
    /// Sky-dome Mie halo strength.
    pub mie_halo: f64,
    /// Exposure compensation in stops (EV), valid in `[-126, 127]`.
    pub exposure_ev: f64,
    /// Film grade parameters.
    pub grade: LookGradeInput,
    /// sRGB byte triple (`0..=255`) for emissive block light.
    pub block_light_rgb: [u8; 3],
    /// Night emissive multiplier (`>= 0`).
    pub night_emissive_gain: f64,
}

/// Optional per-stage override inside `worldState.timeStages[]`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookTimeStageInput {
    /// Stage identifier (`dawn`, `noon`, `golden_hour`, `night`).
    pub stage: String,
    /// Optional `#RRGGBB` zenith color.
    #[serde(default)]
    pub sky_color: Option<String>,
    /// Optional `#RRGGBB` horizon color.
    #[serde(default)]
    pub horizon_color: Option<String>,
    /// Optional `#RRGGBB` fog color.
    #[serde(default)]
    pub fog_color: Option<String>,
    /// Optional fog density override (`>= 0`).
    #[serde(default)]
    pub fog_density: Option<f64>,
    /// Optional linear ambient RGB override.
    #[serde(default)]
    pub ambient_rgb: Option<[f64; 3]>,
    /// Optional sun azimuth override in degrees.
    #[serde(default)]
    pub sun_azimuth_deg: Option<f64>,
    /// Optional sun elevation override in degrees.
    #[serde(default)]
    pub sun_elevation_deg: Option<f64>,
}

/// Look-relevant subset of `.world.json`'s `worldState`.
#[derive(Debug, Clone, Default)]
pub struct LookWorldStateInput {
    /// Default diurnal stage when none is explicitly requested.
    pub default_stage: Option<LookStage>,
    /// Whether urban stage lighting fog boost applies.
    pub urban_stage_lighting: bool,
    /// Authored stage overrides.
    pub time_stages: Vec<LookTimeStageInput>,
}

/// Parsed look-relevant sections extracted from a `.world.json` manifest.
#[derive(Debug, Clone, Default)]
pub struct LookManifestSection {
    /// Optional closed `atmosphere` record.
    pub atmosphere: Option<LookAtmosphereInput>,
    /// Optional `worldState` look overrides.
    pub world_state: LookWorldStateInput,
}

impl LookManifestSection {
    /// Parses and validates `atmosphere` and `worldState` from `.world.json` bytes.
    ///
    /// Non-look top-level keys (chunks, terrain, roads, etc.) are owned by
    /// `ashfox-bevy-foundation` and ignored here. The `atmosphere` and `timeStages`
    /// records are validated strictly with closed schemas.
    pub fn from_world_json(bytes: &[u8]) -> Result<Self, LookError> {
        let root: Value = serde_json::from_slice(bytes)?;
        let obj = root.as_object().ok_or(LookError::InvalidType {
            field: "world",
            expected: "an object",
        })?;
        let atmosphere = match obj.get("atmosphere") {
            Some(v) => Some(serde_json::from_value::<LookAtmosphereInput>(v.clone())?),
            None => None,
        };
        let mut world_state = LookWorldStateInput::default();
        if let Some(ws) = obj.get("worldState") {
            let ws_obj = ws.as_object().ok_or(LookError::InvalidType {
                field: "worldState",
                expected: "an object",
            })?;
            if let Some(raw_stage) = ws_obj.get("defaultStage") {
                let s = raw_stage.as_str().ok_or(LookError::InvalidType {
                    field: "worldState.defaultStage",
                    expected: "a string",
                })?;
                world_state.default_stage = Some(LookStage::parse(s)?);
            }
            if let Some(urban) = ws_obj.get("urbanStageLighting") {
                world_state.urban_stage_lighting =
                    urban.as_bool().ok_or(LookError::InvalidType {
                        field: "worldState.urbanStageLighting",
                        expected: "a boolean",
                    })?;
            }
            if let Some(raw_stages) = ws_obj.get("timeStages") {
                world_state.time_stages =
                    serde_json::from_value::<Vec<LookTimeStageInput>>(raw_stages.clone())?;
            }
        }
        let section = Self {
            atmosphere,
            world_state,
        };
        section.validate()?;
        Ok(section)
    }

    /// Runs strict semantic validation across `atmosphere` and `world_state`.
    pub fn validate(&self) -> Result<(), LookError> {
        if let Some(ref atmo) = self.atmosphere {
            if atmo.preset.trim().is_empty() {
                return Err(LookError::InvalidType {
                    field: "atmosphere.preset",
                    expected: "a non-empty string",
                });
            }
            check_finite(atmo.sun_elevation_deg, "atmosphere.sunElevationDeg")?;
            check_finite(atmo.sun_azimuth_deg, "atmosphere.sunAzimuthDeg")?;
            check_vec3_nonneg(atmo.sun_key_rgb, "atmosphere.sunKeyRgb")?;
            check_vec3_nonneg(atmo.sky_bounce_rgb, "atmosphere.skyBounceRgb")?;
            parse_hex_srgb(&atmo.fog_color, "atmosphere.fogColor")?;
            check_nonneg(atmo.fog_density, "atmosphere.fogDensity")?;
            check_nonneg(atmo.fog_height_falloff, "atmosphere.fogHeightFalloff")?;
            check_finite(atmo.clouds.altitude, "atmosphere.clouds.altitude")?;
            check_range(atmo.clouds.coverage, 0.0, 1.0, "atmosphere.clouds.coverage")?;
            if let Some(d) = atmo.clouds.density {
                check_nonneg(d, "atmosphere.clouds.density")?;
            }
            if let Some(c) = atmo.clouds.contrast {
                check_nonneg(c, "atmosphere.clouds.contrast")?;
            }
            if let Some(ref mist) = atmo.valley_mist {
                check_finite(mist.altitude, "atmosphere.valleyMist.altitude")?;
                check_range(mist.density, 0.0, 1.0, "atmosphere.valleyMist.density")?;
            }
            if let Some(ref w) = atmo.weather {
                check_range(w.rain, 0.0, 1.0, "atmosphere.weather.rain")?;
                check_range(w.wetness, 0.0, 1.0, "atmosphere.weather.wetness")?;
                check_range(w.puddle_level, 0.0, 1.0, "atmosphere.weather.puddleLevel")?;
                check_nonneg(w.ripple_rate, "atmosphere.weather.rippleRate")?;
            }
            check_finite(atmo.alpenglow, "atmosphere.alpenglow")?;
            check_finite(atmo.mie_halo, "atmosphere.mieHalo")?;
            check_range(
                atmo.exposure_ev,
                MIN_EXPOSURE_EV,
                MAX_EXPOSURE_EV,
                "atmosphere.exposureEv",
            )?;
            check_nonneg(atmo.night_emissive_gain, "atmosphere.nightEmissiveGain")?;
        }
        for s in &self.world_state.time_stages {
            LookStage::parse(&s.stage)?;
            if let Some(ref h) = s.sky_color {
                parse_hex_srgb(h, "worldState.timeStages.skyColor")?;
            }
            if let Some(ref h) = s.horizon_color {
                parse_hex_srgb(h, "worldState.timeStages.horizonColor")?;
            }
            if let Some(ref h) = s.fog_color {
                parse_hex_srgb(h, "worldState.timeStages.fogColor")?;
            }
            if let Some(d) = s.fog_density {
                check_nonneg(d, "worldState.timeStages.fogDensity")?;
            }
            if let Some(amb) = s.ambient_rgb {
                check_vec3_nonneg(amb, "worldState.timeStages.ambientRgb")?;
            }
            if let Some(az) = s.sun_azimuth_deg {
                check_finite(az, "worldState.timeStages.sunAzimuthDeg")?;
            }
            if let Some(el) = s.sun_elevation_deg {
                check_finite(el, "worldState.timeStages.sunElevationDeg")?;
            }
        }
        Ok(())
    }
}

/// Exclusive source of diffuse/specular environment energy on a camera.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum EnvironmentEnergySource {
    /// Generate IBL from the bound `Atmosphere` (`AtmosphereEnvironmentMapLight`).
    AtmosphereIbl {
        /// Cubemap resolution per face (power of two).
        size: u32,
    },
    /// Use explicit caller-supplied diffuse and specular cubemaps (`EnvironmentMapLight`).
    EnvironmentMap {
        /// Explicit intensity override in cd/m² (`None` uses the computed plan intensity).
        intensity_cd_m2: Option<f32>,
    },
    /// Disable all camera IBL sources.
    None,
}

impl Default for EnvironmentEnergySource {
    fn default() -> Self {
        Self::AtmosphereIbl { size: 128 }
    }
}

/// Native tonemapping mode bound onto Ashfox cameras.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TonemappingPlan {
    /// `bevy::core_pipeline::tonemapping::Tonemapping::AcesFitted`.
    AcesFitted,
}

/// Validated directional sun/moon lighting parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SunLightPlan {
    /// Unit vector pointing **toward** the light source (`+Y` up, glTF/Bevy axes).
    pub direction_to_sun: DVec3,
    /// Unit vector along which light rays travel (`-direction_to_sun`).
    pub light_forward: DVec3,
    /// Linear RGB chromaticity normalized to max channel `1.0` (or `[0, 0, 0]` for explicit zero).
    pub linear_rgb: [f32; 3],
    /// Directional illuminance in lux (lm/m²). Preserves explicit `0.0`.
    pub illuminance_lux: f32,
    /// Whether shadow maps should be enabled for this light.
    pub shadows_enabled: bool,
}

/// Validated planetary atmosphere parameters for Bevy `Atmosphere` + `ScatteringMedium`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AtmospherePlan {
    /// Planet inner radius in meters.
    pub inner_radius_m: f32,
    /// Planet outer atmosphere radius in meters.
    pub outer_radius_m: f32,
    /// Average ground albedo (linear RGB).
    pub ground_albedo: Vec3,
    /// Density multiplier applied to `ScatteringMedium::earth`.
    pub scattering_density_scale: f32,
}

/// Validated distance fog parameters for Bevy `DistanceFog`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FogPlan {
    /// Linear RGB fog color.
    pub color_linear: [f32; 3],
    /// Exponential fog density in `m⁻¹` (preserves explicit `0.0`).
    pub density: f32,
    /// Vertical height falloff in `m⁻¹` (preserves explicit `0.0`).
    pub height_falloff: f32,
    /// Distance in meters at 5% transmittance (`None` when `density == 0.0`).
    pub visibility_m_5pct: Option<f32>,
    /// Whether fog is active (`density > 0.0`).
    pub enabled: bool,
}

/// Validated camera environment energy parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EnvironmentPlan {
    /// Exclusive IBL source (never stacked with `GlobalAmbientLight`).
    pub source: EnvironmentEnergySource,
    /// Effective environment intensity in cd/m² (preserves explicit zero sun/bounce).
    pub intensity_cd_m2: f32,
    /// Linear cool sky bounce fill.
    pub sky_bounce_linear: [f32; 3],
    /// Linear warm ground bounce fill.
    pub ground_bounce_linear: [f32; 3],
}

/// Validated camera exposure parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ExposurePlan {
    /// Base EV100 before manifest `exposureEv`.
    pub base_ev100: f32,
    /// Authored `exposureEv` compensation in stops.
    pub exposure_ev: f64,
    /// Target EV100 (`base_ev100 - exposure_ev`).
    pub ev100: f32,
    /// Linear exposure scale (`exp2(-ev100) / 1.2`).
    pub linear_scale: f32,
}

/// Validated emissive block-light scaling parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EmissivePlan {
    /// Linear RGB block-light tint decoded from `blockLightRgb`.
    pub block_light_linear: [f32; 3],
    /// Authored `nightEmissiveGain` multiplier (preserves explicit `0.0`).
    pub night_emissive_gain: f32,
    /// Stage-weighted emissive gain (`0.0` at noon or when authored gain is `0.0`).
    pub stage_gain: f32,
}

/// Complete validated, renderer-free parameter plan produced from an Ashfox world manifest.
#[derive(Debug, Clone, PartialEq)]
pub struct AshfoxLookPlan {
    /// Typed world asset identity.
    pub source_key: AssetKey,
    /// Monotonic revision assigned when inserted or updated in [`AshfoxLookRegistry`].
    pub revision: u64,
    /// Active diurnal stage.
    pub stage: LookStage,
    /// Preset identifier or `"default"`.
    pub preset: String,
    /// Directional light parameters.
    pub sun: SunLightPlan,
    /// Planetary atmosphere parameters.
    pub atmosphere: AtmospherePlan,
    /// Exponential distance fog parameters.
    pub fog: FogPlan,
    /// Exclusive environment energy parameters.
    pub environment: EnvironmentPlan,
    /// Camera exposure parameters.
    pub exposure: ExposurePlan,
    /// Emissive scaling parameters.
    pub emissive: EmissivePlan,
    /// Camera tonemapping mode.
    pub tonemapping: TonemappingPlan,
    /// Non-fatal diagnostics recorded during planning.
    pub diagnostics: Vec<LookDiagnostic>,
}

/// Registry of active [`AshfoxLookPlan`] values keyed by [`AssetKey`].
#[derive(Resource, Default)]
pub struct AshfoxLookRegistry {
    next_revision: u64,
    plans: HashMap<AssetKey, AshfoxLookPlan>,
}

impl AshfoxLookRegistry {
    /// Inserts or updates a plan, bumping its monotonic revision for change-only binding.
    pub fn set(&mut self, mut plan: AshfoxLookPlan) -> u64 {
        self.next_revision = self.next_revision.wrapping_add(1).max(1);
        plan.revision = self.next_revision;
        let rev = plan.revision;
        self.plans.insert(plan.source_key.clone(), plan);
        rev
    }

    /// Returns the active plan for `key`, if registered.
    pub fn get(&self, key: &AssetKey) -> Option<&AshfoxLookPlan> {
        self.plans.get(key)
    }

    /// Removes a plan for `key`, returning it if present.
    pub fn remove(&mut self, key: &AssetKey) -> Option<AshfoxLookPlan> {
        self.plans.remove(key)
    }
}

/// Instance component binding an entity to a registered look plan by typed [`AssetKey`].
#[derive(Component, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxLookBinding {
    /// Typed world asset identity.
    pub key: AssetKey,
    /// Active diurnal stage.
    pub stage: LookStage,
}

/// Registers Ashfox look planning in `AshfoxSet::LookBind` (and native render binding when
/// the `render` feature is enabled).
#[derive(Default)]
pub struct AshfoxLookPlugin {
    /// Whether the `render` feature should manage `GlobalAmbientLight::NONE` when active.
    pub manage_global_ambient: bool,
}

impl AshfoxLookPlugin {
    /// Creates a plugin that manages `GlobalAmbientLight::NONE` when `render` is enabled.
    pub fn new() -> Self {
        Self {
            manage_global_ambient: true,
        }
    }
}

impl Plugin for AshfoxLookPlugin {
    fn build(&self, app: &mut App) {
        configure_ashfox_sets(app);
        app.init_resource::<AshfoxLookRegistry>();
        #[cfg(feature = "render")]
        render::install_render_plugin(app, self.manage_global_ambient);
    }
}

/// Parses a `#RRGGBB` hex string into sRGB bytes `[r, g, b]`.
pub fn parse_hex_srgb(hex: &str, field: &'static str) -> Result<[u8; 3], LookError> {
    let bytes = hex.as_bytes();
    if bytes.len() != 7 || bytes[0] != b'#' || !bytes[1..].iter().all(u8::is_ascii_hexdigit) {
        return Err(LookError::InvalidColor {
            field,
            value: hex.to_owned(),
        });
    }
    let hex_byte = |i: usize| -> u8 {
        u8::from_str_radix(&hex[i..i + 2], 16).expect("validated ASCII hex digits")
    };
    Ok([hex_byte(1), hex_byte(3), hex_byte(5)])
}

/// Decodes a single sRGB byte (`0..=255`) to linear light using IEC 61966-2-1.
pub fn srgb_byte_to_linear(v: u8) -> f32 {
    let c = f32::from(v) / 255.0;
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

/// Decodes an sRGB byte triple to linear RGB.
pub fn srgb_bytes_to_linear(rgb: [u8; 3]) -> [f32; 3] {
    [
        srgb_byte_to_linear(rgb[0]),
        srgb_byte_to_linear(rgb[1]),
        srgb_byte_to_linear(rgb[2]),
    ]
}

/// Computes Rec.709 relative luminance of a linear RGB triple.
pub fn linear_rgb_to_luma(rgb: [f32; 3]) -> f32 {
    0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

/// Maps `(azimuth_deg, elevation_deg)` to a unit vector pointing toward the sun in Y-up axes.
pub fn sun_direction_from_angles(azimuth_deg: f64, elevation_deg: f64) -> DVec3 {
    let az = azimuth_deg.to_radians();
    let el = elevation_deg.to_radians();
    let cos_el = el.cos();
    let v = DVec3::new(az.sin() * cos_el, el.sin(), az.cos() * cos_el);
    v.normalize_or(DVec3::Y)
}

/// Converts Ashfox solar irradiance to Bevy directional-light lux, preserving explicit zero.
pub fn sun_intensity_to_lux(intensity: f32) -> f32 {
    if intensity <= 0.0 {
        0.0
    } else {
        intensity * SUN_LUX_PER_IRRADIANCE_UNIT
    }
}

/// Converts manifest `exposureEv` stops to Bevy `Exposure::ev100`.
pub fn exposure_ev_to_ev100(exposure_ev: f64, base_ev100: f32) -> f32 {
    base_ev100 - exposure_ev as f32
}

/// Computes exponential fog visibility distance in meters at the given transmittance contrast.
///
/// Returns `None` when `density <= 0.0` (explicit zero disables fog).
pub fn fog_visibility_distance_m(density: f32, contrast: f32) -> Option<f32> {
    if !density.is_finite() || density <= 0.0 || !contrast.is_finite() || contrast <= 0.0 {
        None
    } else {
        Some(-contrast.ln() / density)
    }
}

/// Builds a validated [`AshfoxLookPlan`] from JSON bytes of a `.world.json` manifest.
pub fn plan_world_look_from_json(
    key: AssetKey,
    json_bytes: &[u8],
    stage: Option<LookStage>,
    env_source: EnvironmentEnergySource,
) -> Result<AshfoxLookPlan, LookError> {
    let section = LookManifestSection::from_world_json(json_bytes)?;
    plan_world_look(key, &section, stage, env_source)
}

/// Builds a validated [`AshfoxLookPlan`] from a parsed [`LookManifestSection`].
pub fn plan_world_look(
    key: AssetKey,
    section: &LookManifestSection,
    requested_stage: Option<LookStage>,
    env_source: EnvironmentEnergySource,
) -> Result<AshfoxLookPlan, LookError> {
    section.validate()?;
    let mut diagnostics = Vec::new();
    let default_stage = section.world_state.default_stage.unwrap_or(LookStage::Noon);
    let target_stage = requested_stage.unwrap_or(default_stage);
    let stage_override = section
        .world_state
        .time_stages
        .iter()
        .find(|s| s.stage == target_stage.as_str());
    if requested_stage.is_some()
        && stage_override.is_none()
        && !section.world_state.time_stages.is_empty()
    {
        diagnostics.push(LookDiagnostic::MissingStageFallback {
            requested: target_stage,
            used: default_stage,
        });
    }

    let atmo = match section.atmosphere {
        Some(ref a) => a,
        None => {
            diagnostics.push(LookDiagnostic::MissingAtmosphereFallback);
            return build_plan_with_values(
                key,
                target_stage,
                "default".to_owned(),
                stage_override,
                section.world_state.urban_stage_lighting,
                env_source,
                FALLBACK_SUN_AZIMUTH_DEG,
                FALLBACK_SUN_ELEVATION_DEG,
                FALLBACK_SUN_KEY_RGB,
                FALLBACK_SKY_BOUNCE_RGB,
                FALLBACK_GROUND_BOUNCE_RGB,
                FALLBACK_FOG_COLOR,
                FALLBACK_FOG_DENSITY,
                FALLBACK_FOG_HEIGHT_FALLOFF,
                0.0,
                0.0,
                FALLBACK_BLOCK_LIGHT_RGB,
                FALLBACK_NIGHT_EMISSIVE_GAIN,
                diagnostics,
            );
        }
    };

    record_unsupported_diagnostics(atmo, &mut diagnostics);
    let rain = atmo.weather.as_ref().map_or(0.0, |w| w.rain);
    build_plan_with_values(
        key,
        target_stage,
        atmo.preset.clone(),
        stage_override,
        section.world_state.urban_stage_lighting,
        env_source,
        atmo.sun_azimuth_deg,
        atmo.sun_elevation_deg,
        atmo.sun_key_rgb,
        atmo.sky_bounce_rgb,
        atmo.ground_bounce_rgb,
        &atmo.fog_color,
        atmo.fog_density,
        atmo.fog_height_falloff,
        rain,
        atmo.exposure_ev,
        atmo.block_light_rgb,
        atmo.night_emissive_gain,
        diagnostics,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_plan_with_values(
    source_key: AssetKey,
    stage: LookStage,
    preset: String,
    stage_override: Option<&LookTimeStageInput>,
    urban: bool,
    env_source: EnvironmentEnergySource,
    sun_az_base: f64,
    sun_el_base: f64,
    sun_key_rgb: [f64; 3],
    sky_bounce_rgb: [f64; 3],
    ground_bounce_rgb: [u8; 3],
    fog_hex_base: &str,
    fog_density_base: f64,
    fog_height_falloff: f64,
    rain: f64,
    exposure_ev: f64,
    block_light_rgb: [u8; 3],
    night_emissive_gain: f64,
    diagnostics: Vec<LookDiagnostic>,
) -> Result<AshfoxLookPlan, LookError> {
    let sun_az = stage_override
        .and_then(|s| s.sun_azimuth_deg)
        .unwrap_or(sun_az_base);
    let sun_el = stage_override
        .and_then(|s| s.sun_elevation_deg)
        .unwrap_or(sun_el_base);
    let fog_hex = stage_override
        .and_then(|s| s.fog_color.as_deref())
        .unwrap_or(fog_hex_base);
    let fog_density_raw = stage_override
        .and_then(|s| s.fog_density)
        .unwrap_or(fog_density_base);

    let is_night = stage == LookStage::Night;
    let daylight = if is_night {
        0.0
    } else {
        ((sun_el + 6.0) / 24.0).clamp(0.0, 1.0)
    };
    let light_el = if sun_el >= 0.0 {
        if is_night { sun_el.max(20.0) } else { sun_el }
    } else {
        (-sun_el + 10.0).max(22.0)
    };
    let direction_to_sun = sun_direction_from_angles(sun_az, light_el);
    let key_max = sun_key_rgb[0].max(sun_key_rgb[1]).max(sun_key_rgb[2]);
    let rain_haze = rain.clamp(0.0, 1.0);
    let sun_rain_scale = 1.0 + (0.52 - 1.0) * rain_haze * daylight;
    let (linear_rgb, illuminance_lux) = if key_max <= 0.0 {
        // Preserve explicit zero key light verbatim.
        ([0.0, 0.0, 0.0], 0.0)
    } else {
        let sr = sun_key_rgb[0] * (1.0 + (CLEAR_DAY_SOLAR_SPECTRUM[0] - 1.0) * daylight);
        let sg = sun_key_rgb[1] * (1.0 + (CLEAR_DAY_SOLAR_SPECTRUM[1] - 1.0) * daylight);
        let sb = sun_key_rgb[2] * (1.0 + (CLEAR_DAY_SOLAR_SPECTRUM[2] - 1.0) * daylight);
        let spec_max = sr.max(sg).max(sb);
        let night_intensity = (SUN_NIGHT_BASE * (key_max / REF_SUN_KEY_MAX)).max(SUN_NIGHT_MIN);
        let day_intensity = f64::from(CLEAR_DAY_SUN_IRRADIANCE) * (key_max / REF_SUN_KEY_MAX);
        let twilightness = if is_night { 0.0 } else { 1.0 - daylight };
        let base_intensity = (night_intensity
            + (day_intensity - night_intensity) * daylight
            + TWILIGHT_KEY_BOOST * twilightness)
            * if is_night {
                NIGHT_FILL_RATIO * NIGHT_MOON_KEY_BOOST
            } else {
                1.0
            };
        let intensity = (base_intensity * sun_rain_scale) as f32;
        (
            [
                (sr / spec_max) as f32,
                (sg / spec_max) as f32,
                (sb / spec_max) as f32,
            ],
            sun_intensity_to_lux(intensity),
        )
    };

    let fog_density = if fog_density_raw <= 0.0 {
        // Preserve explicit zero fog density verbatim.
        0.0
    } else {
        let urban_scale = if !urban {
            1.0
        } else if is_night {
            1.18
        } else {
            1.08
        };
        (fog_density_raw * urban_scale * (1.0 + rain_haze * 3.5)) as f32
    };
    let fog_linear = srgb_bytes_to_linear(parse_hex_srgb(fog_hex, "fogColor")?);

    let sky_bounce_linear = [
        sky_bounce_rgb[0] as f32,
        sky_bounce_rgb[1] as f32,
        sky_bounce_rgb[2] as f32,
    ];
    let bounce_luma = f64::from(linear_rgb_to_luma(sky_bounce_linear));
    let bounce_scale = (bounce_luma / REF_SKY_BOUNCE_LUMA).clamp(0.45, 1.6);
    let env_intensity = if key_max <= 0.0 && bounce_luma <= 0.0 {
        0.0
    } else if let EnvironmentEnergySource::EnvironmentMap {
        intensity_cd_m2: Some(explicit),
    } = env_source
    {
        explicit
    } else {
        let stage_scale = if is_night {
            NIGHT_FILL_RATIO * NIGHT_MOON_KEY_BOOST
        } else {
            (0.25 + 0.75 * daylight) * sun_rain_scale
        };
        (WORLD_SCENE_ENV_BASE * (0.75 + 0.25 * bounce_scale) * stage_scale * (1.0 - 0.22 * rain))
            as f32
    };

    let ev100 = exposure_ev_to_ev100(exposure_ev, BASE_EXPOSURE_EV100);
    let linear_scale = (-ev100).exp2() / 1.2;
    let stage_gain = if night_emissive_gain <= 0.0 {
        0.0
    } else {
        match stage {
            LookStage::Night => night_emissive_gain as f32,
            LookStage::GoldenHour => (EMISSIVE_GOLDEN_HOUR_GAIN * night_emissive_gain) as f32,
            LookStage::Dawn => (EMISSIVE_DAWN_GAIN * night_emissive_gain) as f32,
            LookStage::Noon => 0.0,
        }
    };

    Ok(AshfoxLookPlan {
        source_key,
        revision: 0,
        stage,
        preset,
        sun: SunLightPlan {
            direction_to_sun,
            light_forward: -direction_to_sun,
            linear_rgb,
            illuminance_lux,
            shadows_enabled: illuminance_lux > 0.0,
        },
        atmosphere: AtmospherePlan {
            inner_radius_m: EARTH_INNER_RADIUS_M,
            outer_radius_m: EARTH_OUTER_RADIUS_M,
            ground_albedo: EARTH_GROUND_ALBEDO,
            scattering_density_scale: (1.0 + rain_haze * 0.6) as f32,
        },
        fog: FogPlan {
            color_linear: fog_linear,
            density: fog_density,
            height_falloff: fog_height_falloff as f32,
            visibility_m_5pct: fog_visibility_distance_m(fog_density, FOG_VISIBILITY_CONTRAST),
            enabled: fog_density > 0.0,
        },
        environment: EnvironmentPlan {
            source: env_source,
            intensity_cd_m2: env_intensity,
            sky_bounce_linear,
            ground_bounce_linear: srgb_bytes_to_linear(ground_bounce_rgb),
        },
        exposure: ExposurePlan {
            base_ev100: BASE_EXPOSURE_EV100,
            exposure_ev,
            ev100,
            linear_scale,
        },
        emissive: EmissivePlan {
            block_light_linear: srgb_bytes_to_linear(block_light_rgb),
            night_emissive_gain: night_emissive_gain as f32,
            stage_gain,
        },
        tonemapping: TonemappingPlan::AcesFitted,
        diagnostics,
    })
}

fn record_unsupported_diagnostics(atmo: &LookAtmosphereInput, out: &mut Vec<LookDiagnostic>) {
    out.push(LookDiagnostic::UnsupportedField {
        field: "clouds",
        detail: "Bevy 0.20.1 Atmosphere has no built-in volumetric cloud deck parameters",
    });
    if atmo.valley_mist.is_some() {
        out.push(LookDiagnostic::UnsupportedField {
            field: "valleyMist",
            detail: "Bevy 0.20.1 DistanceFog has no height-bounded valley mist band",
        });
    }
    if atmo.weather.is_some() {
        out.push(LookDiagnostic::UnsupportedField {
            field: "weather",
            detail: "wetness, puddleLevel, and rippleRate require surface/weather integration",
        });
    }
    if atmo.alpenglow != 0.0 {
        out.push(LookDiagnostic::UnsupportedField {
            field: "alpenglow",
            detail: "Bevy 0.20.1 ScatteringMedium does not expose a separate alpenglow scalar",
        });
    }
    if atmo.mie_halo != 0.0 {
        out.push(LookDiagnostic::UnsupportedField {
            field: "mieHalo",
            detail: "Bevy 0.20.1 ScatteringMedium uses fixed Mie phase asymmetry",
        });
    }
    out.push(LookDiagnostic::UnsupportedField {
        field: "grade",
        detail: "split-tone warmRgb/coolRgb and wetRoughnessFloor are not mapped to AcesFitted",
    });
}

fn check_finite(v: f64, field: &'static str) -> Result<(), LookError> {
    if !v.is_finite() {
        return Err(LookError::NonFinite { field, value: v });
    }
    Ok(())
}

fn check_nonneg(v: f64, field: &'static str) -> Result<(), LookError> {
    check_finite(v, field)?;
    if v < 0.0 {
        return Err(LookError::Negative { field, value: v });
    }
    Ok(())
}

fn check_range(v: f64, min: f64, max: f64, field: &'static str) -> Result<(), LookError> {
    check_finite(v, field)?;
    if v < min || v > max {
        return Err(LookError::OutOfRange {
            field,
            value: v,
            min,
            max,
        });
    }
    Ok(())
}

fn check_vec3_nonneg(v: [f64; 3], field: &'static str) -> Result<(), LookError> {
    for c in v {
        check_nonneg(c, field)?;
    }
    Ok(())
}
