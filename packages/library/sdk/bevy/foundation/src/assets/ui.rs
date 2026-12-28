//! Load the optional UI sidecar by the owning manifest path.
use super::{
    AshfoxGameManifest, parse_game_manifest,
    sprite::{self, Rect, SpriteAtlas, present, read_file, verify_file},
};
use crate::assets::{AshfoxManifestError, invalid};
#[cfg(feature = "client")]
use bevy::prelude::{Color, Handle, Image, Sprite, Vec2};
use bevy::{
    asset::{Asset, AssetLoader, LoadContext, io::Reader},
    reflect::TypePath,
};
use serde::Deserialize;
use std::collections::BTreeMap;
type Result<T> = std::result::Result<T, AshfoxManifestError>;
#[path = "../../../../spec/bitmap.rs"]
mod bitmap;
pub use bitmap::{BitmapRun, Face, Ink};

/// A role in a delivered theme.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Role {
    /// Face key.
    pub font: String,
    /// Color key.
    pub color: String,
    /// Top, right, bottom and left insets.
    pub padding: [u32; 4],
    /// Atlas frame IDs by state.
    pub states: BTreeMap<String, String>,
}
/// Fully resolved style with zero values preserved.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Theme {
    /// Eight-bit RGBA values.
    pub colors: BTreeMap<String, [u8; 4]>,
    /// Authored pixel gaps.
    #[serde(default)]
    pub spacing: BTreeMap<String, u32>,
    /// Named styles.
    pub roles: BTreeMap<String, Role>,
}
/// Verified UI sidecar.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Tokens {
    version: u32,
    atlas: String,
    /// Preferred theme.
    pub default_theme: String,
    /// All shipped themes.
    pub themes: BTreeMap<String, Theme>,
    /// Shared font subsets.
    pub fonts: BTreeMap<String, Face>,
}
/// None means the pack has no UI. Malformed products fail asset loading.
#[derive(Asset, TypePath, Debug)]
pub struct UiProduct(pub Option<UiAssets>);
/// One shared set of textures, released with the last handle.
#[derive(Debug)]
pub struct UiAssets {
    /// Style and layout data.
    pub tokens: Tokens,
    /// Validated sprite frames.
    pub atlas: SpriteAtlas,
    #[cfg(feature = "client")]
    pages: BTreeMap<String, Handle<Image>>,
}
impl AshfoxGameManifest {
    /// Read and verify the sidecar before resolving any page paths.
    fn read_ui_tokens(&self, bytes: &[u8], atlas: &SpriteAtlas) -> Result<Tokens> {
        let tokens: Tokens = serde_json::from_slice(bytes)?;
        if tokens.version != 1
            || self
                .sprite_atlas
                .as_ref()
                .is_none_or(|a| a.manifest.path != tokens.atlas)
            || !tokens.themes.contains_key(&tokens.default_theme)
        {
            return Err(invalid("UI header"));
        }
        for theme in tokens.themes.values() {
            for role in theme.roles.values() {
                if !tokens.fonts.contains_key(&role.font)
                    || !theme.colors.contains_key(&role.color)
                    || !role.states.contains_key("normal")
                    || role.states.iter().any(|(state, id)| {
                        !matches!(
                            state.as_str(),
                            "normal" | "hover" | "pressed" | "focused" | "disabled"
                        ) || !atlas.sprites.contains_key(id)
                    })
                {
                    return Err(invalid("UI role"));
                }
            }
        }
        Ok(tokens)
    }
}
/// Asynchronous asset loader with manifest-relative dependencies.
#[derive(Default, TypePath)]
pub struct UiLoader;
impl AssetLoader for UiLoader {
    type Asset = UiProduct;
    type Settings = ();
    type Error = AshfoxManifestError;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        context: &mut LoadContext<'_>,
    ) -> Result<UiProduct> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let game = parse_game_manifest(&bytes, context.path())?;
        Ok(UiProduct(game.load_ui(context).await?))
    }
}
impl AshfoxGameManifest {
    /// Load UI from this manifest using the owning loader context. An absent sidecar allocates nothing.
    pub async fn load_ui(&self, context: &mut LoadContext<'_>) -> Result<Option<UiAssets>> {
        let Some(file) = &self.ui_tokens else {
            return Ok(None);
        };
        let atlas = self.load_atlas(context).await?;
        let bytes = read_file(context, file).await?;
        verify_file(file, &bytes)?;
        let mut tokens = self.read_ui_tokens(&bytes, &atlas)?;
        let mut sizes = BTreeMap::new();
        #[cfg(feature = "client")]
        let mut pages = BTreeMap::new();
        for face in tokens.fonts.values_mut() {
            for path in &face.pages {
                if sizes.contains_key(path) {
                    continue;
                }
                if !path.starts_with("shared/fonts/") || path.contains(['%', '?', '#']) {
                    return Err(invalid("UI page path"));
                }
                let file = self
                    .shared_textures
                    .iter()
                    .find(|f| f.path == *path)
                    .ok_or_else(|| invalid("unknown UI page"))?;
                let png = read_file(context, file).await?;
                verify_file(file, &png)?;
                sizes.insert(path.clone(), sprite::png_size(&png)?);
                #[cfg(feature = "client")]
                pages.insert(
                    path.clone(),
                    context.add_labeled_asset(
                        format!("font{}", pages.len()),
                        sprite::decode_png(&png)?,
                    ),
                );
            }
            face.validate(&sizes)?;
        }
        Ok(Some(UiAssets {
            tokens,
            atlas,
            #[cfg(feature = "client")]
            pages,
        }))
    }
}
#[cfg(feature = "client")]
impl UiAssets {
    /// Native sprites and top-left physical positions in painter order. Adjacent images batch in Bevy.
    pub fn draw(
        &self,
        run: &BitmapRun<'_>,
        origin: Vec2,
        scale: u32,
        tint: Color,
        clip: Option<bevy::math::Rect>,
    ) -> Result<Vec<(Sprite, Vec2)>> {
        use bevy::math::Rect;
        if scale == 0 {
            return Err(invalid("bitmap scale"));
        }
        let scale = scale as f32;
        let mut draws = Vec::with_capacity(run.ink.len());
        for ink in &run.ink {
            let p = ink.source;
            let min = origin + Vec2::new(ink.x as f32, ink.y as f32) * scale;
            let bounds = Rect::from_corners(min, min + Vec2::new(p.w as f32, p.h as f32) * scale);
            let dest = clip.map_or(bounds, |c| c.intersect(bounds));
            if dest.is_empty() {
                continue;
            }
            let uv = Vec2::new(p.x as f32, p.y as f32) + (dest.min - min) / scale;
            let image = self
                .pages
                .get(ink.page)
                .ok_or_else(|| invalid("unknown UI page"))?
                .clone();
            draws.push((
                Sprite {
                    image,
                    color: tint,
                    rect: Some(Rect::from_corners(uv, uv + dest.size() / scale)),
                    custom_size: Some(dest.size()),
                    ..Default::default()
                },
                dest.min,
            ));
        }
        Ok(draws)
    }
}
