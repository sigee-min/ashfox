//! Validate gameplay frames without a renderer. The client loader creates one
//! nearest-sampled image shared across every visible frame.
use super::{
    AshfoxGameManifest, GameAssetEntry, GameFileRecord, GameSpriteAtlasWire, parse_game_manifest,
};
use crate::assets::{AshfoxManifestError, invalid, resolve_manifest_relative, sha256_hex};
use bevy::asset::{Asset, AssetLoader, LoadContext, io::Reader};
use bevy::math::DVec2;
use bevy::reflect::TypePath;
#[cfg(feature = "client")]
use bevy::{
    asset::{Handle, RenderAssetUsages},
    image::{CompressedImageFormats, Image, ImageSampler, ImageType},
    math::Vec2,
    sprite::{Anchor, Sprite},
};
use serde::{Deserialize, Deserializer};
use std::collections::{BTreeMap, BTreeSet};

#[path = "sprite_control.rs"]
mod control;
pub use control::{
    Binding, SpriteAction, SpriteControl, SpriteEdge, SpriteGauge, SpriteInput, SpriteResponse,
    SpriteState,
};
#[path = "sprite_layout.rs"]
mod layout;
pub use layout::{Layout, SpriteLayout};
#[path = "sprite_playback.rs"]
mod playback;
pub use playback::{SpriteEvents, SpritePlayer, SpriteSample};

type Result<T> = std::result::Result<T, AshfoxManifestError>;
const SAFE: u64 = (1 << 53) - 1;

impl GameSpriteAtlasWire {
    pub(super) fn validate_paths(&self) -> Result<()> {
        let stem = self
            .image
            .path
            .strip_suffix(".png")
            .ok_or_else(|| invalid("atlas PNG path"))?;
        let suffix = stem
            .strip_prefix("sprites/atlas")
            .ok_or_else(|| invalid("atlas path"))?;
        if !(suffix.is_empty()
            || suffix
                .strip_prefix('_')
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())))
            || self.manifest.path != format!("{stem}.json")
        {
            return Err(invalid("atlas file pair"));
        }
        Ok(())
    }
}
/// Point on original pixel edges.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Point {
    /// Right from the left edge.
    pub x: f64,
    /// Down from the top edge.
    pub y: f64,
}
/// Half-open pixel rectangle.
#[derive(Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Rect {
    /// Left edge.
    pub x: u32,
    /// Top edge.
    pub y: u32,
    /// Width.
    pub w: u32,
    /// Height.
    pub h: u32,
}
impl Rect {
    pub(super) fn fits(&self, w: u32, h: u32, p: u32) -> bool {
        self.w > 0
            && self.h > 0
            && self.x >= p
            && self.y >= p
            && u64::from(self.x) + u64::from(self.w) + u64::from(p) <= u64::from(w)
            && u64::from(self.y) + u64::from(self.h) + u64::from(p) <= u64::from(h)
    }
}
/// Gameplay role of a contact rectangle.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HitboxKind {
    /// Deals damage.
    Hit,
    /// Receives damage.
    Hurt,
    /// Blocks movement.
    Solid,
}
/// Contact rectangle in original source coordinates.
#[derive(Debug, Deserialize)]
pub struct Hitbox {
    /// Gameplay role.
    pub kind: HitboxKind,
    /// Bounds before trimming.
    #[serde(flatten)]
    pub rect: Rect,
}
/// Stretch guides in original pixels.
#[derive(Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NineSlice {
    /// Fixed left margin.
    pub left: u32,
    /// Fixed right margin.
    pub right: u32,
    /// Fixed top margin.
    pub top: u32,
    /// Fixed bottom margin.
    pub bottom: u32,
}
pub(super) fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}
/// Spatial data for one frame. A blank hold has neither rectangle.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpriteFrame {
    /// Game asset owning this frame.
    pub sprite: String,
    /// Original pixel width.
    pub width: u32,
    /// Original pixel height.
    pub height: u32,
    /// World origin in source pixels.
    pub pivot: Point,
    /// Named attachment points.
    pub sockets: BTreeMap<String, Point>,
    /// Gameplay regions.
    pub hitboxes: Vec<Hitbox>,
    /// Visible source bounds.
    #[serde(default, deserialize_with = "present")]
    pub trim: Option<Rect>,
    /// Atlas bounds excluding bleed.
    #[serde(default, deserialize_with = "present")]
    pub packed: Option<Rect>,
    /// Optional fixed margins.
    #[serde(default, deserialize_with = "present")]
    pub nine_slice: Option<NineSlice>,
    /// Optional layout constraints.
    #[serde(default, deserialize_with = "present")]
    pub layout: Option<Layout>,
}
/// Frame reference with its hold time.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Step {
    /// Atlas frame key.
    pub frame: String,
    /// Positive tick count.
    pub duration: u64,
}
/// Ordered clip marker.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Marker {
    /// Authored event name.
    pub name: String,
    /// Absolute tick offset.
    pub offset: u64,
}
/// Clip repetition policy.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LoopPolicy {
    /// Stop on completion.
    Once,
    /// Repeat from the start.
    Loop,
}
/// Authored timeline; repeated references are intentional.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Clip {
    /// Owning game asset.
    pub sprite: String,
    /// Integer timebase.
    pub ticks_per_second: u64,
    /// Repetition policy.
    #[serde(rename = "loop")]
    pub policy: LoopPolicy,
    /// Playback order.
    pub frames: Vec<Step>,
    /// Markers in authored order.
    pub events: Vec<Marker>,
    /// State and optional entry clip.
    #[serde(default, deserialize_with = "present")]
    pub bind: Option<Binding>,
    #[serde(skip)]
    ends: Vec<u64>,
}
/// Gameplay metadata for one shared atlas.
#[derive(Debug, Deserialize, Asset, TypePath)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SpriteAtlas {
    /// Format discriminator.
    pub format: String,
    /// Wire version.
    pub version: u32,
    /// Top-left source origin.
    pub uv_origin: String,
    /// Image path relative to the game manifest.
    pub image: String,
    /// Packed width.
    pub width: u32,
    /// Packed height.
    pub height: u32,
    /// Edge extrusion.
    pub padding: u32,
    /// Required nearest sampling, without mipmaps.
    pub filter: String,
    /// Frames by global ID.
    pub sprites: BTreeMap<String, SpriteFrame>,
    /// Timelines by clip ID.
    pub clips: BTreeMap<String, Clip>,
    #[serde(skip)]
    scales: BTreeMap<String, f64>,
    /// Verified PNG bytes. The client loader releases these after creating the shared image.
    #[serde(skip)]
    pub png: Vec<u8>,
    /// Shared nearest-sampled image, populated by the client asset loader.
    #[cfg(feature = "client")]
    #[serde(skip)]
    #[dependency]
    pub texture: Option<Handle<Image>>,
}
impl SpriteAtlas {
    /// World scale of a sprite in the owning game pack.
    pub fn pixels_per_unit(&self, sprite: &str) -> Option<f64> {
        self.scales.get(sprite).copied()
    }
    /// Map a source point into Y-up Bevy units. Trim only moves texture storage.
    pub fn source_to_world(&self, id: &str, point: &Point) -> Option<DVec2> {
        let frame = self.sprites.get(id)?;
        Some(
            DVec2::new(point.x - frame.pivot.x, frame.pivot.y - point.y)
                / self.pixels_per_unit(&frame.sprite)?,
        )
    }
    /// Bevy uses top-left UVs. Blank frames have no quad.
    pub fn frame_uv(&self, id: &str) -> Option<[f64; 4]> {
        let r = self.sprites.get(id)?.packed.as_ref()?;
        let (w, h) = (f64::from(self.width), f64::from(self.height));
        Some([
            f64::from(r.x) / w,
            f64::from(r.y) / h,
            f64::from(r.x + r.w) / w,
            f64::from(r.y + r.h) / h,
        ])
    }
    /// Decode verified bytes once for an in-memory pack.
    #[cfg(feature = "client")]
    pub fn decode_image(&self) -> Result<Image> {
        let mut image = decode_png(&self.png)?;
        // Native sprites blend in linear light. Decode the light transmitted
        // through black, keeping the straight RGB and the shared PNG intact.
        if image.texture_descriptor.format.is_srgb()
            && let Some(bytes) = &mut image.data
            && bytes.len() == (self.width * self.height * 4) as usize
        {
            let coverage: [u8; 256] = std::array::from_fn(|a| {
                let transmission = bevy::color::Srgba::gamma_function((255 - a) as f32 / 255.);
                ((1. - transmission) * 255.).round() as u8
            });
            for pixel in bytes.chunks_exact_mut(4) {
                pixel[3] = coverage[pixel[3] as usize];
            }
        }
        Ok(image)
    }
    /// Spawn this pair at the pivot. A blank hold has no sprite.
    #[cfg(feature = "client")]
    pub fn frame(&self, id: &str) -> Option<(Sprite, Anchor)> {
        let frame = self.sprites.get(id)?;
        let r = frame.packed.as_ref()?;
        let t = frame.trim.as_ref()?;
        let size = Vec2::new(r.w as f32, r.h as f32);
        let min = Vec2::new(r.x as f32, r.y as f32);
        let anchor = Anchor(Vec2::new(
            ((frame.pivot.x - f64::from(t.x)) / f64::from(t.w) - 0.5) as f32,
            (0.5 - (frame.pivot.y - f64::from(t.y)) / f64::from(t.h)) as f32,
        ));
        Some((
            Sprite {
                image: self.texture.clone()?,
                rect: Some(bevy::math::Rect::from_corners(min, min + size)),
                custom_size: Some(size / self.pixels_per_unit(&frame.sprite)? as f32),
                ..Default::default()
            },
            anchor,
        ))
    }
    fn validate_clips(&mut self) -> Result<()> {
        let mut used = BTreeSet::new();
        let mut animated = BTreeSet::new();
        for (id, c) in &mut self.clips {
            animated.insert(&c.sprite);
            if id.is_empty() || c.frames.is_empty() || !(1..=SAFE).contains(&c.ticks_per_second) {
                return Err(invalid("invalid sprite clip"));
            }
            let mut total = 0;
            for step in &c.frames {
                if self
                    .sprites
                    .get(&step.frame)
                    .is_none_or(|f| f.sprite != c.sprite)
                    || !(1..=SAFE - total).contains(&step.duration)
                {
                    return Err(invalid("invalid sprite step"));
                }
                used.insert(&step.frame);
                total += step.duration;
                c.ends.push(total);
            }
            let mut last = 0;
            for marker in &c.events {
                if marker.name.is_empty() || marker.offset < last || marker.offset > total {
                    return Err(invalid("invalid sprite marker"));
                }
                last = marker.offset;
            }
        }
        if self.sprites.is_empty()
            || self.sprites.iter().any(|(id, f)| {
                !used.contains(id) && (id != &f.sprite || animated.contains(&f.sprite))
            })
        {
            return Err(invalid("empty atlas or unreferenced frame"));
        }
        Ok(())
    }
    fn valid_geometry(&self, f: &SpriteFrame) -> bool {
        let (w, h) = (f.width, f.height);
        if f.nine_slice.as_ref().is_some_and(|g| {
            g.left.saturating_add(g.right) >= w || g.top.saturating_add(g.bottom) >= h
        }) {
            return false;
        }
        if f.sockets.contains_key("") || f.hitboxes.iter().any(|b| !b.rect.fits(w, h, 0)) {
            return false;
        }
        match (&f.trim, &f.packed) {
            (None, None) => f.nine_slice.is_none(),
            (Some(t), Some(p)) => {
                t.fits(w, h, 0)
                    && p.fits(self.width, self.height, self.padding)
                    && (t.w, t.h) == (p.w, p.h)
                    && (f.nine_slice.is_none() || (t.w, t.h) == (w, h))
            }
            _ => false,
        }
    }
    fn validate_slots(&self) -> Result<()> {
        // Sweep the top edges, tracking the first available row per column.
        let mut slots: Vec<_> = self
            .sprites
            .values()
            .filter_map(|f| f.packed.as_ref())
            .collect();
        slots.sort_unstable_by_key(|r| (r.y, r.x));
        slots.dedup();
        let mut free = vec![0; self.width as usize];
        let pad = self.padding;
        for r in slots {
            for row in &mut free[(r.x - pad) as usize..(r.x + r.w + pad) as usize] {
                if *row > r.y - pad {
                    return Err(invalid("overlapping sprite atlas slots"));
                }
                *row = r.y + r.h + pad;
            }
        }
        Ok(())
    }
    fn validate_frames(&mut self, game: &AshfoxGameManifest) -> Result<()> {
        let mut owners = BTreeMap::new();
        for entry in &game.assets {
            if let GameAssetEntry::Sprite {
                id,
                width,
                height,
                pixels_per_unit,
                nine_slice,
                ..
            } = entry
            {
                let guides = nine_slice
                    .clone()
                    .map(serde_json::from_value::<NineSlice>)
                    .transpose()?;
                owners.insert(id.as_str(), (*width, *height, *pixels_per_unit, guides));
            }
        }
        let mut budget = 2048_u64.pow(2);
        for (id, f) in &self.sprites {
            let Some((w, h, scale, guides)) = owners.get(f.sprite.as_str()) else {
                return Err(invalid("unknown sprite owner"));
            };
            if id.is_empty()
                || (*w, *h) != (f.width, f.height)
                || (guides.is_some() && *guides != f.nine_slice)
                || !self.valid_geometry(f)
                || !f.valid_layout()
            {
                return Err(invalid(format!("invalid sprite geometry {id}")));
            }
            budget = budget
                .checked_sub(u64::from(*w) * u64::from(*h))
                .ok_or_else(|| invalid("sprite decode budget"))?;
            self.scales.insert(f.sprite.clone(), *scale);
        }
        if self.scales.len() != owners.len() {
            return Err(invalid("missing sprite owner"));
        }
        Ok(())
    }
}
#[cfg(feature = "client")]
pub(super) fn decode_png(png: &[u8]) -> Result<Image> {
    Image::from_buffer(
        png,
        ImageType::Extension("png"),
        CompressedImageFormats::NONE,
        true,
        ImageSampler::nearest(),
        RenderAssetUsages::default(),
    )
    .map_err(|e| invalid(e.to_string()))
}

pub(super) fn png_size(png: &[u8]) -> Result<(u32, u32)> {
    if png.len() < 33 || !png.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR") {
        return Err(invalid("sprite atlas PNG mismatch"));
    }
    let w = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let h = u32::from_be_bytes(png[20..24].try_into().unwrap());
    if !(1..=2048).contains(&w) || !(1..=2048).contains(&h) {
        return Err(invalid("sprite PNG bounds"));
    }
    Ok((w, h))
}
pub(super) fn verify_file(file: &GameFileRecord, bytes: &[u8]) -> Result<()> {
    if bytes.len() as u64 != file.byte_length || sha256_hex(bytes) != file.sha256 {
        return Err(invalid("game file integrity mismatch"));
    }
    Ok(())
}
impl AshfoxGameManifest {
    /// Check both files and all geometry before allocating a texture. The atlas
    /// takes ownership of the PNG without copying its buffer.
    pub fn read_sprite_atlas(&self, json: &[u8], png: Vec<u8>) -> Result<SpriteAtlas> {
        let record = self
            .sprite_atlas
            .as_ref()
            .ok_or_else(|| invalid("missing sprite atlas"))?;
        verify_file(&record.manifest, json)?;
        let mut doc: SpriteAtlas = serde_json::from_slice(json)?;
        if doc.format != "ashfox-sprite-atlas"
            || doc.version != 1
            || doc.uv_origin != "top-left"
            || doc.image != record.image.path
            || !(1..=2048).contains(&doc.width)
            || !(1..=2048).contains(&doc.height)
            || doc.filter != "nearest"
            || doc.padding > 16
        {
            return Err(invalid("invalid sprite atlas header"));
        }
        doc.validate_frames(self)?;
        doc.validate_slots()?;
        doc.validate_clips()?;
        doc.validate_bindings()?;
        verify_file(&record.image, &png)?;
        if png_size(&png)? != (doc.width, doc.height) {
            return Err(invalid("sprite atlas PNG mismatch"));
        }
        doc.png = png;
        Ok(doc)
    }
}

/// Load one shared atlas by its owning game manifest path, using Bevy's asset
/// dependency tracking and cancellation. Does not claim a generic JSON extension.
#[derive(Default, TypePath)]
pub struct SpriteAtlasLoader;
impl AssetLoader for SpriteAtlasLoader {
    type Asset = SpriteAtlas;
    type Settings = ();
    type Error = AshfoxManifestError;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        context: &mut LoadContext<'_>,
    ) -> Result<SpriteAtlas> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let path = context.path().clone_owned();
        let game = parse_game_manifest(&bytes, &path)?;
        game.load_atlas(context).await
    }
    fn extensions(&self) -> &[&str] {
        &[]
    }
}

#[cfg(feature = "client")]
#[path = "sprite_draw.rs"]
mod draw;
#[cfg(feature = "client")]
pub use draw::{SpriteDraw, SpriteView};

pub(super) async fn read_file(
    context: &mut LoadContext<'_>,
    file: &GameFileRecord,
) -> Result<Vec<u8>> {
    let at = resolve_manifest_relative(context.path(), &file.path)?;
    context
        .read_asset_bytes(at)
        .await
        .map_err(|e| invalid(e.to_string()))
}
impl AshfoxGameManifest {
    pub(super) async fn load_atlas(&self, context: &mut LoadContext<'_>) -> Result<SpriteAtlas> {
        let record = self
            .sprite_atlas
            .as_ref()
            .ok_or_else(|| invalid("missing sprite atlas"))?;
        let json = read_file(context, &record.manifest).await?;
        let png = read_file(context, &record.image).await?;
        let atlas = self.read_sprite_atlas(&json, png)?;
        #[cfg(feature = "client")]
        let atlas = {
            let mut atlas = atlas;
            atlas.texture = Some(context.add_labeled_asset("image", atlas.decode_image()?));
            atlas.png = Vec::new();
            atlas
        };
        Ok(atlas)
    }
}
