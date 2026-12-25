//! The texture arrays and model maps of a regional world (`spec/regionalIndex.ts`): what a layer
//! is beyond its pixels, and what an array file must hold before it is uploaded.

use super::index::{RegionalError, RegionalFileRef, RegionalPropPage, check_path, fail};
use serde::Deserialize;

const KTX2_MAGIC: &[u8] = b"\xabKTX 20\xbb\r\n\x1a\n";

/// What a ground layer gives off.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalGlow {
    /// Linear colour.
    pub rgb: [f64; 3],
    /// Strength of it.
    pub intensity: f32,
}

/// What a layer of an array is beyond its pixels.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalLayer {
    /// Rain wets it.
    pub wet: bool,
    /// Snow lies on it.
    pub snow: bool,
    /// Mapped from three sides.
    pub triplanar: bool,
    /// How its tile may be turned from block to block.
    pub variation: String,
    /// Kind of surface.
    pub surface_class: String,
    /// Layer of the same array that frames this one, -1 for none.
    pub border_layer: i32,
    /// Layers of one class join.
    pub connect_class: u32,
    /// 0 to 1.
    pub porosity: f32,
    /// 0 to 1.
    pub puddle_affinity: f32,
    /// Metres of relief where the height channel is 1; 0 for a flat layer.
    pub relief_depth_m: f32,
    /// A ground layer only.
    #[serde(default)]
    pub emissive: Option<RegionalGlow>,
}

/// One array set: three KTX2 files that share their layers, tile size and full mip chain.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalTextureArray {
    /// Texels along a tile, a power of two.
    pub tile_px: u32,
    /// TEXCOORD_0 of a vertex times this counts blocks.
    pub uv_scale: f32,
    /// sRGB colour; alpha cuts out.
    pub base: RegionalFileRef,
    /// r occlusion, g roughness, b metallic, a height.
    pub mr: RegionalFileRef,
    /// Tangent space normals.
    pub normal: RegionalFileRef,
    /// In the order of the array, at most 255.
    pub layers: Vec<RegionalLayer>,
    /// Archetype array only: layers from here on give off.
    #[serde(default)]
    pub glow_from: Option<u32>,
}

/// The arrays of a world.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalArrays {
    /// The ground.
    pub terrain: RegionalTextureArray,
    /// Buildings and trees; absent in a world without them.
    #[serde(default)]
    pub archetype: Option<RegionalTextureArray>,
}

/// The textures of one material of a model; its factors stay in the GLB.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalMaps {
    /// sRGB colour.
    pub base: RegionalFileRef,
    /// Packed as in the arrays.
    #[serde(default)]
    pub mr: Option<RegionalFileRef>,
    /// Tangent space normals.
    #[serde(default)]
    pub normal: Option<RegionalFileRef>,
}

fn check_file(bytes: &[u8], tile_px: u32, count: usize) -> Result<(), RegionalError> {
    let word = |at: usize| {
        let four = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(u32::from_le_bytes(four))
    };
    let size = Some(tile_px);
    let fits = bytes.starts_with(KTX2_MAGIC)
        && [word(20), word(24)] == [size, size]
        && word(32).is_some_and(|layers| layers.max(1) as usize == count)
        && word(40) == Some(tile_px.trailing_zeros() + 1);
    if fits {
        Ok(())
    } else {
        fail(format!(
            "a KTX2 file does not fit {} layers of {} texels with full mips",
            count, tile_px
        ))
    }
}
impl RegionalPropPage {
    /// Check the complete mip chain before the array is decoded.
    pub fn check_file(&self, bytes: &[u8]) -> Result<(), RegionalError> {
        check_file(bytes, self.tile_px, self.layers as usize)
    }
}

impl RegionalTextureArray {
    /// The files, the colour one first.
    pub fn files(&self) -> [&RegionalFileRef; 3] {
        [&self.base, &self.mr, &self.normal]
    }

    /// A file of this array against its record: after the digest and before the upload.
    pub fn check_file(&self, bytes: &[u8]) -> Result<(), RegionalError> {
        check_file(bytes, self.tile_px, self.layers.len())
    }

    fn check(&self, glows: bool) -> Result<(), RegionalError> {
        for file in self.files() {
            check_path(&file.path)?;
        }
        let count = self.layers.len();
        let layers = self.layers.iter().all(|layer| {
            let shares = [layer.porosity, layer.puddle_affinity, layer.relief_depth_m];
            (-1..count as i32).contains(&layer.border_layer) && shares.iter().all(|v| *v >= 0.0)
        });
        let glow = match self.glow_from {
            Some(from) => glows && from as usize <= count,
            None => !glows,
        };
        if self.tile_px.is_power_of_two() && self.uv_scale > 0.0 && count <= 255 && layers && glow {
            Ok(())
        } else {
            fail("a texture array does not hold what it says")
        }
    }
}

impl RegionalArrays {
    pub(super) fn check(&self) -> Result<(), RegionalError> {
        self.terrain.check(false)?;
        self.archetype.as_ref().map_or(Ok(()), |a| a.check(true))
    }
}
