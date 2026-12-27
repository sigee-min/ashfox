//! The textures of models that sample no array: read beside their GLB and bound to its materials
//! before the first scene of it stands. The factors of the GLB stay.

use super::textures::image;
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::RegionalMaps;
use bevy::asset::{AssetId, AssetServer, Assets};
use bevy::color::LinearRgba;
use bevy::ecs::system::{ResMut, SystemParam};
use bevy::gltf::{GltfAssetLabel, GltfMaterial};
use bevy::image::Image;
use bevy::pbr::StandardMaterial;
use std::collections::HashMap;
use std::sync::Arc;

/// The KTX2 files of one material: colour, packed and normal.
pub(crate) type MapFiles = [Option<(String, Arc<Image>)>; 3];
pub(super) type Maps = HashMap<(String, bool), AssetId<Image>>;

pub(crate) async fn read_maps(
    source: RegionalSource,
    maps: Vec<RegionalMaps>,
) -> Result<Vec<MapFiles>, String> {
    let mut read = Vec::with_capacity(maps.len());
    for one in maps {
        let mut files = MapFiles::default();
        for (i, (slot, file)) in files
            .iter_mut()
            .zip([Some(one.base), one.mr, one.normal])
            .enumerate()
        {
            if let Some(file) = file {
                let data = image(&source, &file, i == 0, None).await?;
                *slot = Some((file.sha256, data));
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
        shared: &mut Maps,
    ) -> Result<(), String> {
        for (index, files) in maps.iter().enumerate() {
            let mut images = [None, None, None];
            for (at, bytes) in files.iter().enumerate() {
                if let Some((digest, data)) = bytes {
                    let key = (digest.clone(), at == 0);
                    let handle = shared
                        .get(&key)
                        .and_then(|id| self.images.get_strong_handle(*id))
                        .unwrap_or_else(|| {
                            let handle = self.images.add((**data).clone());
                            shared.insert(key, handle.id());
                            handle
                        });
                    images[at] = Some(handle);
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
