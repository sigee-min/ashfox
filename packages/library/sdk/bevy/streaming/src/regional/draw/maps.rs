//! The textures of models that sample no array: read beside their GLB and bound to its materials
//! before the first scene of it stands. The factors of the GLB stay.

use super::textures::decode;
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::RegionalMaps;
use bevy::asset::{AssetServer, Assets};
use bevy::color::LinearRgba;
use bevy::ecs::system::{Res, ResMut, SystemParam};
use bevy::gltf::{GltfAssetLabel, GltfMaterial};
use bevy::image::{CompressedImageFormats, Image};
use bevy::pbr::StandardMaterial;
use bevy::render::renderer::RenderDevice;

/// The KTX2 files of one material: colour, packed and normal.
pub(crate) type MapFiles = [Option<Vec<u8>>; 3];

pub(crate) async fn read_maps(
    source: RegionalSource,
    maps: Vec<RegionalMaps>,
) -> Result<Vec<MapFiles>, String> {
    let mut read = Vec::with_capacity(maps.len());
    for one in maps {
        let mut files = MapFiles::default();
        for (slot, file) in files.iter_mut().zip([Some(one.base), one.mr, one.normal]) {
            if let Some(file) = file {
                *slot = Some(source.file(&file).await?);
            }
        }
        read.push(files);
    }
    Ok(read)
}

#[derive(SystemParam)]
pub(crate) struct MapAssets<'w> {
    images: ResMut<'w, Assets<Image>>,
    standard: ResMut<'w, Assets<StandardMaterial>>,
    gltf: ResMut<'w, Assets<GltfMaterial>>,
    device: Res<'w, RenderDevice>,
}

/// The same textures go on the glTF material and on the one Bevy made of it.
macro_rules! bind {
    ($material:expr, $images:expr) => {{
        let [base, mr, normal] = $images.clone();
        // A model gives off its emissive factor times the base texel.
        if $material.emissive != LinearRgba::BLACK {
            $material.emissive_texture.clone_from(&base);
        }
        $material.base_color_texture = base;
        $material.metallic_roughness_texture.clone_from(&mr);
        $material.occlusion_texture = mr;
        $material.normal_map_texture = normal;
    }};
}

impl MapAssets<'_> {
    /// Binds the textures of each material of the loaded model at `path`.
    pub(crate) fn bind(
        &mut self,
        server: &AssetServer,
        path: &str,
        maps: &[MapFiles],
    ) -> Result<(), String> {
        let supported = CompressedImageFormats::from_features(self.device.features());
        for (index, files) in maps.iter().enumerate() {
            let mut images = [None, None, None];
            for (at, bytes) in files.iter().enumerate() {
                if let Some(bytes) = bytes {
                    images[at] = Some(self.images.add(decode(bytes, at == 0, supported)?));
                }
            }
            let label = GltfAssetLabel::Material {
                index,
                is_scale_inverted: false,
            };
            let gltf = server.get_handle::<GltfMaterial>(format!("{path}#{label}"));
            if let Some(mut material) = gltf.and_then(|h| self.gltf.get_mut(&h)) {
                bind!(material, images);
            }
            let made = server.get_handle::<StandardMaterial>(format!("{path}#{label}/std"));
            let mut material = made
                .and_then(|h| self.standard.get_mut(&h))
                .ok_or_else(|| format!("it has no material {index} for its textures"))?;
            bind!(material, images);
        }
        Ok(())
    }
}
