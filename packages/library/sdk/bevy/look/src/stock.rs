// Generated from spec/quality.ts and spec/artDirection.ts by emitBevySdk.
use super::{BloomPlan, QualityLevel};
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
