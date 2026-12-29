//! Renderer-free Bevy 0.20.1 world-look planner for Ashfox manifests.
//!
//! Default dependencies exclude `bevy_render`, `bevy_pbr`, `bevy_gltf`, and `Visibility`.
//! Enable `render` to bind [`AshfoxLookPlan`] values to native Bevy lighting, atmosphere,
//! fog, tonemapping, and glTF `StandardMaterial` resources via [`render`].
//!
//! ## Coordinate Axes & Units
//! - Right-handed Y-up (glTF 2.0 / Bevy): `+X` east, `+Y` up, `+Z` south.
//! - [`sun_direction_from_angles`] maps `(azimuth_deg, elevation_deg)` to a unit vector toward
//!   the sun: `(sin(az)*cos(el), sin(el), cos(az)*cos(el))`. [`SunLightPlan::light_forward`]
//!   is `-direction_to_sun`, matching Bevy's `DirectionalLight` shining along local `-Z`.
//! - Linear RGB follows IEC 61966-2-1 sRGB decoding via [`srgb_byte_to_linear`].
//! - Direct normal illuminance is in lux, sky luminance in cd/m². Exposure follows the authored EV100:
//!   `ev100 = base_ev100 - exposure_ev`, linear scale `exp2(-ev100) / 1.2`.
//! - Exponential fog visibility at contrast `c` is `-ln(c) / density` (`None` at `density == 0`).
//! - Exactly one environment energy source is selected per camera via [`EnvironmentEnergySource`].

pub mod art_direction;
pub mod atmosphere;
mod bloom;
mod stock;
pub use bloom::BloomPlan;
#[cfg(feature = "render")]
pub mod effects;
#[cfg(feature = "render")]
pub mod glass_material;
#[cfg(feature = "render")]
pub mod impact_lights;
#[cfg(feature = "render")]
pub mod interiors;
#[cfg(feature = "render")]
pub mod layers;
pub mod materials;
#[cfg(feature = "render")]
pub mod post;
#[cfg(feature = "render")]
pub mod render;
#[cfg(feature = "render")]
pub mod water_material;
#[cfg(feature = "render")]
pub mod wet_material;

pub use art_direction::{
    ART_DIRECTION_SCHEMA_VERSION, ArtDirectionAreaClass, ArtDirectionAreaMasks,
    ArtDirectionAtmosphere, ArtDirectionAtmosphereLayer, ArtDirectionAtmosphereSample,
    ArtDirectionBand, ArtDirectionBandId, ArtDirectionColorSpace, ArtDirectionContact,
    ArtDirectionContract, ArtDirectionMaterialSpec, ArtDirectionMediaKind,
    ArtDirectionMipSemantics, ArtDirectionMoisture, ArtDirectionSurfaceSample,
    ArtDirectionSurfaceState, area_mask_at, evaluate_atmosphere_segment,
    evaluate_contact_visibility, evaluate_surface_response, linear_luminance,
    read_art_direction_contract, serialize_art_direction_contract, srgb_to_linear,
    validate_art_direction_contract,
};
pub use atmosphere::{
    ASHFOX_ATMOSPHERE_WGSL, SkyParams, SkyTable, eval_physical_sky, eval_sky_sphere, eval_sun_disc,
    sun_od_trans_at,
};
#[cfg(feature = "render")]
pub use glass_material::{
    AshfoxGlassExtension, AshfoxGlassMaterial, AshfoxGlassParams, GLASS_EXT_SHADER_HANDLE,
};
pub use materials::{
    BrdfSample, GLASS_IOR, GLASS_PANE_ALPHA, GLASS_ROUGHNESS, GLASS_SHADER_WGSL,
    ResolvedPhysicalMaterial, WATER_IOR, WATER_SHADER_WGSL, WET_SHADER_WGSL,
    bevy_reflectance_from_ior, crevice_dirt, crevice_factor, crevice_water, dielectric_f0_from_ior,
    evaluate_brdf_angles, micro_shadow, resolve_physical_material, schlick_fresnel,
    specular_occlusion,
};
#[cfg(feature = "render")]
pub use water_material::{
    AshfoxWaterExtension, AshfoxWaterMaterial, AshfoxWaterParams, WATER_EXT_SHADER_HANDLE,
};
#[cfg(feature = "render")]
pub use wet_material::{
    ASHFOX_SHELTER_TAG, AshfoxWetExtension, AshfoxWetMaterial, AshfoxWetParams, AshfoxWetnessState,
    WET_EXT_SHADER_HANDLE,
};

use ashfox_bevy_foundation::{AssetKey, configure_ashfox_sets};
use bevy::app::{App, Plugin};
use bevy::ecs::component::Component;
use bevy::ecs::resource::Resource;
use bevy::math::{DVec3, Vec3, Vec4};
use bevy::platform::collections::HashMap;
use serde::Deserialize;
use std::sync::Arc;
use thiserror::Error;

/// Reference contrast threshold (5% transmittance) for exponential fog visibility distance.
pub const FOG_VISIBILITY_CONTRAST: f32 = 0.05;
/// Earth inner planet radius in meters matching `bevy::light::Atmosphere::earth`.
pub const EARTH_INNER_RADIUS_M: f32 = 6_360_000.0;
/// Earth outer atmosphere radius in meters matching `bevy::light::Atmosphere::earth`.
pub const EARTH_OUTER_RADIUS_M: f32 = 6_460_000.0;
/// Default Earth ground albedo matching `bevy::light::Atmosphere::earth`.
pub const EARTH_GROUND_ALBEDO: Vec3 = Vec3::splat(0.3);

const MOON_ELEVATION: f64 = 24.0;
const MOON_SPECTRUM: [f32; 3] = [0.76, 0.84, 1.0];
const HEMI_SKY_BOUNCE_MIX: f32 = 0.45;
const DAY_AMBIENT_CHROMATICITY_MIX: f32 = 0.55;
const RAYLEIGH_SKY_CHROMATICITY: [f32; 3] = [0.7333, 1.0104, 1.6819];
const FALLBACK_AMBIENT_RGB: [f64; 3] = [0.88, 0.91, 0.96];
const SUN_WARM_HEX: &str = "#ffba73";
const SUN_WARM_MIX: f64 = 0.08;
const SUN_NIGHT_HEX: &str = "#bcc4d0";
const FOG_HORIZON_MIX: f64 = 0.32;
const FALLBACK_SKY_HEX: &str = "#3560a3";
const FALLBACK_HORIZON_HEX: &str = "#d8e2ec";

/// Canonical shared AgX WGSL source matching `packages/library/sdk/shader-core/post.core.glsl`.
pub const ASHFOX_AGX_WGSL: &str = include_str!("agx.wgsl");

/// Canonical Ashfox AgX display transform in linear Rec.709 / sRGB.
///
/// Matches `ashfoxPostAgxLinear` in `shader-core/post.core.glsl` and `ashfox_agx_linear` in
/// `agx.wgsl`: inset, `[-12.47393, 4.026069]` EV log2 encoding (middle gray `0.18` -> `0.606061`),
/// 6th-order default contrast polynomial, outset, and `pow(max(c, 0.0), 2.2)` display-linear output.
pub fn agx_linear(color_linear: [f32; 3], exposure_mul: f32) -> [f32; 3] {
    let c = color_linear.map(|v| (v * exposure_mul).max(0.0));
    let inset = [
        0.842_479_06_f32 * c[0] + 0.078_433_6 * c[1] + 0.079_223_75 * c[2],
        0.042_328_24 * c[0] + 0.878_468_6 * c[1] + 0.079_166_13 * c[2],
        0.042_375_655 * c[0] + 0.078_433_6 * c[1] + 0.879_143 * c[2],
    ];
    let log_c = inset.map(|v| ((v.max(1e-10).log2() + 12.473_93) / 16.5).clamp(0.0, 1.0));
    let s = log_c.map(|x| {
        let x2 = x * x;
        let x4 = x2 * x2;
        15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x
            - 0.00232
    });
    let outset = [
        1.196_879 * s[0] - 0.098_020_88 * s[1] - 0.099_029_74 * s[2],
        -0.052_896_85 * s[0] + 1.151_903_1 * s[1] - 0.098_961_18 * s[2],
        -0.052_971_635 * s[0] - 0.098_043_45 * s[1] + 1.151_073_7 * s[2],
    ];
    outset.map(|v| v.max(0.0).powf(2.2).clamp(0.0, 1.0))
}
const CLEAR_DAY_SOLAR_SPECTRUM: [f64; 3] = [1.118, 0.985, 0.799];
const MIN_EXPOSURE_EV: f64 = -126.0;
const MAX_EXPOSURE_EV: f64 = 127.0;

/// Fail-closed validation error produced when parsing or planning world look parameters.
#[derive(Debug, Error)]
pub enum LookError {
    /// A standalone source has no usable bounds for its required room.
    #[error("light '{0}' requires a valid enclosure to resolve its room")]
    UnresolvedRoom(String),
    /// A light cannot be represented in rendering precision.
    #[error("light '{0}' has non-finite rendering parameters")]
    NonFiniteLight(String),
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
    /// Stage identifier did not match a declared key.
    #[error("unknown diurnal stage '{0}'")]
    UnknownStage(String),
    /// JSON field violated a non-empty or type requirement.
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
    /// `EnvironmentEnergySource::EnvironmentMap` lacked a required diffuse or specular cubemap.
    MissingEnvironmentMap {
        /// Instance asset key.
        key: AssetKey,
        /// Whether the diffuse map was absent.
        missing_diffuse: bool,
        /// Whether the specular map was absent.
        missing_specular: bool,
    },
    /// Water lacks an input, so it is not drawn.
    MissingWaterInput {
        /// Instance asset key.
        key: AssetKey,
        /// Whether a bound camera has no `DepthPrepass`.
        missing_depth: bool,
        /// Whether a bound camera has no `ScreenSpaceTransmission`, or one with zero steps.
        missing_transmission: bool,
        /// Whether a water mesh names no `water[]` record of its world.
        missing_body: bool,
    },
    /// Authored field has no 1:1 native Bevy 0.20.1 `Atmosphere`/`DistanceFog` parameter.
    UnsupportedField {
        /// Canonical manifest field name.
        field: &'static str,
        /// Explanation of why it cannot be bound natively.
        detail: &'static str,
    },
}

/// Interpolation to the next key.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum TimeInterpolation {
    /// Sample both endpoints.
    Linear,
    /// Keep the opening values for the entire interval.
    Hold,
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
#[derive(Debug, Clone, PartialEq, Deserialize)]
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
    /// Optional saturation multiplier (`>= 0`).
    #[serde(default)]
    pub saturation: Option<f64>,
    /// Optional shadow fade (`>= 0`).
    #[serde(default)]
    pub shadow_fade: Option<f64>,
    /// Optional highlight fade (`>= 0`).
    #[serde(default)]
    pub highlight_fade: Option<f64>,
    /// Optional midtone contrast (`[0.5, 2]`).
    #[serde(default)]
    pub contrast: Option<f64>,
}

/// Lighting and adaptation at one of the authored clock anchors.
#[derive(Debug, Default, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StagePhotometry {
    /// Direct normal solar illuminance in lux.
    pub sun_lux: f64,
    /// Direct normal lunar illuminance in lux.
    pub moon_lux: f64,
    /// Mean luminance over the cosine-weighted hemisphere without discs.
    pub sky_cd_m2: f64,
    /// Reference EV100 without camera compensation.
    pub ev100: f64,
    /// Lower adaptation limit.
    pub min_ev100: f64,
    /// Upper adaptation limit.
    pub max_ev100: f64,
}

/// Closed `atmosphere` input matching `WorldAtmosphereWire` (`spec/lookWire.ts`).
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

/// Resolved key inside `worldState.timeStages[]`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookTimeStageInput {
    /// Stable authored identifier.
    pub stage: String,
    /// Width of this interval in seconds.
    pub duration_s: f64,
    /// Sampling towards the next key.
    pub interpolation: TimeInterpolation,
    /// Window and lamp intensity.
    pub emission: f64,
    /// Daytime actor activation.
    pub daylight: bool,
    /// Weather tint in linear RGB.
    pub weather_tint: [f64; 3],
    /// Particle tint in linear RGB.
    pub particle_tint: [f64; 3],
    /// Sun chromaticity.
    pub sun_key_rgb: [f64; 3],
    /// Diffuse sky bounce.
    pub sky_bounce_rgb: [f64; 3],
    /// Ground sRGB bytes.
    pub ground_bounce_rgb: [u8; 3],
    /// Photometric inputs of the key.
    pub photometry: StagePhotometry,
    /// `#RRGGBB` zenith color.
    pub sky_color: String,
    /// `#RRGGBB` horizon color.
    pub horizon_color: String,
    /// `#RRGGBB` fog color.
    pub fog_color: String,
    /// fog density override (`>= 0`).
    pub fog_density: f64,
    /// linear ambient RGB override.
    pub ambient_rgb: [f64; 3],
    /// sun azimuth override in degrees.
    pub sun_azimuth_deg: f64,
    /// sun elevation override in degrees.
    pub sun_elevation_deg: f64,
}

/// Authored local point light entry inside `worldState.nightLights` / `interiorLights`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LookLightInput {
    /// Stable light identifier.
    pub id: String,
    /// World-space light position `[x, y, z]` in meters.
    pub position: [f64; 3],
    /// `#RRGGBB` sRGB color.
    pub color: String,
    /// Luminous intensity in candela (`>= 0`).
    pub intensity: f64,
    /// Light cutoff radius in meters (`> 0`).
    pub radius: f64,
    /// Resolved pack appearance for an authored fixture.
    pub appearance: Option<ashfox_bevy_foundation::regional::LightAppearance>,
    /// Optional shadow-casting flag.
    #[serde(default)]
    pub shadow: Option<bool>,
    /// Optional flicker amplitude.
    #[serde(default)]
    pub flicker: Option<f64>,
    /// Optional enclosure bounds for interior lights.
    #[serde(default)]
    pub enclosure: Option<ashfox_bevy_foundation::regional::RegionalBox>,
    /// Stable room identifier within the placement.
    pub room: Option<String>,
    /// Optional source category (`poi`, `building`, etc.).
    #[serde(default)]
    pub source_kind: Option<String>,
}

/// A standalone source for a native point or a sealed enclosure.
#[derive(Debug, Clone, PartialEq)]
pub struct LookLightPlan {
    /// Stable light identifier.
    pub id: String,
    /// World-space position in meters.
    pub position: [f32; 3],
    /// Linear RGB chromaticity at unit Rec.709 luminance.
    pub color_linear: [f32; 3],
    /// Relative selection priority in the native point pool.
    pub weight: f64,
    /// Scheduled luminous flux in lumens for Bevy point lights.
    pub intensity_lumens: f32,
    /// Cutoff range in meters.
    pub range_m: f32,
    /// Whether shadow casting is authored on this light.
    pub shadows_enabled: bool,
    /// Whether this light follows the outdoor schedule (street lamps, lanterns).
    pub outdoor: bool,
    /// World-space enclosure of a local source.
    pub enclosure: Option<ashfox_bevy_foundation::regional::RegionalBox>,
    /// Authored fraction of power that varies with time.
    pub flicker: f32,
}

/// Look-relevant subset of the regional scene's `worldState`.
#[derive(Debug, Clone, Default)]
pub struct LookWorldStateInput {
    /// Default diurnal stage when none is explicitly requested.
    pub default_stage: Option<String>,
    time_stages: Vec<LookTimeStageInput>,
    starts: Vec<f64>,
    offsets: HashMap<String, f64>,
    period: f64,
    /// Lowest metering bound of this timeline.
    pub min_ev100: f32,
    /// Authored outdoor night lights (`street_lamp`, `door_lantern`, etc.).
    pub night_lights: Vec<LookLightInput>,
    /// Authored interior point lights.
    pub interior_lights: Vec<LookLightInput>,
}

impl LookWorldStateInput {
    /// Ordered, validated timeline as delivered by the scene.
    pub fn time_stages(&self) -> &[LookTimeStageInput] {
        &self.time_stages
    }

    fn locate(&self, stage: &str, seconds: f64) -> Result<(usize, f64), LookError> {
        check_finite(seconds, "timeline seconds")?;
        let offset = self
            .offsets
            .get(stage)
            .ok_or_else(|| LookError::UnknownStage(stage.to_owned()))?;
        let t = (offset + seconds % self.period).rem_euclid(self.period);
        let i = self.starts.partition_point(|start| *start <= t) - 1;
        Ok((i, (t - self.starts[i]) / self.time_stages[i].duration_s))
    }
}

struct NativeSettings {
    lights: (usize, usize),
    #[cfg(feature = "render")]
    bloom_size: u32,
    #[cfg(feature = "render")]
    occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel,
    #[cfg(feature = "render")]
    reconstruction: bevy::anti_alias::smaa::SmaaPreset,
}
/// A group of native rendering settings.
#[derive(Debug, Clone, Copy, PartialEq, Default, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QualityLevel {
    /// Smallest budget.
    Mobile,
    /// Standard budget.
    #[default]
    Balanced,
    /// High detail.
    High,
    /// Largest budget.
    Ultra,
}

/// The pack-selected recipes and compiler diagnostics for this scene.
#[derive(Debug, Clone, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RenderQuality {
    /// Resolved name of the selected profile.
    pub name: String,
    /// Surface and light budget.
    pub look: QualityLevel,
    /// Screen pass budget.
    pub post: QualityLevel,
    /// Indirect lighting budget.
    pub gi: QualityLevel,
    /// Reconstruction budget.
    pub sampling: QualityLevel,
    /// Exposed linear bloom settings.
    pub bloom: BloomPlan,
    /// Art policy severity.
    pub policy: String,
    /// Source findings in deterministic order.
    pub warnings: Vec<String>,
}

impl Default for RenderQuality {
    fn default() -> Self {
        Self {
            name: "balanced".into(),
            look: QualityLevel::Balanced,
            post: QualityLevel::Balanced,
            gi: QualityLevel::Balanced,
            sampling: QualityLevel::Balanced,
            bloom: BloomPlan::default(),
            policy: "off".into(),
            warnings: Vec::new(),
        }
    }
}

/// Parsed look-relevant sections extracted from a regional scene file.
#[derive(Debug, Clone, Default)]
pub struct LookManifestSection {
    beds: BedSchedule,
    wind: f32,
    /// Resolved profile.
    pub quality: RenderQuality,
    /// Optional closed `atmosphere` record.
    pub atmosphere: Option<LookAtmosphereInput>,
    /// Optional canonical Color Script (`artDirection`) contract.
    pub art_direction: Option<ArtDirectionContract>,
    /// Optional `worldState` look overrides.
    pub world_state: LookWorldStateInput,
    /// Resolved `water[]` bodies in manifest order.
    pub water: Vec<AshfoxWaterBody>,
}

/// Authored optics of one `water[]` body: the value its water material takes as input.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AshfoxWaterBody {
    /// Resolved id of the source body.
    pub id: String,
    /// Resolved kind of the source body.
    pub kind: String,
    /// Resolved preset of the source body.
    pub preset: String,
    /// Material emission in linear RGB.
    pub emission: [f32; 3],
    /// Resolved extinctionPerMeter of the source body.
    pub extinction_per_meter: [f32; 3],
    /// Resolved shoreExtinctionPerMeter of the source body.
    pub shore_extinction_per_meter: [f32; 3],
    /// Resolved scatterAlbedo of the source body.
    pub scatter_albedo: [f32; 3],
    /// Resolved minSurfaceAlpha of the source body.
    pub min_surface_alpha: f32,
    /// Resolved ggxRoughness of the source body.
    pub ggx_roughness: f32,
    /// Resolved toksvigDistMeters of the source body.
    pub toksvig_dist_meters: f32,
    /// Resolved toksvigRoughnessGain of the source body.
    pub toksvig_roughness_gain: f32,
    /// Resolved refractionStrength of the source body.
    pub refraction_strength: f32,
    /// Resolved causticStrength of the source body.
    pub caustic_strength: f32,
    /// Resolved foamStyle of the source body.
    pub foam_style: String,
    /// Resolved foamStrength of the source body.
    pub foam_strength: f32,
    /// Resolved foamBandWidthM of the source body.
    pub foam_band_width_m: f32,
    /// Resolved foamPersistenceS of the source body.
    pub foam_persistence_s: f32,
    /// Resolved waveLengthM of the source body.
    pub wave_length_m: f32,
    /// Resolved waveAmplitudeM of the source body.
    pub wave_amplitude_m: f32,
    /// Resolved waveSteepness of the source body.
    pub wave_steepness: f32,
    /// Resolved rippleSlope of the source body.
    pub ripple_slope: f32,
    /// Resolved flowSpeedMps of the source body.
    pub flow_speed_mps: f32,
    /// Resolved clarity of the source body.
    pub clarity: f32,
    /// Resolved godRayStrength of the source body.
    pub god_ray_strength: f32,
    /// Resolved foamColor of the source body.
    pub foam_color: [f32; 3],
    /// Resolved waveClock of the source body.
    #[serde(default = "unit_wave_clock")]
    pub wave_clock: f32,
}

fn validate_water(water: &[AshfoxWaterBody]) -> Result<(), LookError> {
    let mut ids = std::collections::HashSet::new();
    if water.len() > 8 {
        return Err(LookError::InvalidType {
            field: "water",
            expected: "at most eight water profiles",
        });
    }
    for body in water {
        if body.id.trim().is_empty()
            || body.preset.trim().is_empty()
            || !ids.insert(&body.id)
            || !matches!(
                body.kind.as_str(),
                "river" | "stream" | "lake" | "pond" | "ocean" | "waterfall" | "fountain" | "canal"
            )
            || !matches!(
                body.foam_style.as_str(),
                "none" | "contact" | "surf" | "rapids"
            )
        {
            return Err(LookError::InvalidType {
                field: "water",
                expected: "unique water bodies with a known kind and foam style",
            });
        }
        for (rgb, field) in [
            (body.emission, "water.emission"),
            (body.extinction_per_meter, "water.extinctionPerMeter"),
            (
                body.shore_extinction_per_meter,
                "water.shoreExtinctionPerMeter",
            ),
            (body.scatter_albedo, "water.scatterAlbedo"),
            (body.foam_color, "water.foamColor"),
        ] {
            check_vec3_nonneg(rgb.map(f64::from), field)?;
        }
        for (value, field) in [
            (body.min_surface_alpha, "water.minSurfaceAlpha"),
            (body.ggx_roughness, "water.ggxRoughness"),
            (body.toksvig_dist_meters, "water.toksvigDistMeters"),
            (body.toksvig_roughness_gain, "water.toksvigRoughnessGain"),
            (body.refraction_strength, "water.refractionStrength"),
            (body.caustic_strength, "water.causticStrength"),
            (body.foam_strength, "water.foamStrength"),
            (body.foam_band_width_m, "water.foamBandWidthM"),
            (body.foam_persistence_s, "water.foamPersistenceS"),
            (body.wave_length_m, "water.waveLengthM"),
            (body.wave_amplitude_m, "water.waveAmplitudeM"),
            (body.wave_steepness, "water.waveSteepness"),
            (body.ripple_slope, "water.rippleSlope"),
            (body.flow_speed_mps, "water.flowSpeedMps"),
            (body.clarity, "water.clarity"),
            (body.god_ray_strength, "water.godRayStrength"),
            (body.wave_clock, "water.waveClock"),
        ] {
            check_nonneg(value.into(), field)?;
        }
        for value in [body.ggx_roughness, body.min_surface_alpha, body.clarity] {
            check_range(value.into(), 0., 1., "water")?;
        }
    }
    Ok(())
}

fn unit_wave_clock() -> f32 {
    1.0
}
type Profile = serde_json::Map<String, serde_json::Value>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RegionalLife {
    ambient_presets: HashMap<String, AmbientEffect>,
}

#[derive(Deserialize)]
struct AmbientEffect {
    stages: Option<Vec<String>>,
}

fn valid_stages(list: &Option<Vec<String>>, keys: &[LookTimeStageInput]) -> bool {
    list.as_ref().is_none_or(|ids| {
        !ids.is_empty()
            && ids.len() <= keys.len()
            && ids.iter().collect::<std::collections::HashSet<_>>().len() == ids.len()
            && ids.iter().all(|id| keys.iter().any(|k| k.stage == *id))
    })
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawWorldState {
    snow_material: Option<usize>,
    weather_presets: Option<Vec<Profile>>,
    life: Option<RegionalLife>,
    default_stage: Option<String>,
    #[serde(default)]
    time_stages: Vec<LookTimeStageInput>,
    #[serde(default)]
    night_lights: Vec<LookLightInput>,
    #[serde(default)]
    interior_lights: Vec<LookLightInput>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegionalView {
    name: String,
    camera: Profile,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegionalStart {
    position: [f64; 3],
    target: [f64; 3],
    camera: StartCamera,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RegionalSound {
    #[serde(rename = "acoustics")]
    _acoustics: ashfox_bevy_foundation::regional::acoustics::RoomProgram,
    rules: Vec<BedRule>,
    presets: std::collections::BTreeMap<String, BedPreset>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawWorldLook {
    quality: Option<RenderQuality>,
    id: Option<String>,
    sea_level: Option<f64>,
    previews: Option<Vec<RegionalView>>,
    start: Option<RegionalStart>,
    soundscape: Option<RegionalSound>,
    atmosphere: Option<LookAtmosphereInput>,
    #[serde(default)]
    art_direction: Option<ArtDirectionContract>,
    #[serde(default)]
    world_state: RawWorldState,
    water: Option<Vec<AshfoxWaterBody>>,
}

#[derive(Deserialize)]
struct BedPreset {
    layers: Vec<BedLayer>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BedLayer {
    sound: String,
    gain: f32,
    inner_radius: f32,
    outer_radius: f32,
    stages: Option<Vec<String>>,
    rain_coupling: f32,
    wind_coupling: f32,
    interval_s: Option<[f64; 2]>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BedRule {
    name: String,
    preset: String,
    gain_scale: f32,
    space: Option<String>,
    above_meters: Option<f64>,
    below_meters: Option<f64>,
    near_water_meters: Option<f64>,
    stages: Option<Vec<String>>,
    /// Rain-dependent gain, independently of the authored name.
    rain_bed: bool,
}

/// A sound layer active for the entire sampled time interval.
#[derive(Debug, Clone, PartialEq)]
pub struct ActiveBed {
    /// Identity shared across spatial rules for this preset layer.
    pub id: usize,
    /// Delivered sound asset.
    pub sound: String,
    /// Bounds for the delay after a one-shot. Loops omit them.
    pub interval_s: Option<[f64; 2]>,
    /// Distance to the closest audible surface.
    pub near_water_meters: Option<f64>,
    inside: Option<bool>,
    above: Option<f64>,
    below: Option<f64>,
    gain: f32,
    rain: bool,
    coupling: [f32; 2],
}
impl ActiveBed {
    /// Half-open interval containing the destination. Loops have one occurrence.
    pub fn occurrence(&self, seconds: f64) -> i64 {
        self.interval_s
            .map_or(0, |[lo, hi]| (seconds / ((lo + hi) * 0.5)).floor() as i64)
    }
    /// Evaluate spatial conditions and gain at the listener in world metres.
    pub fn gain(&self, eye_y: f64, inside: bool, water: f64, rain: f32, wind: f32) -> f32 {
        if self.inside.is_some_and(|v| v != inside)
            || self.above.is_some_and(|v| eye_y < v)
            || self.below.is_some_and(|v| eye_y >= v)
            || self.near_water_meters.is_some_and(|v| water > v)
        {
            return 0.;
        }
        let wet = if self.rain { rain } else { 1. };
        self.gain * wet * (1. + rain * self.coupling[0] + wind * self.coupling[1])
    }
}
type BedSchedule = HashMap<String, Arc<[Arc<ActiveBed>]>>;
impl RegionalSound {
    fn resolve(&self, keys: &[LookTimeStageInput], sea: f64) -> Result<BedSchedule, LookError> {
        let invalid = || LookError::InvalidType {
            field: "soundscape",
            expected: "bounded layers and declared time keys",
        };
        let mut index: HashMap<_, Vec<_>> =
            keys.iter().map(|k| (k.stage.clone(), Vec::new())).collect();
        let mut serial = 0;
        let mut slots = 0;
        let mut rules = HashMap::new();
        for rule in &self.rules {
            if !valid_stages(&rule.stages, keys)
                || rule.name.is_empty()
                || rule.gain_scale < 0.
                || !matches!(rule.space.as_deref(), None | Some("inside" | "outside"))
            {
                return Err(invalid());
            }
            rules
                .entry(&rule.preset)
                .or_insert_with(Vec::new)
                .push(rule);
        }
        for (name, preset) in &self.presets {
            if preset.layers.is_empty() || preset.layers.len() > 64 {
                return Err(invalid());
            }
            for layer in &preset.layers {
                let id = serial;
                serial += 1;
                if !valid_stages(&layer.stages, keys)
                    || layer.sound.is_empty()
                    || !(0. < layer.inner_radius && layer.inner_radius < layer.outer_radius)
                    || !(0.0..=1.).contains(&layer.gain)
                    || layer.interval_s.is_some_and(|[a, b]| a <= 0. || b <= a)
                    || layer.rain_coupling < 0.
                    || layer.wind_coupling < 0.
                {
                    return Err(invalid());
                }
                for rule in rules.get(name).into_iter().flatten() {
                    let bed = Arc::new(ActiveBed {
                        id,
                        sound: layer.sound.clone(),
                        interval_s: layer.interval_s,
                        inside: rule.space.as_ref().map(|s| s == "inside"),
                        above: rule.above_meters.map(|v| v + sea),
                        below: rule.below_meters.map(|v| v + sea),
                        near_water_meters: rule.near_water_meters,
                        gain: layer.gain * rule.gain_scale,
                        rain: rule.rain_bed,
                        coupling: [layer.rain_coupling, layer.wind_coupling],
                    });
                    for (stage, active) in &mut index {
                        if [&layer.stages, &rule.stages]
                            .into_iter()
                            .all(|s| s.as_ref().is_none_or(|ids| ids.contains(stage)))
                        {
                            slots += 1;
                            if slots > 65536 {
                                return Err(invalid());
                            }
                            active.push(bed.clone());
                        }
                    }
                }
            }
        }
        Ok(index.into_iter().map(|(k, v)| (k, v.into())).collect())
    }
}

impl RawWorldLook {
    fn validate_region(&self) -> Result<(), LookError> {
        let incomplete = || LookError::InvalidType {
            field: "regional scene",
            expected: "complete regional metadata",
        };
        let Self {
            quality: Some(_),
            id: Some(id),
            sea_level: Some(_),
            previews: Some(views),
            start: Some(start),
            soundscape: Some(sound),
            atmosphere: Some(_),
            water: Some(_),
            art_direction: Some(art),
            world_state: ws,
            ..
        } = self
        else {
            return Err(incomplete());
        };
        let (Some(weather), Some(life)) = (&ws.weather_presets, &ws.life) else {
            return Err(incomplete());
        };
        if id.trim().is_empty()
            || ws.snow_material.is_none_or(|i| i >= art.palette.len())
            || ws.default_stage.is_none()
            || ws.time_stages.is_empty()
            || start.position == start.target
            || views
                .iter()
                .any(|v| v.name.is_empty() || v.camera.is_empty())
            || weather.iter().any(|p| {
                p.get("preset")
                    .and_then(|v| v.as_str())
                    .is_none_or(str::is_empty)
            })
            || life
                .ambient_presets
                .iter()
                .any(|(id, effect)| id.is_empty() || !valid_stages(&effect.stages, &ws.time_stages))
            || sound
                .rules
                .iter()
                .any(|r| !sound.presets.contains_key(&r.preset))
        {
            return Err(incomplete());
        }
        Ok(())
    }
}

#[derive(Deserialize)]
struct StartCamera {
    exposure: Option<StartExposure>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartExposure {
    target_ev: f64,
}

impl LookManifestSection {
    /// Seek in cyclic seconds relative to an authored key. A jump visits its destination only.
    pub fn sample_time(&self, stage: &str, seconds: f64) -> Result<LookTimeStageInput, LookError> {
        let keys = &self.world_state.time_stages;
        let (i, fraction) = self.world_state.locate(stage, seconds)?;
        let mut start = keys[i].clone();
        if start.interpolation == TimeInterpolation::Hold || fraction == 0. || keys.len() == 1 {
            return Ok(start);
        }
        let end = &keys[(i + 1) % keys.len()];
        let lerp = |a: f64, b: f64| a + fraction * (b - a);
        let blend = |a: f64, b: f64| {
            if a > 0. && b > 0. {
                lerp(a.ln(), b.ln()).exp()
            } else {
                lerp(a, b)
            }
        };
        let (a, b) = (start.sun_azimuth_deg, end.sun_azimuth_deg);
        start.sun_azimuth_deg = a + fraction * ((b - a + 180.).rem_euclid(360.) - 180.);
        start.emission = lerp(start.emission, end.emission);
        let mix = |a: [f64; 3], b: [f64; 3]| [0, 1, 2].map(|n| lerp(a[n], b[n]));
        start.sun_key_rgb = mix(start.sun_key_rgb, end.sun_key_rgb);
        start.sky_bounce_rgb = mix(start.sky_bounce_rgb, end.sky_bounce_rgb);
        start.ground_bounce_rgb = mix(
            start.ground_bounce_rgb.map(f64::from),
            end.ground_bounce_rgb.map(f64::from),
        )
        .map(|n| n.round() as u8);
        start.weather_tint = mix(start.weather_tint, end.weather_tint);
        start.particle_tint = mix(start.particle_tint, end.particle_tint);
        start.ambient_rgb = mix(start.ambient_rgb, end.ambient_rgb);
        start.fog_density = lerp(start.fog_density, end.fog_density);
        for (color, next) in [
            (&mut start.sky_color, &end.sky_color),
            (&mut start.horizon_color, &end.horizon_color),
            (&mut start.fog_color, &end.fog_color),
        ] {
            let [r, g, b] = mix(
                parse_hex_srgb(color, "key")?.map(f64::from),
                parse_hex_srgb(next, "key")?.map(f64::from),
            )
            .map(|c| c.round() as u8);
            *color = format!("#{r:02x}{g:02x}{b:02x}");
        }
        let (lo, hi) = (start.sun_elevation_deg, end.sun_elevation_deg);
        let el = lerp(lo, hi);
        start.sun_elevation_deg = el;
        {
            let (x, y) = (start.photometry, end.photometry);
            let day = if lo > hi { x } else { y };
            let night = if lo > hi { y } else { x };
            let crosses = lo.min(hi) <= 0. && lo.max(hi) >= 0.;
            start.photometry = StagePhotometry {
                sun_lux: if crosses && lo.max(hi) > 0. {
                    day.sun_lux * materials::smoothstep(0., lo.max(hi), el)
                } else {
                    blend(x.sun_lux, y.sun_lux)
                },
                moon_lux: if crosses && lo.min(hi) < 0. {
                    night.moon_lux * materials::smoothstep(0., -lo.min(hi), -el)
                } else {
                    blend(x.moon_lux, y.moon_lux)
                },
                sky_cd_m2: blend(x.sky_cd_m2, y.sky_cd_m2),
                ev100: lerp(x.ev100, y.ev100),
                min_ev100: lerp(x.min_ev100, y.min_ev100),
                max_ev100: lerp(x.max_ev100, y.max_ev100),
            };
        }
        Ok(start)
    }

    /// Parses and validates `atmosphere`, `artDirection`, `worldState`, and `water` from
    /// Regional scene bytes.
    ///
    /// Regional metadata is checked before projecting a look.
    pub fn from_world_json(bytes: &[u8]) -> Result<Self, LookError> {
        Self::read(bytes, false)
    }

    /// Read the full envelope before a regional generation can become visible.
    pub fn from_regional_json(bytes: &[u8]) -> Result<Self, LookError> {
        Self::read(bytes, true)
    }

    fn read(bytes: &[u8], regional: bool) -> Result<Self, LookError> {
        let mut raw: RawWorldLook = serde_json::from_slice(bytes)?;
        if regional
            || raw.id.is_some()
            || raw.start.is_some()
            || raw.sea_level.is_some()
            || raw.soundscape.is_some()
            || raw.previews.is_some()
            || raw.world_state.life.is_some()
            || raw.world_state.weather_presets.is_some()
        {
            raw.validate_region()?;
        }
        if let Some(camera) = raw.start.and_then(|s| s.camera.exposure)
            && let Some(a) = &mut raw.atmosphere
        {
            a.exposure_ev = camera.target_ev;
        }
        let ws = raw.world_state;
        let mut section = Self {
            wind: ws
                .weather_presets
                .as_ref()
                .and_then(|presets| {
                    let speeds = || presets.iter().filter_map(|p| p.get("windSpeed")?.as_f64());
                    Some((speeds().next()? / speeds().fold(1., f64::max)) as f32)
                })
                .unwrap_or(0.),
            beds: BedSchedule::default(),
            water: raw.water.unwrap_or_default(),
            atmosphere: raw.atmosphere,
            art_direction: raw.art_direction,
            quality: raw.quality.unwrap_or_default(),
            world_state: LookWorldStateInput {
                default_stage: ws.default_stage,
                time_stages: ws.time_stages,
                night_lights: ws.night_lights,
                interior_lights: ws.interior_lights,
                min_ev100: f32::INFINITY,
                ..Default::default()
            },
        };
        section.validate()?;
        let clock = &mut section.world_state;
        for key in &clock.time_stages {
            clock.starts.push(clock.period);
            clock.offsets.insert(key.stage.clone(), clock.period);
            clock.period += key.duration_s;
            clock.min_ev100 = clock.min_ev100.min(key.photometry.min_ev100 as f32);
        }
        if let Some(sound) = raw.soundscape {
            section.beds = sound.resolve(&clock.time_stages, raw.sea_level.unwrap_or_default())?;
        }
        Ok(section)
    }

    /// Runs strict semantic validation across `atmosphere`, `art_direction`, `world_state`,
    /// and `water`.
    pub fn validate(&self) -> Result<(), LookError> {
        validate_water(&self.water)?;
        let quality = &self.quality;
        if quality.name.is_empty()
            || !matches!(quality.policy.as_str(), "off" | "warning" | "error")
            || quality.warnings.iter().any(String::is_empty)
        {
            return Err(LookError::InvalidType {
                field: "quality",
                expected: "named rendering profile with explicit policy severity",
            });
        }
        for value in [
            quality.bloom.onset,
            quality.bloom.knee,
            quality.bloom.energy,
        ] {
            check_range(f64::from(value), 0., 65504., "quality.bloom")?;
        }
        if let Some(ref contract) = self.art_direction {
            validate_art_direction_contract(contract)?;
        }
        if let Some(ref a) = self.atmosphere {
            if a.preset.trim().is_empty() {
                return Err(LookError::InvalidType {
                    field: "atmosphere.preset",
                    expected: "a non-empty string",
                });
            }
            parse_hex_srgb(&a.fog_color, "atmosphere.fogColor")?;
            check_vec3_nonneg(a.sun_key_rgb, "atmosphere.sunKeyRgb")?;
            check_vec3_nonneg(a.sky_bounce_rgb, "atmosphere.skyBounceRgb")?;
            check_range(
                a.exposure_ev,
                MIN_EXPOSURE_EV,
                MAX_EXPOSURE_EV,
                "atmosphere.exposureEv",
            )?;
            let (c, m, w) = (&a.clouds, a.valley_mist.as_ref(), a.weather.as_ref());
            for (v, f) in [
                (a.sun_elevation_deg, "atmosphere.sunElevationDeg"),
                (a.sun_azimuth_deg, "atmosphere.sunAzimuthDeg"),
                (c.altitude, "atmosphere.clouds.altitude"),
                (a.alpenglow, "atmosphere.alpenglow"),
                (a.mie_halo, "atmosphere.mieHalo"),
            ] {
                check_finite(v, f)?;
            }
            for (v, f) in [
                (Some(a.fog_density), "atmosphere.fogDensity"),
                (Some(a.fog_height_falloff), "atmosphere.fogHeightFalloff"),
                (Some(a.night_emissive_gain), "atmosphere.nightEmissiveGain"),
                (c.density, "atmosphere.clouds.density"),
                (c.contrast, "atmosphere.clouds.contrast"),
                (w.map(|w| w.ripple_rate), "atmosphere.weather.rippleRate"),
            ] {
                if let Some(x) = v {
                    check_nonneg(x, f)?;
                }
            }
            check_range(c.coverage, 0.0, 1.0, "atmosphere.clouds.coverage")?;
            if let Some(m) = m {
                check_finite(m.altitude, "atmosphere.valleyMist.altitude")?;
                check_range(m.density, 0.0, 1.0, "atmosphere.valleyMist.density")?;
            }
            if let Some(w) = w {
                for (v, f) in [
                    (w.rain, "atmosphere.weather.rain"),
                    (w.wetness, "atmosphere.weather.wetness"),
                    (w.puddle_level, "atmosphere.weather.puddleLevel"),
                ] {
                    check_range(v, 0.0, 1.0, f)?;
                }
            }
            for (opt, min, max, f) in [
                (a.grade.saturation, 0.0, 2.0, "atmosphere.grade.saturation"),
                (a.grade.shadow_fade, 0.0, 1.0, "atmosphere.grade.shadowFade"),
                (
                    a.grade.highlight_fade,
                    0.0,
                    1.0,
                    "atmosphere.grade.highlightFade",
                ),
                (a.grade.contrast, 0.5, 2.0, "atmosphere.grade.contrast"),
            ] {
                if let Some(x) = opt {
                    check_range(x, min, max, f)?;
                }
            }
        }
        let keys = &self.world_state.time_stages;
        if keys.len() > 256
            || self
                .world_state
                .default_stage
                .as_ref()
                .is_some_and(|id| !keys.iter().any(|k| k.stage == *id))
        {
            return Err(LookError::InvalidType {
                field: "timeline",
                expected: "a declared anchor and at most 256 keys",
            });
        }
        let mut ids = std::collections::HashSet::new();
        for s in keys {
            if s.stage.is_empty()
                || s.stage == "final"
                || !s.stage.bytes().enumerate().all(|(i, c)| {
                    c == b'_' || c.is_ascii_alphabetic() || i > 0 && c.is_ascii_digit()
                })
                || !ids.insert(&s.stage)
            {
                return Err(LookError::UnknownStage(s.stage.clone()));
            }
            check_range(s.duration_s, 0.001, 86400000., "durationS")?;
            check_range(s.emission, 0., 1., "emission")?;
            for v in [
                s.sun_key_rgb,
                s.sky_bounce_rgb,
                s.particle_tint,
                s.weather_tint,
            ] {
                check_vec3_nonneg(v, "stage tint")?;
            }
            let p = s.photometry;
            check_vec3_nonneg([p.sun_lux, p.moon_lux, p.sky_cd_m2], "stage.photometry")?;
            check_range(p.min_ev100, -8., 18., "photometry.minEv100")?;
            check_range(p.max_ev100, p.min_ev100, 18., "photometry.maxEv100")?;
            check_range(p.ev100, p.min_ev100, p.max_ev100, "photometry.ev100")?;
            for (opt, f) in [
                (&s.sky_color, "worldState.timeStages.skyColor"),
                (&s.horizon_color, "worldState.timeStages.horizonColor"),
                (&s.fog_color, "worldState.timeStages.fogColor"),
            ] {
                parse_hex_srgb(opt, f)?;
            }
            check_vec3_nonneg(s.ambient_rgb, "worldState.timeStages.ambientRgb")?;
            check_nonneg(s.fog_density, "worldState.timeStages.fogDensity")?;
            check_range(
                s.sun_azimuth_deg,
                0.,
                360.,
                "worldState.timeStages.sunAzimuthDeg",
            )?;
            check_range(
                s.sun_elevation_deg,
                -90.,
                90.,
                "worldState.timeStages.sunElevationDeg",
            )?;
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

/// Neutral display-linear film grade matching `spec/post.ts: DEFAULT_POST_FILM_GRADE`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GradePlan {
    /// Display chroma multiplier in `[0, 2]` (`1.0` neutral).
    pub saturation: f32,
    /// Low-luminance chroma fade toward charcoal in `[0, 1]` (`0.0` neutral).
    pub shadow_fade: f32,
    /// Bright-shoulder chroma neutralization in `[0, 1]` (`0.0` neutral).
    pub highlight_fade: f32,
    /// Black- and white-preserving midtone contrast in `[0.5, 2]` (`1.0` neutral).
    pub contrast: f32,
}

impl Default for GradePlan {
    fn default() -> Self {
        Self {
            saturation: 1.0,
            shadow_fade: 0.0,
            highlight_fade: 0.0,
            contrast: 1.0,
        }
    }
}

/// Applies the canonical display-linear film grade matching `shader-core/filmGrade.core.glsl`.
pub fn film_grade(color_linear: [f32; 3], grade: GradePlan) -> [f32; 3] {
    let mut c = color_linear.map(|v| v.max(0.0));
    let mut sat = grade.saturation.clamp(0.0, 2.0);
    let sh = grade.shadow_fade.clamp(0.0, 1.0);
    let hi = grade.highlight_fade.clamp(0.0, 1.0);
    let k = grade.contrast.clamp(0.5, 2.0);
    if sat == 1.0 && sh == 0.0 && hi == 0.0 && k == 1.0 {
        return c;
    }
    let mut lum = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    if k != 1.0 {
        let encoded = lum.min(1.0).sqrt();
        let mut t = 2.0 * encoded.min(1.0 - encoded);
        t = 0.5 * (t + (k - 1.0) * t * t * t * (t - 1.0));
        if encoded > 0.5 {
            t = 1.0 - t;
        }
        let toned = t * t;
        c = c.map(|v| v * (toned / lum.max(0.000001)));
        let peak = c[0].max(c[1]).max(c[2]);
        if peak > 1.0 {
            let w = (1.0 - toned) / (peak - toned);
            c = c.map(|v| toned + (v - toned) * w);
        }
        lum = toned;
    }
    let sm = |e0: f32, e1: f32, x: f32| {
        let t = ((x - e0) / (e1 - e0)).clamp(0.0, 1.0);
        t * t * (3.0 - 2.0 * t)
    };
    sat *= 1.0 + ((1.0 - sh * 0.85) - 1.0) * (1.0 - sm(0.015, 0.20, lum));
    sat *= 1.0 + ((1.0 - hi * 0.78) - 1.0) * sm(0.50, 0.94, lum);
    c.map(|v| (lum + (v - lum) * sat).max(0.0).clamp(0.0, 1.0))
}

/// Native tonemapping mode bound onto Ashfox cameras.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TonemappingPlan {
    /// Canonical Ashfox AgX display transform (`agx.wgsl`, matching `post.core.glsl`).
    AgX,
}

/// Validated directional sun/moon lighting parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SunLightPlan {
    /// Unit vector pointing toward the light source (`+Y` up, glTF/Bevy axes).
    pub direction_to_sun: DVec3,
    /// Unit vector along which light rays travel (`-direction_to_sun`).
    pub light_forward: DVec3,
    /// Linear RGB chromaticity normalized to unit luminance (or `[0, 0, 0]` for explicit zero).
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

const VALLEY_MIST_EXTINCTION_SCALE: f64 = 0.0005;
const CLEAR_DAY_REF_ELEVATION_DEG: f64 = 48.0;

/// Result of evaluating the shared height-dependent aerial fog function.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AerialFogSample {
    /// Integrated optical depth starting at the configured clear distance.
    pub optical_depth: f32,
    /// Remaining transmittance (`1.0 - alpha`).
    pub transmittance: f32,
    /// Clamped fog blend factor in `[0.0, 0.96]`.
    pub alpha: f32,
}

/// Closed-form exponential height-fog optical depth matching `aerial.core.glsl` and `lookAtmosphere.ts`.
pub fn height_fog_optical_depth(
    dist: f32,
    cam_y: f32,
    world_y: f32,
    ref_y: f32,
    density: f32,
    height_falloff: f32,
) -> f32 {
    let (d, rho) = (dist.max(0.0), density.max(0.0));
    if d <= 0.0 || rho <= 0.0 {
        return 0.0;
    }
    let lo = cam_y.min(world_y) - ref_y;
    let hi = cam_y.max(world_y) - ref_y;
    if hi <= 0.0 {
        return rho * d;
    }
    let k = height_falloff.max(0.0);
    let below = if lo < 0.0 { -lo / (hi - lo) } else { 0.0 };
    let h0 = lo.max(0.0);
    let x = k * (hi - h0);
    let h_term = if x > 0.001 {
        (1.0 - (-x).exp()) / x
    } else {
        1.0 - 0.5 * x + x * x * 0.1666667
    };
    rho * d * (below + (1.0 - below) * (-k * h0).exp() * h_term)
}

/// Evaluates height-dependent aerial fog starting at the configured clear distance, matching `aerial.core.glsl`.
#[allow(clippy::too_many_arguments)]
pub fn eval_aerial_fog(
    clear_air_m: f32,
    dist: f32,
    cam_y: f32,
    world_y: f32,
    ref_y: f32,
    density: f32,
    height_falloff: f32,
    mist_altitude: f32,
    mist_density: f32,
) -> AerialFogSample {
    if dist <= clear_air_m {
        return AerialFogSample {
            optical_depth: 0.0,
            transmittance: 1.0,
            alpha: 0.0,
        };
    }
    let y0 = cam_y + (world_y - cam_y) * (clear_air_m / dist);
    let seg_dist = dist - clear_air_m;
    let od = height_fog_optical_depth(seg_dist, y0, world_y, ref_y, density, height_falloff)
        + height_fog_optical_depth(
            seg_dist,
            y0,
            world_y,
            mist_altitude,
            mist_density,
            (height_falloff * 3.0).max(0.04),
        );
    if od <= 0.0 {
        return AerialFogSample {
            optical_depth: 0.0,
            transmittance: 1.0,
            alpha: 0.0,
        };
    }
    let alpha = (1.0 - (-od).exp()).clamp(0.0, 0.96);
    AerialFogSample {
        optical_depth: od,
        transmittance: 1.0 - alpha,
        alpha,
    }
}

/// Validated distance and height-dependent aerial fog parameters.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FogPlan {
    /// Distance in metres before extinction begins.
    pub clear_air_m: f32,
    /// Linear RGB fog color.
    pub color_linear: [f32; 3],
    /// Exponential fog density in `m⁻¹` (preserves explicit `0.0`).
    pub density: f32,
    /// Vertical height falloff in `m⁻¹` (preserves explicit `0.0`).
    pub height_falloff: f32,
    /// Valley mist base altitude in meters.
    pub mist_altitude: f32,
    /// Valley mist extinction density in `m⁻¹`.
    pub mist_density: f32,
    /// Distance in meters at 5% transmittance (`None` when `density == 0.0`).
    pub visibility_m_5pct: Option<f32>,
    /// Whether fog is active (`density > 0.0 || mist_density > 0.0`).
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
    /// Adaptation interval after camera compensation.
    pub limits: [f32; 2],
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
    /// Normalized emission schedule in `[0, 1]` matching `worldAtmoMath.ts: emissionLevel`.
    pub emission_level: f32,
}

struct RoomSurfaces {
    area: f32,
    floor: f32,
    enclosure: f32,
}

impl RoomSurfaces {
    const WALL_REFLECTANCE: f32 = 0.45;

    fn reflectance(&self) -> f32 {
        (Self::WALL_REFLECTANCE * self.enclosure.max(0.) + 0.30 * self.floor.max(0.)) / self.area
    }

    fn new(size: Vec3) -> Self {
        let area = 2. * (size.x * size.y + size.z * (size.x + size.y));
        let floor = size.x * size.z;
        Self {
            area,
            floor,
            enclosure: area - floor,
        }
    }

    // Openings let flux escape. Sum repeated diffuse returns using
    // plaster walls/ceilings and a timber floor.
    fn diffuse(&self, flux: Vec3) -> (f32, f32) {
        let gain = (1. - self.reflectance()).recip();
        (gain, linear_rgb_to_luma(flux.to_array()) * gain / self.area)
    }
}

#[derive(Debug, Clone, PartialEq)]
struct SealedRoom {
    min: Vec3,
    max: Vec3,
    gain: f32,
    illuminance: f32,
    lamps: Vec<Vec4>,
}

fn sealed_rooms(lights: &[LookLightPlan]) -> Result<Vec<SealedRoom>, LookError> {
    use std::f32::consts::PI;
    let power =
        |l: &LookLightPlan| Vec3::from_array(l.color_linear) * (l.intensity_lumens / (4. * PI));
    for lamp in lights {
        if !Vec3::from_array(lamp.position).is_finite()
            || !lamp.range_m.is_finite()
            || !lamp.intensity_lumens.is_finite()
            || !power(lamp).is_finite()
            || !lamp.flicker.is_finite()
        {
            return Err(LookError::NonFiniteLight(lamp.id.clone()));
        }
    }
    let mut rooms = Vec::new();
    for (index, lamp) in lights.iter().enumerate() {
        let Some(b) = lamp.enclosure else { continue };
        if lights[..index].iter().any(|l| l.enclosure == Some(b)) {
            continue;
        }
        let [min, max] = [b.min, b.max].map(|v| Vec3::from_array(v.map(|x| x as f32)));
        let surfaces = RoomSurfaces::new(max - min);
        if !min.is_finite()
            || !max.is_finite()
            || !min.cmplt(max).all()
            || !surfaces.area.is_finite()
            || surfaces.area <= 0.
        {
            return Err(LookError::UnresolvedRoom(lamp.id.clone()));
        }
        // Keep the receiver even when every lamp is switched off.
        let mut flux = Vec3::ZERO;
        let mut lamps = Vec::new();
        let (mut gain, mut illuminance) = surfaces.diffuse(flux);
        for l in lights[index..].iter().filter(|l| l.enclosure == Some(b)) {
            if l.intensity_lumens > 0. && l.range_m > 0. {
                let power = power(l);
                flux += power * (4. * PI);
                lamps.extend([
                    Vec3::from_array(l.position).extend(l.range_m),
                    power.extend(l.flicker),
                ]);
                (gain, illuminance) = surfaces.diffuse(flux);
            }
            if !illuminance.is_finite() || illuminance < 0. {
                return Err(LookError::UnresolvedRoom(l.id.clone()));
            }
        }
        rooms.push(SealedRoom {
            min,
            max,
            gain,
            illuminance,
            lamps,
        });
    }
    Ok(rooms)
}

/// Complete validated, renderer-free parameter plan produced from an Ashfox world manifest.
#[derive(Debug, Clone, PartialEq)]
pub struct AshfoxLookPlan {
    /// Seconds from the first key, retaining the cycle for one-shot occurrences.
    pub seconds: f64,
    /// Relative wind of the selected weather profile.
    pub wind: f32,
    /// Resolved ambient layers indexed at scene load.
    pub beds: Arc<[Arc<ActiveBed>]>,
    /// Authored initial surface weather, before a runtime override.
    pub weather: Option<LookWeatherInput>,
    /// Typed world asset identity.
    pub source_key: AssetKey,
    /// Monotonic revision assigned when inserted or updated in [`AshfoxLookRegistry`].
    pub revision: u64,
    /// Active diurnal stage.
    pub stage: String,
    /// Whether daytime schedules run in this interval.
    pub daylight: bool,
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
    /// Resolved pack quality and diagnostics.
    pub quality: RenderQuality,
    /// Display-linear film grade parameters applied after AgX.
    pub grade: GradePlan,
    /// Canonical physical sky parameters shared by background, aerial fog, and IBL cubemaps.
    pub sky: SkyParams,
    /// [`eval_physical_sky`] toward the horizon and the zenith, for wet surface films.
    /// Water and glass sample the native environment map. Integrated once when the plan is resolved, because materials read it every frame.
    pub sky_reflection: [[f32; 3]; 2],
    /// Resolved local point lights for the active stage schedule.
    pub lights: Vec<LookLightPlan>,
    /// Active point-light budget from `STOCK_QUALITY` (`spec/quality.ts`).
    pub max_point_lights: usize,
    /// Shadow-casting point-light budget from `STOCK_QUALITY` (`spec/quality.ts`).
    pub shadowed_point_lights: usize,
    /// Camera tonemapping mode.
    pub tonemapping: TonemappingPlan,
    /// Authored water bodies, indexed by the `bodyIndex` of their water materials.
    pub water: Vec<AshfoxWaterBody>,
    /// Non-fatal diagnostics recorded during planning.
    pub diagnostics: Vec<LookDiagnostic>,
}

/// Registry of active [`AshfoxLookPlan`] values keyed by [`AssetKey`].
#[derive(Resource, Default)]
pub struct AshfoxLookRegistry {
    next_revision: u64,
    plans: HashMap<AssetKey, (AshfoxLookPlan, Vec<SealedRoom>)>,
}

impl AshfoxLookRegistry {
    /// Inserts or updates a plan, bumping its monotonic revision for change-only binding.
    /// Invalid lights leave the registered plan and revision unchanged.
    pub fn set(&mut self, mut plan: AshfoxLookPlan) -> Result<u64, LookError> {
        validate_water(&plan.water)?;
        let rooms = sealed_rooms(&plan.lights)?;
        self.next_revision = self.next_revision.wrapping_add(1).max(1);
        plan.revision = self.next_revision;
        self.plans.insert(plan.source_key.clone(), (plan, rooms));
        Ok(self.next_revision)
    }

    /// Returns the active plan for `key`, if registered.
    pub fn get(&self, key: &AssetKey) -> Option<&AshfoxLookPlan> {
        self.plans.get(key).map(|(plan, _)| plan)
    }

    /// Iterates over all active registered look plans.
    pub fn values(&self) -> impl Iterator<Item = &AshfoxLookPlan> {
        self.plans.values().map(|(plan, _)| plan)
    }

    /// Removes a plan for `key`, returning it if present.
    pub fn remove(&mut self, key: &AssetKey) -> Option<AshfoxLookPlan> {
        self.plans.remove(key).map(|(plan, _)| plan)
    }
}

/// Instance component binding an entity to a registered look plan by typed [`AssetKey`].
#[derive(Component, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxLookBinding {
    /// Typed world asset identity.
    pub key: AssetKey,
    /// Active diurnal stage.
    pub stage: String,
}

/// Registers Ashfox look planning in `AshfoxSet::LookBind` (and native render binding under
/// feature `render`).
#[derive(Default)]
pub struct AshfoxLookPlugin {
    /// Whether `render` should manage `GlobalAmbientLight::NONE` when active.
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

    fn finish(&self, app: &mut App) {
        #[cfg(feature = "render")]
        {
            render::finish_render_plugin(app);
            post::finish_post_plugin(app);
        }
        let _ = app;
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
    let b = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).expect("validated ASCII hex digits");
    Ok([b(1), b(3), b(5)])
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
    rgb.map(srgb_byte_to_linear)
}

/// Computes Rec.709 relative luminance of a linear RGB triple.
pub fn linear_rgb_to_luma(rgb: [f32; 3]) -> f32 {
    0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]
}

/// Maps `(azimuth_deg, elevation_deg)` to a unit vector pointing toward the sun in Y-up axes.
pub fn sun_direction_from_angles(azimuth_deg: f64, elevation_deg: f64) -> DVec3 {
    let (az, el) = (azimuth_deg.to_radians(), elevation_deg.to_radians());
    DVec3::new(az.sin() * el.cos(), el.sin(), az.cos() * el.cos()).normalize_or(DVec3::Y)
}

/// Linear Rec.709 chromaticity at unit luminance, independent of candela.
pub fn lamp_chromaticity(rgb: [f32; 3]) -> [f32; 3] {
    let y = linear_rgb_to_luma(rgb);
    if y > 0. { rgb.map(|c| c / y) } else { [0.; 3] }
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

/// Canonical `WORLD_ATMO_TUNING` defaults (`packages/library/sdk/spec/atmo.ts`).
struct LookInputs<'a> {
    light: StagePhotometry,
    preset: String,
    sun_az: f64,
    sun_el: f64,
    sun_key_rgb: [f64; 3],
    sky_bounce_rgb: [f64; 3],
    ground_bounce_rgb: [u8; 3],
    fog_color: &'a str,
    fog_density: f64,
    fog_height_falloff: f64,
    valley_mist_altitude: f64,
    valley_mist_density: f64,
    rain: f64,
    cloud_coverage: f64,
    cloud_altitude: f64,
    cloud_density: f64,
    cloud_contrast: f64,
    alpenglow: f64,
    mie_halo: f64,
    exposure_ev: f64,
    grade: GradePlan,
    block_light_rgb: [u8; 3],
    night_emissive_gain: f64,
}

impl Default for LookInputs<'static> {
    fn default() -> Self {
        Self {
            light: StagePhotometry::default(),
            preset: "default".to_owned(),
            sun_az: 210.0,
            sun_el: 52.0,
            sun_key_rgb: [1.0, 1.01, 1.04],
            sky_bounce_rgb: [0.36, 0.4, 0.46],
            ground_bounce_rgb: [125, 128, 120],
            fog_color: "#d8e2ec",
            fog_density: 0.00013,
            fog_height_falloff: 0.01,
            valley_mist_altitude: 0.0,
            valley_mist_density: 0.0,
            rain: 0.0,
            cloud_coverage: 0.32,
            cloud_altitude: 220.0,
            cloud_density: 1.0,
            cloud_contrast: 1.0,
            alpenglow: 0.04,
            mie_halo: 0.36,
            exposure_ev: 0.0,
            grade: GradePlan::default(),
            block_light_rgb: [255, 194, 122],
            night_emissive_gain: 1.0,
        }
    }
}

impl<'a> LookInputs<'a> {
    fn from_atmo(a: &'a LookAtmosphereInput, light: StagePhotometry) -> Self {
        Self {
            light,
            preset: a.preset.clone(),
            sun_az: a.sun_azimuth_deg,
            sun_el: a.sun_elevation_deg,
            sun_key_rgb: a.sun_key_rgb,
            sky_bounce_rgb: a.sky_bounce_rgb,
            ground_bounce_rgb: a.ground_bounce_rgb,
            fog_color: &a.fog_color,
            fog_density: a.fog_density,
            fog_height_falloff: a.fog_height_falloff,
            valley_mist_altitude: a.valley_mist.as_ref().map_or(0.0, |m| m.altitude),
            valley_mist_density: a
                .valley_mist
                .as_ref()
                .map_or(0.0, |m| m.density.max(0.0) * VALLEY_MIST_EXTINCTION_SCALE),
            rain: a.weather.as_ref().map_or(0.0, |w| w.rain),
            cloud_coverage: a.clouds.coverage,
            cloud_altitude: a.clouds.altitude,
            cloud_density: a.clouds.density.unwrap_or(1.0),
            cloud_contrast: a.clouds.contrast.unwrap_or(1.0),
            alpenglow: a.alpenglow,
            mie_halo: a.mie_halo,
            exposure_ev: a.exposure_ev,
            grade: GradePlan {
                saturation: a.grade.saturation.unwrap_or(1.0) as f32,
                shadow_fade: a.grade.shadow_fade.unwrap_or(0.0) as f32,
                highlight_fade: a.grade.highlight_fade.unwrap_or(0.0) as f32,
                contrast: a.grade.contrast.unwrap_or(1.0) as f32,
            },
            block_light_rgb: a.block_light_rgb,
            night_emissive_gain: a.night_emissive_gain,
        }
    }
}

/// Builds a validated [`AshfoxLookPlan`] from JSON bytes of a regional scene file.
pub fn plan_world_look_from_json(
    key: AssetKey,
    json_bytes: &[u8],
    stage: Option<&str>,
    env_source: EnvironmentEnergySource,
) -> Result<AshfoxLookPlan, LookError> {
    let section = LookManifestSection::from_world_json(json_bytes)?;
    plan_world_look(key, &section, stage, env_source)
}

/// Builds a validated [`AshfoxLookPlan`] from a parsed [`LookManifestSection`].
pub fn plan_world_look(
    key: AssetKey,
    section: &LookManifestSection,
    requested_stage: Option<&str>,
    env_source: EnvironmentEnergySource,
) -> Result<AshfoxLookPlan, LookError> {
    plan_world_time(key, section, requested_stage, 0., env_source)
}

/// Plan the destination directly, retaining the immutable authored anchors across seeks.
pub fn plan_world_time(
    key: AssetKey,
    section: &LookManifestSection,
    requested_stage: Option<&str>,
    seconds: f64,
    env_source: EnvironmentEnergySource,
) -> Result<AshfoxLookPlan, LookError> {
    let mut diagnostics = Vec::new();
    let requested = requested_stage
        .or(section.world_state.default_stage.as_deref())
        .or_else(|| {
            section
                .world_state
                .time_stages
                .first()
                .map(|k| k.stage.as_str())
        });
    let sample = requested
        .map(|id| section.sample_time(id, seconds))
        .transpose()?;
    let stage_override = sample.as_ref();
    let stage = stage_override.map_or("inspection", |s| s.stage.as_str());
    let inputs = match section.atmosphere {
        Some(ref a) => {
            #[cfg(not(feature = "render"))]
            record_unsupported_diagnostics(a, &mut diagnostics);
            LookInputs::from_atmo(a, stage_override.map(|k| k.photometry).unwrap_or_default())
        }
        None => {
            diagnostics.push(LookDiagnostic::MissingAtmosphereFallback);
            LookInputs::default()
        }
    };
    let plan = build_plan(
        key,
        stage,
        inputs,
        stage_override,
        section,
        env_source,
        diagnostics,
    )?;
    Ok(AshfoxLookPlan {
        seconds: seconds + requested.map_or(0., |id| section.world_state.offsets[id]),
        weather: section.atmosphere.as_ref().and_then(|a| a.weather.clone()),
        water: section.water.clone(),
        ..plan
    })
}

fn mix_linear_rgb(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let k = t.clamp(0.0, 1.0);
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * k)
}

fn normalize_by_luma(c: [f32; 3], weight: f32) -> [f32; 3] {
    if weight <= 0.0 {
        return c;
    }
    let l = linear_rgb_to_luma(c);
    if l > 1e-4 {
        let s = 1.0 + (1.0 / l - 1.0) * weight;
        c.map(|v| v * s)
    } else {
        c
    }
}

fn apply_ambient_chromaticity(
    target: [f32; 3],
    ambient_rgb: [f64; 3],
    default_rgb: [f64; 3],
    weight: f32,
) -> [f32; 3] {
    if weight <= 0.0 {
        return target;
    }
    let amb_l = 0.2126 * ambient_rgb[0] + 0.7152 * ambient_rgb[1] + 0.0722 * ambient_rgb[2];
    let def_l = 0.2126 * default_rgb[0] + 0.7152 * default_rgb[1] + 0.0722 * default_rgb[2];
    if !amb_l.is_finite() || !def_l.is_finite() || amb_l <= 1e-4 || def_l <= 1e-4 {
        return target;
    }
    let w = f64::from(weight);
    [0, 1, 2].map(|i| {
        let scale = 1.0
            + ((ambient_rgb[i] / amb_l).max(0.0) / (default_rgb[i] / def_l).max(1e-4) - 1.0) * w;
        target[i] * scale as f32
    })
}

fn build_plan(
    source_key: AssetKey,
    stage: &str,
    inputs: LookInputs<'_>,
    stage_override: Option<&LookTimeStageInput>,
    section: &LookManifestSection,
    env_source: EnvironmentEnergySource,
    diagnostics: Vec<LookDiagnostic>,
) -> Result<AshfoxLookPlan, LookError> {
    let world_state = &section.world_state;
    let (max_point_lights, shadowed_point_lights) = section.quality.look.settings().lights;
    let sun_az = stage_override
        .map(|s| s.sun_azimuth_deg)
        .unwrap_or(inputs.sun_az);
    let sun_el = stage_override
        .map(|s| s.sun_elevation_deg)
        .unwrap_or(inputs.sun_el);
    let horizon_hex = stage_override
        .map(|s| s.horizon_color.as_str())
        .unwrap_or(FALLBACK_HORIZON_HEX);
    let sky_hex = stage_override
        .map(|s| s.sky_color.as_str())
        .unwrap_or(FALLBACK_SKY_HEX);
    let fog_hex = stage_override
        .map(|s| s.fog_color.as_str())
        .unwrap_or(inputs.fog_color);
    let fog_density_raw = stage_override
        .map(|s| s.fog_density)
        .unwrap_or(inputs.fog_density);

    let daylight = ((sun_el + 6.0) / 24.0).clamp(0.0, 1.0);
    let light = inputs.light;
    let moon = materials::smoothstep(0., 6., -sun_el);
    let night_weight = 1. - materials::smoothstep(0., 6., sun_el);
    let sky_sun_dir = sun_direction_from_angles(sun_az, sun_el);
    let direction_to_sun = sun_direction_from_angles(sun_az, sun_el.max(MOON_ELEVATION * moon));
    let warmth = 1.0 - ((sun_el - 4.0) / 28.0).clamp(0.0, 1.0);
    let sun_key_rgb = stage_override.map_or(inputs.sun_key_rgb, |s| s.sun_key_rgb);
    let sky_bounce_rgb = stage_override.map_or(inputs.sky_bounce_rgb, |s| s.sky_bounce_rgb);
    let ground_bounce_rgb =
        stage_override.map_or(inputs.ground_bounce_rgb, |s| s.ground_bounce_rgb);
    let key_max = sun_key_rgb.into_iter().fold(0.0_f64, f64::max);
    let rain_haze = inputs.rain.clamp(0.0, 1.0);
    let overcast =
        materials::smoothstep(0.55, 1., inputs.cloud_coverage) * inputs.cloud_density.clamp(0., 1.);
    let sun_rain_scale = (1. - overcast) * (1. - 0.9 * rain_haze);
    let (beam_spectrum, illuminance_lux) = if key_max <= 0.0 {
        ([1.; 3], 0.) // A dark key leaves the authored diffuse sky independent.
    } else {
        let t = ((sun_el - 24.0) / (CLEAR_DAY_REF_ELEVATION_DEG - 24.0)).clamp(0.0, 1.0);
        let noon_weight = daylight * t * t * (3.0 - 2.0 * t);
        let mut s_rgb = [0, 1, 2]
            .map(|i| sun_key_rgb[i] * (1.0 + (CLEAR_DAY_SOLAR_SPECTRUM[i] - 1.0) * noon_weight));
        // Apply physical atmospheric reddening once for low sun angles (matching `worldAtmoMath.ts`).
        if sun_el < CLEAR_DAY_REF_ELEVATION_DEG && daylight > 0.0 {
            let el_rad = (sun_el.max(4.0) as f32).to_radians();
            let ref_rad = (CLEAR_DAY_REF_ELEVATION_DEG as f32).to_radians();
            let t_el = sun_od_trans_at(0.0, el_rad, inputs.mie_halo as f32);
            let t_ref = sun_od_trans_at(0.0, ref_rad, inputs.mie_halo as f32);
            for i in 0..3 {
                let ratio = f64::from(t_el[i] / t_ref[i].max(1e-4));
                s_rgb[i] *= 1.0 + (ratio - 1.0) * daylight;
            }
        }
        let spec_max = s_rgb.into_iter().fold(1e-4_f64, f64::max);
        let warm_lin = srgb_bytes_to_linear(parse_hex_srgb(SUN_WARM_HEX, "sunWarmHex")?);
        let night_hex_lin = srgb_bytes_to_linear(parse_hex_srgb(SUN_NIGHT_HEX, "sunNightHex")?);
        let mut col_lin = mix_linear_rgb(
            s_rgb.map(|c| (c / spec_max) as f32),
            warm_lin,
            (warmth * SUN_WARM_MIX) as f32,
        );
        if daylight < 1.0 {
            col_lin = mix_linear_rgb(night_hex_lin, col_lin, daylight as f32);
        }
        let direct = if sun_el < 0. {
            light.moon_lux
        } else if sun_el > 0. {
            light.sun_lux
        } else {
            0.
        };
        (
            normalize_by_luma(col_lin, 1.),
            (direct * sun_rain_scale) as f32,
        )
    };
    let linear_rgb = if sun_el < 0.0 {
        normalize_by_luma(
            [0, 1, 2].map(|i| sun_key_rgb[i] as f32 * MOON_SPECTRUM[i]),
            1.0,
        )
    } else {
        beam_spectrum
    };

    let fog_density = fog_density_raw as f32;
    let horizon_linear = srgb_bytes_to_linear(parse_hex_srgb(horizon_hex, "horizonColor")?);
    let zenith_linear = srgb_bytes_to_linear(parse_hex_srgb(sky_hex, "skyColor")?)
        .map(|c| c * atmosphere::sky_zenith_scale());
    let raw_fog_linear = srgb_bytes_to_linear(parse_hex_srgb(fog_hex, "fogColor")?);
    let fog_linear = mix_linear_rgb(raw_fog_linear, horizon_linear, FOG_HORIZON_MIX as f32);

    let sky_bounce_linear = sky_bounce_rgb.map(|c| c as f32);
    let ground_bounce_linear = srgb_bytes_to_linear(ground_bounce_rgb);
    let bounce_luma = f64::from(linear_rgb_to_luma(sky_bounce_linear));
    let sky_luminance = if bounce_luma > 0. {
        (light.sky_cd_m2 * (1. - 0.5 * rain_haze)) as f32
    } else {
        0.
    };
    let env_intensity = match env_source {
        EnvironmentEnergySource::EnvironmentMap {
            intensity_cd_m2: Some(explicit),
        } => explicit,
        _ => sky_luminance,
    };
    let ev100 = exposure_ev_to_ev100(inputs.exposure_ev, light.ev100 as f32);
    let emission_level = stage_override.map_or(0., |s| s.emission);
    let stage_gain = (emission_level * inputs.night_emissive_gain) as f32;

    let sky_ground_mix = (0.35 * (0.25 + 0.75 * daylight)) as f32;
    let sky_ground = mix_linear_rgb(
        lamp_chromaticity(fog_linear).map(|c| c * atmosphere::sky_ground_scale()),
        ground_bounce_linear,
        sky_ground_mix,
    );
    // Match `worldAtmo.ts: updateStageHemiAndSun` sky/ground colors and `worldAtmoMath.ts: hemiIntensity`.
    let ambient_rgb = stage_override
        .map(|s| s.ambient_rgb)
        .unwrap_or(FALLBACK_AMBIENT_RGB);
    let ambient_f32 = ambient_rgb.map(|c| c as f32);
    let sb_max = sky_bounce_linear.into_iter().fold(1e-4_f32, f32::max);
    let sky_bounce_norm = sky_bounce_linear.map(|c| c / sb_max);
    let rain_f32 = rain_haze as f32;
    let day_f32 = daylight as f32;
    let mut hemi_sky_linear = mix_linear_rgb(zenith_linear, sky_bounce_norm, HEMI_SKY_BOUNCE_MIX);
    hemi_sky_linear = mix_linear_rgb(
        hemi_sky_linear,
        RAYLEIGH_SKY_CHROMATICITY,
        day_f32 * (1.0 - rain_f32 * 0.85) * 0.72,
    );
    hemi_sky_linear = apply_ambient_chromaticity(
        hemi_sky_linear,
        ambient_rgb,
        FALLBACK_AMBIENT_RGB,
        day_f32 * (1.0 - rain_f32) * (1. - emission_level as f32) * DAY_AMBIENT_CHROMATICITY_MIX,
    );
    hemi_sky_linear = mix_linear_rgb(
        hemi_sky_linear,
        ambient_f32,
        day_f32 * rain_f32 * DAY_AMBIENT_CHROMATICITY_MIX,
    );
    hemi_sky_linear = normalize_by_luma(hemi_sky_linear, day_f32);

    let weight = night_weight as f32;
    hemi_sky_linear = mix_linear_rgb(
        hemi_sky_linear,
        normalize_by_luma(sky_bounce_linear, 1.),
        weight,
    );
    let hemi_intensity = std::f32::consts::PI * sky_luminance;
    let sky_rgb = |rgb| lamp_chromaticity(rgb).map(|c| c * sky_luminance);
    let mut sky = SkyParams {
        sun_dir: sky_sun_dir.as_vec3().to_array(),
        // The clear sky integrates its own optical depth.
        sun_color: [sky_luminance; 3],
        diffuse_mean: [0.; 3],
        direct_normal: linear_rgb.map(|c| c * illuminance_lux),
        zenith_linear: sky_rgb(zenith_linear),
        horizon_linear: sky_rgb(horizon_linear),
        haze_linear: sky_rgb(fog_linear),
        ground_linear: sky_ground.map(|c| c * sky_luminance),
        sky_bounce_linear,
        mie_halo: inputs.mie_halo as f32,
        alpenglow: inputs.alpenglow as f32,
        rain_haze: rain_f32,
        cloud_coverage: inputs.cloud_coverage as f32,
        cloud_density: inputs.cloud_density as f32,
        cloud_contrast: inputs.cloud_contrast as f32,
        cloud_altitude: inputs.cloud_altitude as f32,
        daylight: day_f32,
        hemi_sky_linear: lamp_chromaticity(hemi_sky_linear),
        hemi_intensity,
    };

    atmosphere::normalize_sky(&mut sky, sky_luminance);
    let emissive = EmissivePlan {
        block_light_linear: srgb_bytes_to_linear(inputs.block_light_rgb),
        night_emissive_gain: inputs.night_emissive_gain as f32,
        stage_gain,
        emission_level: emission_level as f32,
    };
    let mut lights = Vec::new();
    for (outdoor, src) in [
        (true, &world_state.night_lights),
        (false, &world_state.interior_lights),
    ] {
        let level = if outdoor { emissive.emission_level } else { 1. };
        for l in src {
            // Regional emitters belong to their placement. A standalone room
            // name cannot identify one, even if a placement is currently loaded.
            match l.enclosure {
                None if level <= 0. || l.intensity <= 0. || l.radius <= 0. => continue,
                None if l.room.is_some() => return Err(LookError::UnresolvedRoom(l.id.clone())),
                _ => {}
            }
            let bytes = parse_hex_srgb(&l.color, "light.color")?;
            lights.push(LookLightPlan {
                id: l.id.clone(),
                position: [
                    l.position[0] as f32,
                    l.position[1] as f32,
                    l.position[2] as f32,
                ],
                color_linear: lamp_chromaticity(srgb_bytes_to_linear(bytes)),
                weight: l.appearance.as_ref().map_or(1., |a| a.weight),
                intensity_lumens: l.intensity as f32 * level * 4. * std::f32::consts::PI,
                range_m: l.radius as f32,
                shadows_enabled: l.shadow.unwrap_or(true),
                outdoor,
                enclosure: l.enclosure,
                flicker: l.flicker.unwrap_or_default() as f32,
            });
        }
    }

    sealed_rooms(&lights)?;
    Ok(AshfoxLookPlan {
        source_key,
        revision: 0,
        seconds: 0.,
        wind: section.wind,
        beds: section.beds.get(stage).cloned().unwrap_or_default(),
        weather: None,
        stage: stage.to_owned(),
        daylight: stage_override.is_none_or(|s| s.daylight),
        preset: inputs.preset,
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
            clear_air_m: section
                .art_direction
                .as_ref()
                .map_or(stock::CLEAR_AIR_M, |art| art.atmosphere.clear_air_m as f32),
            color_linear: fog_linear,
            density: fog_density,
            height_falloff: inputs.fog_height_falloff as f32,
            mist_altitude: inputs.valley_mist_altitude as f32,
            mist_density: if fog_density > 0.0 {
                inputs.valley_mist_density as f32
            } else {
                0.0
            },
            visibility_m_5pct: fog_visibility_distance_m(fog_density, FOG_VISIBILITY_CONTRAST),
            enabled: fog_density > 0.0,
        },
        environment: EnvironmentPlan {
            source: env_source,
            intensity_cd_m2: env_intensity,
            sky_bounce_linear,
            ground_bounce_linear,
        },
        exposure: ExposurePlan {
            base_ev100: light.ev100 as f32,
            limits: [light.min_ev100, light.max_ev100]
                .map(|v| exposure_ev_to_ev100(inputs.exposure_ev, v as f32)),
            exposure_ev: inputs.exposure_ev,
            ev100,
            linear_scale: (-ev100).exp2() / 1.2,
        },
        emissive,
        quality: section.quality.clone(),
        grade: inputs.grade,
        sky_reflection: [[0.0, 0.08, -1.0], [0.0, 1.0, 0.0]].map(|d| eval_physical_sky(d, &sky)),
        sky,
        lights,
        max_point_lights,
        shadowed_point_lights,
        tonemapping: TonemappingPlan::AgX,
        water: Vec::new(),
        diagnostics,
    })
}

#[cfg(not(feature = "render"))]
fn record_unsupported_diagnostics(atmo: &LookAtmosphereInput, out: &mut Vec<LookDiagnostic>) {
    for (present, field, detail) in [
        (
            true,
            "clouds",
            "volumetric cloud rendering requires the render feature",
        ),
        (
            atmo.valley_mist.is_some(),
            "valleyMist",
            "height-bounded valley mist rendering requires the render feature",
        ),
        (
            atmo.alpenglow != 0.0,
            "alpenglow",
            "sky-dome alpenglow rendering requires the render feature",
        ),
        (
            atmo.mie_halo != 0.0,
            "mieHalo",
            "sky-dome Mie halo rendering requires the render feature (low-sun reddening still applies)",
        ),
    ] {
        if present {
            out.push(LookDiagnostic::UnsupportedField { field, detail });
        }
    }
}

pub(crate) fn check_finite(v: f64, field: &'static str) -> Result<(), LookError> {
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

pub(crate) fn check_range(
    v: f64,
    min: f64,
    max: f64,
    field: &'static str,
) -> Result<(), LookError> {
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

pub(crate) fn check_vec3_nonneg(v: [f64; 3], field: &'static str) -> Result<(), LookError> {
    v.into_iter().try_for_each(|c| check_nonneg(c, field))
}
