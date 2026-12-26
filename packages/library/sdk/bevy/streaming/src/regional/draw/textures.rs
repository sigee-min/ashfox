//! The KTX2 files of a world: an array file is checked against its record before the GPU sees it,
//! and all are sampled as blocks are, repeated and nearest when magnified.

use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalArrays, RegionalPropPage, RegionalTextureArray};
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use bevy::asset::{Assets, Handle, RenderAssetUsages};
use bevy::image::{
    CompressedImageFormats, Image, ImageAddressMode, ImageFilterMode, ImageSampler,
    ImageSamplerDescriptor, ktx2_buffer_to_image,
};
use bevy::math::UVec4;
use bevy::render::render_resource::{TextureViewDescriptor, TextureViewDimension};
use std::collections::HashMap;
use std::sync::Arc;

/// Arrays, channels, then one standard KTX2 per layer.
type Channel = Vec<Arc<[u8]>>;
pub(crate) type ArrayFiles = Vec<Vec<Channel>>;

pub(crate) async fn read_arrays(
    source: RegionalSource,
    arrays: RegionalArrays,
    pages: Vec<RegionalPropPage>,
) -> Result<ArrayFiles, String> {
    let mut read = Vec::new();
    let mut files = HashMap::<_, Arc<[u8]>>::new();
    let shared = std::iter::once(&arrays.terrain)
        .chain(&arrays.archetype)
        .map(|a| (a.tile_px, a.slots()));
    let props = pages
        .iter()
        .map(|p| (p.tile_px, [&p.base, &p.mr, &p.normal]));
    for (tile_px, slots) in shared.chain(props) {
        let mut channels = Vec::with_capacity(3);
        for slot in slots {
            let mut layers = Vec::with_capacity(slot.files.len());
            for file in &slot.files {
                let bytes = match files.entry((&file.path, &file.sha256)) {
                    std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        entry.insert(source.file(file).await?.into())
                    }
                };
                slot.check_layer(bytes, tile_px)
                    .map_err(|e| format!("{}: {e}", file.path))?;
                layers.push(Arc::clone(bytes));
            }
            channels.push(layers);
        }
        read.push(channels);
    }
    Ok(read)
}

/// A KTX2 file as a texture; only colour is sRGB.
pub(crate) fn decode(
    bytes: &[u8],
    srgb: bool,
    supported: CompressedImageFormats,
) -> Result<Image, String> {
    let mut image = ktx2_buffer_to_image(bytes, supported, srgb).map_err(|e| e.to_string())?;
    // A nearest filter rules anisotropy out.
    image.sampler = ImageSampler::Descriptor(ImageSamplerDescriptor {
        address_mode_u: ImageAddressMode::Repeat,
        address_mode_v: ImageAddressMode::Repeat,
        mag_filter: ImageFilterMode::Nearest,
        min_filter: ImageFilterMode::Linear,
        mipmap_filter: ImageFilterMode::Linear,
        ..Default::default()
    });
    image.asset_usage = RenderAssetUsages::RENDER_WORLD;
    Ok(image)
}

/// The images of an array, the colour one first.
pub(crate) fn decode_array(
    files: &[Channel],
    supported: CompressedImageFormats,
    images: &mut Assets<Image>,
) -> Result<[Handle<Image>; 3], String> {
    let mut handles = Vec::with_capacity(3);
    for (at, layers) in files.iter().enumerate() {
        let mut decoded = layers.iter().map(|bytes| decode(bytes, at == 0, supported));
        let mut image = decoded.next().ok_or("empty texture array")??;
        // The native LayerMajor upload order accepts one complete mip chain at a time.
        image.data_order = Default::default();
        let pixels = image.data.as_mut().ok_or("missing layer pixels")?;
        let size = pixels.len();
        pixels.reserve(size * (layers.len() - 1));
        for next in decoded {
            let next = next?;
            let bytes = next.data.ok_or("missing layer pixels")?;
            if next.texture_descriptor.format != image.texture_descriptor.format
                || bytes.len() != size
            {
                return Err("inconsistent texture layers".into());
            }
            pixels.extend(bytes);
        }
        image.texture_descriptor.size.depth_or_array_layers = layers.len() as u32;
        // Bevy views a file of one layer as a flat image.
        image.texture_view_descriptor = Some(TextureViewDescriptor {
            dimension: Some(TextureViewDimension::D2Array),
            ..Default::default()
        });
        handles.push(images.add(image));
    }
    handles
        .try_into()
        .map_err(|_| "a texture array has three channels".to_owned())
}

/// What the models of a world are told of their array.
pub(crate) fn layer_arrays(
    array: &RegionalTextureArray,
    [base, mr, normal]: [Handle<Image>; 3],
) -> AshfoxLayerArrays {
    let mut dry = [UVec4::ZERO; 2];
    for (at, _) in array.layers.iter().enumerate().filter(|(_, l)| !l.wet) {
        dry[at / 128][at / 32 % 4] |= 1 << (at % 32);
    }
    AshfoxLayerArrays {
        base,
        mr,
        normal,
        uv_scale: array.uv_scale,
        glow_from: array.glow_from.unwrap_or_default(),
        dry,
    }
}
