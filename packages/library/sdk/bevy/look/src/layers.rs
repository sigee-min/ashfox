//! Materials that sample tile arrays instead of textures of their own: what a scene root says its
//! arrays are, and the one wet material all equal materials of a world share.

use crate::wet_material::{
    AshfoxLayerParams, AshfoxWetExtension, AshfoxWetMaterial, AshfoxWetParams,
};
use ashfox_bevy_foundation::regional::RegionalLayer;
use bevy::asset::{AssetId, Handle};
use bevy::ecs::component::Component;
use bevy::image::Image;
use bevy::material::AlphaMode;
use bevy::math::Vec4;
use bevy::pbr::StandardMaterial;
use bevy::render::render_resource::ShaderType;

/// Three rows per layer, shared by the ground and the structures standing on it.
#[derive(Clone, Copy, Debug, ShaderType)]
pub struct SurfaceTable {
    /// Relief, rain response, and coating with exposure eligibility.
    pub rows: [Vec4; 765],
}

impl Default for SurfaceTable {
    fn default() -> Self {
        Self {
            rows: [Vec4::ZERO; 765],
        }
    }
}

impl From<&[RegionalLayer]> for SurfaceTable {
    fn from(layers: &[RegionalLayer]) -> Self {
        let mut table = Self::default();
        for (rows, l) in table.rows.as_chunks_mut::<3>().0.iter_mut().zip(layers) {
            let scale = l.pattern_scale.unwrap_or(1.);
            rows[0] = Vec4::new(
                l.relief_depth_m * scale,
                l.relief_steps as f32,
                l.relief_fade_start_m,
                l.relief_fade_end_m,
            );
            rows[1] = Vec4::new(
                l.patch_scale_m,
                l.fill_threshold,
                l.wet_darkening,
                l.wet_roughness_floor,
            );
            // Dry foliage uses the coating slot for transmission. Zero w denotes an unbound layer.
            rows[2] = if l.family.foliage {
                Vec4::new(l.translucency, 0., 0., -scale)
            } else {
                Vec4::new(l.wall_coating, l.porosity, f32::from(l.wet), scale)
            };
        }
        table
    }
}

/// Logical texture addresses, packed for uniform alignment.
#[derive(Clone, Copy, Debug, ShaderType)]
pub struct LayerMap {
    /// One entry per possible vertex layer.
    pub rows: [bevy::math::UVec4; 64],
}

impl Default for LayerMap {
    fn default() -> Self {
        Self {
            rows: [bevy::math::UVec4::ZERO; 64],
        }
    }
}

/// The arrays a scene samples where a material of it names one, beside its
/// [`AshfoxLookSceneRoot`](crate::render::AshfoxLookSceneRoot).
#[derive(Component, Debug, Clone)]
pub struct AshfoxLayerArrays {
    /// sRGB colour; alpha cuts out.
    pub base: Handle<Image>,
    /// r occlusion, g roughness, b metallic, a height.
    pub mr: Handle<Image>,
    /// Tangent space normals.
    pub normal: Handle<Image>,
    /// TEXCOORD_0 times this counts blocks.
    pub uv_scale: f32,
    /// Layers from here on give off.
    pub glow_from: u32,
    /// Logical to physical slice indices for this binding.
    pub physical: LayerMap,
    /// Surface response of the array.
    pub surfaces: SurfaceTable,
}

/// Material controls shared by glTF scenes and regional cluster batches.
#[derive(Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Flora {
    ashfox_flora: Option<Wind>,
    ashfox_sss: Option<Scattering>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Wind {
    wind_sway: bool,
    sway_amplitude: f32,
    sway_frequency: f32,
}

#[derive(serde::Deserialize)]
struct Scattering {
    power: f32,
    strength: Option<f32>,
}

impl Flora {
    /// Amplitude, frequency, scattering power and optional material transmission.
    pub fn params(&self) -> Vec4 {
        let mut v = Vec4::ZERO;
        if let Some(w) = &self.ashfox_flora
            && w.wind_sway
        {
            v.x = w.sway_amplitude;
            v.y = w.sway_frequency;
        }
        if let Some(sss) = &self.ashfox_sss {
            v.z = sss.power;
            v.w = sss.strength.unwrap_or(1.);
        }
        v
    }

    pub(crate) fn present(&self) -> bool {
        self.ashfox_flora.is_some() || self.ashfox_sss.is_some()
    }
}

/// What tells two materials over the same arrays apart.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct LayeredLook {
    pub(crate) array: AssetId<Image>,
    factors: [u32; 9],
    flora: [u32; 4],
    alpha: (u8, u32),
    double_sided: bool,
}

pub(crate) fn layered_look(
    base: &StandardMaterial,
    arrays: &AshfoxLayerArrays,
    flora: Vec4,
) -> LayeredLook {
    let color = base.base_color.to_linear();
    let glow = base.emissive;
    let factors = [
        color.red,
        color.green,
        color.blue,
        color.alpha,
        glow.red,
        glow.green,
        glow.blue,
        base.metallic,
        base.perceptual_roughness,
    ];
    LayeredLook {
        array: arrays.base.id(),
        flora: flora.to_array().map(f32::to_bits),
        factors: factors.map(f32::to_bits),
        alpha: match base.alpha_mode {
            AlphaMode::Opaque => (0, 0),
            AlphaMode::Mask(cutoff) => (1, cutoff.to_bits()),
            _ => (2, 0),
        },
        double_sided: base.double_sided,
    }
}

/// The wet material of a glTF material over the arrays; its factors stay.
pub(crate) fn layered_material(
    base: StandardMaterial,
    arrays: &AshfoxLayerArrays,
    params: AshfoxWetParams,
    glow_gain: f32,
    flora: Vec4,
) -> AshfoxWetMaterial {
    AshfoxWetMaterial {
        base,
        extension: AshfoxWetExtension {
            params,
            physical: arrays.physical,
            rooms: None,
            layer_base: Some(arrays.base.clone()),
            layer_mr: Some(arrays.mr.clone()),
            layer_normal: Some(arrays.normal.clone()),
            layers: AshfoxLayerParams {
                uv_scale: arrays.uv_scale,
                glow_from: arrays.glow_from,
                glow_gain,
                flora,
                room_end: 0,
                surfaces: arrays.surfaces,
                ..Default::default()
            },
            ..Default::default()
        },
    }
}
