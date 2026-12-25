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

/// The three files of each array of a world, the ground first.
pub(crate) type ArrayFiles = Vec<Vec<Vec<u8>>>;

pub(crate) async fn read_arrays(
    source: RegionalSource,
    arrays: RegionalArrays,
    pages: Vec<RegionalPropPage>,
) -> Result<ArrayFiles, String> {
    let mut read = Vec::with_capacity(2);
    for array in std::iter::once(&arrays.terrain).chain(&arrays.archetype) {
        let mut files = Vec::with_capacity(3);
        for file in array.files() {
            let bytes = source.file(file).await?;
            array
                .check_file(&bytes)
                .map_err(|e| format!("{}: {e}", file.path))?;
            files.push(bytes);
        }
        read.push(files);
    }
    for page in pages {
        let mut files = Vec::new();
        for file in [&page.base, &page.mr, &page.normal] {
            let bytes = source.file(file).await?;
            page.check_file(&bytes)
                .map_err(|e| format!("{}: {e}", file.path))?;
            files.push(bytes);
        }
        read.push(files);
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
    files: &[Vec<u8>],
    supported: CompressedImageFormats,
    images: &mut Assets<Image>,
) -> Result<[Handle<Image>; 3], String> {
    let mut handles = Vec::with_capacity(3);
    for (at, bytes) in files.iter().enumerate() {
        let mut image = decode(bytes, at == 0, supported)?;
        // Bevy views a file of one layer as a flat image.
        image.texture_view_descriptor = Some(TextureViewDescriptor {
            dimension: Some(TextureViewDimension::D2Array),
            ..Default::default()
        });
        handles.push(images.add(image));
    }
    handles
        .try_into()
        .map_err(|_| "a texture array is three files".to_owned())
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
