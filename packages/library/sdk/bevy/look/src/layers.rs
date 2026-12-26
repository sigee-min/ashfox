//! Materials that sample tile arrays instead of textures of their own: what a scene root says its
//! arrays are, and the one wet material all equal materials of a world share.

use crate::wet_material::{
    AshfoxLayerParams, AshfoxWetExtension, AshfoxWetMaterial, AshfoxWetParams,
};
use bevy::asset::{AssetId, Handle};
use bevy::ecs::component::Component;
use bevy::gltf::GltfMaterialExtras;
use bevy::image::Image;
use bevy::material::AlphaMode;
use bevy::math::UVec4;
use bevy::pbr::StandardMaterial;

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
    /// A bit per layer that rain does not wet.
    pub dry: [UVec4; 2],
}

/// Whether a glTF material samples the archetype arrays of its world.
pub(crate) fn samples_arrays(extras: Option<&GltfMaterialExtras>) -> bool {
    extras
        .and_then(|e| serde_json::from_str::<serde_json::Value>(&e.value).ok())
        .is_some_and(|v| v["ashfoxArray"] == "archetype")
}

/// What tells two materials over the same arrays apart.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct LayeredLook {
    array: AssetId<Image>,
    factors: [u32; 9],
    alpha: (u8, u32),
    double_sided: bool,
}

pub(crate) fn layered_look(base: &StandardMaterial, arrays: &AshfoxLayerArrays) -> LayeredLook {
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
) -> AshfoxWetMaterial {
    AshfoxWetMaterial {
        base,
        extension: AshfoxWetExtension {
            params,
            rooms: None,
            layer_base: Some(arrays.base.clone()),
            layer_mr: Some(arrays.mr.clone()),
            layer_normal: Some(arrays.normal.clone()),
            layers: AshfoxLayerParams {
                uv_scale: arrays.uv_scale,
                glow_from: arrays.glow_from,
                glow_gain,
                room_end: 0,
                dry: arrays.dry,
                ..Default::default()
            },
        },
    }
}
