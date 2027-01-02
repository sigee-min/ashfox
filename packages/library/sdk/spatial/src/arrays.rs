//! The texture arrays and model maps of a regional world (`spec/regionalIndex.ts`): what a layer
//! is beyond its pixels, and what an array file must hold before it is uploaded.

use super::index::records::{RegionalError, RegionalFileRef, fail};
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

/// Physical family and weather response for a loaded layer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SurfaceFamily {
    id: String,
    f0: Reflectance,
    clearcoat: f64,
    clearcoat_roughness: f64,
    micro_roughness_amp: f64,
    /// Use transmission on leaves.
    pub foliage: bool,
    weathering_class: String,
    response: [f64; 4],
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
enum Reflectance {
    Value(f64),
    Source(String),
}

impl SurfaceFamily {
    fn same_response(&self, other: &Self) -> bool {
        self.f0 == other.f0
            && self.clearcoat == other.clearcoat
            && self.clearcoat_roughness == other.clearcoat_roughness
            && self.micro_roughness_amp == other.micro_roughness_amp
            && self.foliage == other.foliage
            && self.weathering_class == other.weathering_class
            && self.response == other.response
    }
    fn valid(&self) -> bool {
        !self.id.is_empty()
            && self.id.trim() == self.id
            && match &self.f0 {
                Reflectance::Value(v) => (0.0..=1.).contains(v),
                Reflectance::Source(s) => s == "albedo",
            }
            && [
                self.clearcoat,
                self.clearcoat_roughness,
                self.micro_roughness_amp,
            ]
            .iter()
            .all(|v| (0.0..=1.).contains(v))
            && matches!(
                self.weathering_class.as_str(),
                "moss" | "grime" | "damp" | "dust" | "none"
            )
            && self.response.iter().all(|v| (-1.0..=1.).contains(v))
    }
}

/// A layout of `spec/cards.ts`, numbered as in the shaders.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CardLayout {
    Pair,
    Tuft,
}

/// What a layer of an array is beyond its pixels.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalLayer {
    /// Left, top and exclusive right in a crossed terrain pattern.
    pub plant_bounds: Option<[u8; 3]>,
    /// How the cards of that pattern stand in their cell. Only and always beside the bounds.
    pub cards: Option<CardLayout>,
    /// Rain wets it.
    pub wet: bool,
    /// Snow lies on it.
    pub snow: bool,
    /// Mapped from three sides.
    pub triplanar: bool,
    /// How its tile may be turned from block to block.
    pub variation: String,
    /// Kind of surface.
    pub family: SurfaceFamily,
    /// Fraction of incident light transmitted through foliage.
    #[serde(default)]
    pub translucency: f32,
    /// One native pattern as a fraction of the texture array side.
    pub pattern_scale: Option<f32>,
    /// Layer of the same array that frames this one, -1 for none.
    pub border_layer: i32,
    /// Layers of one class join.
    pub connect_class: u32,
    /// 0 to 1.
    pub porosity: f32,
    /// Maximum parallax steps before the quality cap.
    pub relief_steps: u32,
    /// Start of the parallax fade in metres.
    pub relief_fade_start_m: f32,
    /// End of the parallax fade in metres.
    pub relief_fade_end_m: f32,
    /// Rain patch wavelength in metres. Zero makes coverage uniform.
    pub patch_scale_m: f32,
    /// Patch coverage threshold.
    pub fill_threshold: f32,
    /// Strength of porous wet darkening.
    pub wet_darkening: f32,
    /// Perceptual roughness at full submersion.
    pub wet_roughness_floor: f32,
    /// Fraction of rain coating on vertical walls.
    pub wall_coating: f32,
    /// Metres of relief where the height channel is 1; 0 for a flat layer.
    pub relief_depth_m: f32,
    /// A ground layer only.
    #[serde(default)]
    pub emissive: Option<RegionalGlow>,
}

/// A full mip chain per layer, in shader order.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalArraySlot {
    /// Independently addressed KTX2 files.
    pub files: Vec<RegionalFileRef>,
    /// Sum of the encoded sizes.
    pub bytes: u64,
}

impl RegionalArraySlot {
    /// Each channel takes one complete mip chain at the array's resolution.
    pub fn check_layer(&self, bytes: &[u8], tile_px: u32) -> Result<(), RegionalError> {
        check_file(bytes, tile_px)
    }

    pub(super) fn check(&self, count: usize) -> Result<(), RegionalError> {
        let mut bytes = 0_u64;
        for file in &self.files {
            let digest = file.sha256.strip_prefix("sha256:").unwrap_or_default();
            if file.bytes == 0
                || digest.len() != 64
                || !digest
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                || file.path != format!("textures/{digest}.ktx2")
            {
                return fail("invalid layer address");
            }
            bytes = bytes
                .checked_add(file.bytes)
                .ok_or_else(|| RegionalError::Invalid("array size overflow".into()))?;
        }
        if count == 0 || self.files.len() != count || bytes != self.bytes {
            return fail("inconsistent layer files");
        }
        Ok(())
    }
}

/// Three channels with matching layers and mip chains.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalTextureArray {
    /// Texels along a tile, a power of two.
    pub tile_px: u32,
    /// TEXCOORD_0 of a vertex times this counts blocks.
    pub uv_scale: f32,
    /// sRGB colour; alpha cuts out.
    pub base: RegionalArraySlot,
    /// r occlusion, g roughness, b metallic, a height.
    pub mr: RegionalArraySlot,
    /// Tangent space normals.
    pub normal: RegionalArraySlot,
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

fn check_file(bytes: &[u8], tile_px: u32) -> Result<(), RegionalError> {
    let word = |at: usize| {
        let four = bytes.get(at..at + 4)?.try_into().ok()?;
        Some(u32::from_le_bytes(four))
    };
    let size = Some(tile_px);
    let fits = bytes.starts_with(KTX2_MAGIC)
        && [word(20), word(24)] == [size, size]
        && word(32).is_some_and(|layers| layers <= 1)
        && word(40) == Some(tile_px.trailing_zeros() + 1);
    if fits {
        Ok(())
    } else {
        fail(format!(
            "a KTX2 file does not fit one layer of {tile_px} texels with full mips"
        ))
    }
}
impl RegionalTextureArray {
    /// The channels, colour first.
    pub fn slots(&self) -> [&RegionalArraySlot; 3] {
        [&self.base, &self.mr, &self.normal]
    }

    /// A file of this array against its record: after the digest and before the upload.
    pub fn check_file(&self, bytes: &[u8]) -> Result<(), RegionalError> {
        check_file(bytes, self.tile_px)
    }

    fn check(&self, glows: bool) -> Result<(), RegionalError> {
        for slot in self.slots() {
            slot.check(self.layers.len())?;
        }
        let count = self.layers.len();
        let mut families: Vec<&SurfaceFamily> = Vec::new();
        let layers = self.layers.iter().all(|layer| {
            if !families.iter().any(|f| f.same_response(&layer.family)) {
                if families.len() == 10 {
                    return false;
                }
                families.push(&layer.family);
            }
            let shares = [
                layer.porosity,
                layer.translucency,
                layer.fill_threshold,
                layer.wet_darkening,
                layer.wet_roughness_floor,
                layer.wall_coating,
            ];
            layer.plant_bounds.is_none_or(|[left, top, right]| {
                !glows && left < right && right <= 128 && top < 128
            }) && layer.cards.is_some() == layer.plant_bounds.is_some()
                && layer.family.valid()
                && layer.pattern_scale.is_none_or(|s| {
                    s * self.tile_px as f32 >= 1. && s <= 1. && s.log2().fract() == 0.
                })
                && (-1..count as i32).contains(&layer.border_layer)
                && shares.iter().all(|v| (0.0..=1.0).contains(v))
                && (0.0..=0.05).contains(&layer.relief_depth_m)
                && layer.relief_steps <= 32
                && [
                    layer.relief_fade_start_m,
                    layer.relief_fade_end_m,
                    layer.patch_scale_m,
                ]
                .iter()
                .all(|v| (0.0..=1024.0).contains(v))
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
