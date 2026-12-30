// Generated from spec/quality.ts, spec/atmo.ts and spec/artDirection.ts by emitBevySdk.
use super::{BloomPlan, QualityLevel};
pub(super) const INSPECTION_PLANET: super::PlanetProfile = super::PlanetProfile {
    sun_rgb: [1.0_f32, 1.0_f32, 1.0_f32],
    sky_rgb: [1.0_f32, 1.0_f32, 1.0_f32],
    moon_rgb: [1.0_f32, 1.0_f32, 1.0_f32],
    night_zenith: [1.0_f32, 1.0_f32, 1.0_f32],
    night_horizon: [1.0_f32, 1.0_f32, 1.0_f32],
    moon_elevation_deg: 22.0_f32,
    twilight_deg: 5.0_f32,
    storm_attenuation: 0.8_f32,
    radius_km: 1000.0_f32,
    atmosphere_radius_km: 1050.0_f32,
    rayleigh_per_km: [0.01_f32, 0.01_f32, 0.01_f32],
    rayleigh_height_km: 10.0_f32,
    mie_scattering_per_km: 0.0_f32,
    mie_extinction_per_km: 0.0_f32,
    mie_height_km: 1.0_f32,
    ozone_absorption_per_km: [0.0_f32, 0.0_f32, 0.0_f32],
    ozone_peak_km: 20.0_f32,
    ozone_half_width_km: 10.0_f32,
    sun_radius_rad: 0.005_f32,
    refraction_rad: 0.0_f32,
};
pub(super) const CLEAR_AIR_M: f32 = 40_f32;
impl Default for BloomPlan {
    fn default() -> Self {
        Self {
            onset: 1_f32,
            knee: 0.25_f32,
            energy: 0.65_f32,
        }
    }
}
impl QualityLevel {
    pub(super) fn settings(self) -> super::NativeSettings {
        match self {
            Self::Ultra => super::NativeSettings {
                lights: (32, 2),
                #[cfg(feature = "render")]
                bloom_size: 2048,
                #[cfg(feature = "render")]
                occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel::Ultra,
                #[cfg(feature = "render")]
                reconstruction: bevy::anti_alias::smaa::SmaaPreset::Ultra,
            },
            Self::High => super::NativeSettings {
                lights: (24, 2),
                #[cfg(feature = "render")]
                bloom_size: 1024,
                #[cfg(feature = "render")]
                occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel::High,
                #[cfg(feature = "render")]
                reconstruction: bevy::anti_alias::smaa::SmaaPreset::High,
            },
            Self::Balanced => super::NativeSettings {
                lights: (16, 1),
                #[cfg(feature = "render")]
                bloom_size: 512,
                #[cfg(feature = "render")]
                occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel::Medium,
                #[cfg(feature = "render")]
                reconstruction: bevy::anti_alias::smaa::SmaaPreset::High,
            },
            Self::Mobile => super::NativeSettings {
                lights: (8, 0),
                #[cfg(feature = "render")]
                bloom_size: 256,
                #[cfg(feature = "render")]
                occlusion: bevy::pbr::ScreenSpaceAmbientOcclusionQualityLevel::Low,
                #[cfg(feature = "render")]
                reconstruction: bevy::anti_alias::smaa::SmaaPreset::Medium,
            },
        }
    }
}
