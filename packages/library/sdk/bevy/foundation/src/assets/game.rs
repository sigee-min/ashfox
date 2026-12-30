//! Game asset catalog (`manifest.json`) schema, validation, and async `AssetLoader`.

#[path = "impact.rs"]
pub mod impact;
#[path = "sprite.rs"]
pub mod sprite;
#[path = "ui.rs"]
pub mod ui;
use super::{
    AshfoxManifestError, check_non_empty, check_positive_finite, invalid, resolve_manifest_relative,
};
use crate::AssetKey;
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::reflect::TypePath;
use serde::Deserialize;
use serde_json::Value;

pub use ashfox_spatial::{GAME_ASSETS_FORMAT, GAME_ASSETS_VERSION};

const SOUND_SAMPLE_RATE: u32 = 48_000;
const SOUND_MAX_FRAMES: u32 = 1_440_000;
const SOUND_MIN_LOOP_FRAMES: u32 = 2_400;
const CROWD_BAT_VERSION: u32 = 2;
const CROWD_TEXELS_PER_BONE: u32 = 3;
const CROWD_MAX_FPS: u32 = 120;

pub use ashfox_spatial::GameFileRecord;

/// Files owned by the shared sprite atlas.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameSpriteAtlasWire {
    /// PNG sampled by every visible frame.
    pub image: GameFileRecord,
    /// Frame geometry and clip timing.
    pub manifest: GameFileRecord,
}

/// Borrowed host view of one validated sound variant.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameSoundVariant<'a> {
    /// Stable authored variant identity.
    pub id: &'a str,
    /// Manifest-relative media path.
    pub file: &'a str,
    /// Duration in seconds.
    pub duration_seconds: f64,
    /// PCM frames per second.
    pub sample_rate: u32,
    /// Mono or stereo.
    pub channels: u8,
    /// Delivered frame count.
    pub frames: u32,
    /// Baked range in the delivered file.
    pub playback: GameSoundPlayback,
    /// Streaming intent resolved by the pack producer.
    pub stream: bool,
    /// Codec override for streamed media.
    #[serde(default, borrow)]
    pub codec: Option<&'a str>,
}

/// Playback bounds in PCM frames.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum GameSoundPlayback {
    /// Play once.
    Oneshot {},
    /// Repeat the half-open range.
    #[serde(rename_all = "camelCase")]
    Loop {
        /// First included frame.
        start_frame: u32,
        /// First excluded frame.
        end_frame: u32,
    },
}

/// Enclosing bounds at rest in model metres, for broad rejection only.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameBounds {
    /// Lower corner.
    pub min: [f64; 3],
    /// Upper corner.
    pub max: [f64; 3],
}

pub use ashfox_spatial::{GameSolid, GameSpace, SpaceRole};
/// Animation available for access.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameModelClip {
    /// Authored action.
    pub name: String,
    /// Native animation identifier shared by aliases.
    pub clip_id: String,
    /// Length in seconds.
    pub duration_seconds: f64,
}

pub use ashfox_pose::{GameHitZone, HitShape};

pub use ashfox_spatial::ColliderProfile;

/// Asset collision and verified access.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameColliderSet {
    /// Model category.
    pub profile: ColliderProfile,
    /// Broad rejection at rest.
    pub aabb: GameBounds,
    /// Exact occupied parts.
    pub colliders: Vec<GameSolid>,
    /// Verified attachment frames.
    #[serde(default)]
    pub spaces: Vec<GameSpace>,
    /// Damage regions.
    #[serde(default)]
    pub hitzones: Vec<GameHitZone>,
}

impl GameColliderSet {
    fn valid(&self, clips: &[GameModelClip]) -> bool {
        self.aabb
            .min
            .iter()
            .zip(self.aabb.max)
            .all(|(&lo, hi)| lo <= hi)
            && self.colliders.iter().all(|part| match part {
                GameSolid::Box { bone, min, max } => {
                    !bone.is_empty() && min.iter().zip(max).all(|(a, b)| a < b)
                }
                GameSolid::Convex { bone, vertices } => !bone.is_empty() && vertices.len() >= 4,
            })
            && GameSpace::valid_list(&self.spaces)
            && self.spaces.iter().all(|s| {
                s.clip.as_ref().is_none_or(|name| {
                    clips
                        .iter()
                        .any(|c| c.name == *name && s.time <= c.duration_seconds)
                })
            })
    }
}

pub use ashfox_spatial::{
    ModelBlock, ModelStates, PackBlock, PackBlocks, PartMotion, StateCue, StateCueKind, StatePart,
    StatePose, StateTransition,
};
/// Declared rig and its mountable providers.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameRig {
    /// Rig contract name.
    pub contract: String,
    /// Unique mountable anchor identities.
    pub slots: Vec<String>,
}
impl GameRig {
    /// Require unique, named mount points.
    pub fn valid(&self) -> bool {
        let mut seen = HashSet::new();
        !self.contract.is_empty() && self.slots.iter().all(|s| !s.is_empty() && seen.insert(s))
    }
}
/// Equipment compatibility authored on an armor asset.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameArmor {
    /// Required rig contract.
    pub rig: String,
    /// Required equipment socket.
    pub slot: String,
    /// Positive model-unit clearance.
    pub clearance_u: f64,
    /// Optional armor set.
    #[serde(default, deserialize_with = "sprite::present")]
    pub set_id: Option<String>,
}
impl GameArmor {
    /// Check the same constraints for GLB and game delivery.
    pub fn valid(&self) -> bool {
        !self.rig.is_empty()
            && !self.slot.is_empty()
            && self.clearance_u.is_finite()
            && self.clearance_u > 0.
            && self.set_id.as_ref().is_none_or(|id| !id.is_empty())
    }
}
/// Closed per-kind entry inside `manifest.json` (`GAME_ASSET_WIRES`).
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub enum GameAssetEntry {
    /// Exported glTF model asset.
    #[serde(rename_all = "camelCase")]
    Model {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Must be finite and `> 0`.
        units_per_meter: f64,
        /// Held local poses with directed one-shots.
        #[serde(default, deserialize_with = "sprite::present")]
        states: Option<std::sync::Arc<ModelStates>>,
        /// Static rigid mesh ranges and committed collision shapes.
        #[serde(default, deserialize_with = "sprite::present")]
        block: Option<std::sync::Arc<ModelBlock>>,
        /// Baked clip descriptors.
        clips: Vec<GameModelClip>,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// Physical solids in local metres.
        colliders: Box<GameColliderSet>,
        /// Optional damage state payload.
        #[serde(default)]
        damage_state: Option<Value>,
        /// Optional rig contract payload.
        #[serde(default, deserialize_with = "sprite::present")]
        rig: Option<GameRig>,
        /// Optional armor slot payload.
        #[serde(default, deserialize_with = "sprite::present")]
        armor: Option<GameArmor>,
        /// Optional crowd BAT payload.
        #[serde(default)]
        crowd: Option<Box<GameCrowd>>,
    },
    /// Exported structure asset.
    #[serde(rename_all = "camelCase")]
    Structure {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Physical solids in local metres.
        colliders: Box<GameColliderSet>,
        /// Relative structure metadata path.
        meta: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Must be `1`.
        units_per_block: u32,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// Positive integer 3-tuple `[x, y, z]`.
        size: [u32; 3],
        /// Number of interior zones.
        zone_count: u32,
        /// Number of lights.
        light_count: u32,
        /// Number of interactables.
        interactable_count: u32,
    },
    /// Exported sprite asset.
    #[serde(rename_all = "camelCase")]
    Sprite {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative image path.
        #[serde(default, deserialize_with = "sprite::present")]
        image: Option<String>,
        /// Pixel width (`>= 1`).
        width: u32,
        /// Pixel height (`>= 1`).
        height: u32,
        /// Pixels per world meter (`> 0`).
        pixels_per_unit: f64,
        /// `"nearest"` or `"linear"`.
        #[serde(default, deserialize_with = "sprite::present")]
        filter: Option<String>,
        /// Optional 9-slice margins.
        #[serde(default)]
        nine_slice: Option<Value>,
    },
    /// Exported VFX asset.
    #[serde(rename_all = "camelCase")]
    Vfx {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative glTF/GLB path.
        model: String,
        /// Client model loaded from the verified GLB of this entry.
        #[cfg(feature = "client")]
        #[serde(skip)]
        loaded: bevy::asset::Handle<bevy::gltf::Gltf>,
        /// Relative VFX spec path.
        vfx_spec: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// `"once"` or `"loop"`.
        #[serde(rename = "loop")]
        loop_mode: String,
        /// Duration in seconds (`> 0`).
        duration_seconds: f64,
        /// Receiver mark onset in seconds from effect start.
        mark_start_seconds: f64,
    },
    /// A published regional world.
    #[serde(rename_all = "camelCase")]
    World {
        /// Unique asset identifier.
        id: AssetKey,
        /// The one record of the world's `current.json`; the index of the generation it names
        /// lists every other file.
        files: Vec<GameFileRecord>,
        /// Relative path of `current.json`.
        meta: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
    },
    /// Exported sound asset.
    #[serde(rename_all = "camelCase")]
    Sound {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// `"wav"` or `"ogg"`.
        codec: String,
        /// Non-empty variants array.
        variants: Vec<Value>,
    },
}

impl GameAssetEntry {
    /// Read the selected variant by manifest index. With native audio enabled, observe
    /// the admission decision without starting a second player. Otherwise the host
    /// owns playback, cancellation and teardown.
    pub fn sound_variant(&self, index: usize) -> Option<GameSoundVariant<'_>> {
        let Self::Sound { variants, .. } = self else {
            return None;
        };
        GameSoundVariant::deserialize(variants.get(index)?).ok()
    }

    /// Untrimmed dimensions in metres for host placement, independent of the block grid.
    pub fn sprite_world_size(&self) -> Option<[f64; 2]> {
        let Self::Sprite {
            width,
            height,
            pixels_per_unit,
            ..
        } = self
        else {
            return None;
        };
        Some([
            f64::from(*width) / pixels_per_unit,
            f64::from(*height) / pixels_per_unit,
        ])
    }

    /// Returns the asset's typed [`AssetKey`].
    pub fn id(&self) -> &AssetKey {
        match self {
            Self::Model { id, .. }
            | Self::Structure { id, .. }
            | Self::Sprite { id, .. }
            | Self::Vfx { id, .. }
            | Self::World { id, .. }
            | Self::Sound { id, .. } => id,
        }
    }

    /// Returns the asset's owned file records.
    pub fn files(&self) -> &[GameFileRecord] {
        match self {
            Self::Model { files, .. }
            | Self::Structure { files, .. }
            | Self::Sprite { files, .. }
            | Self::Vfx { files, .. }
            | Self::World { files, .. }
            | Self::Sound { files, .. } => files,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GameAssetsWire {
    format: String,
    version: u32,
    #[serde(default)]
    shared_textures: Option<Vec<GameFileRecord>>,
    #[serde(default)]
    sprite_atlas: Option<GameSpriteAtlasWire>,
    #[serde(default, deserialize_with = "sprite::present")]
    impacts: Option<GameFileRecord>,
    #[serde(default, deserialize_with = "sprite::present")]
    ui_tokens: Option<GameFileRecord>,
    assets: Vec<GameAssetEntry>,
}

/// Where the manifest says a regional world is published.
#[derive(Debug, Clone)]
pub struct AshfoxWorldEntry {
    /// Pack models, including those absent at spawn.
    pub blocks: PackBlocks,
    /// The world's `current.json`.
    pub current: AssetPath<'static>,
    /// Digest the manifest records for it; other bytes are a newer or a broken world.
    pub sha256: String,
}

/// Validated `manifest.json` (`ashfox-game-assets`) asset with resolved dependency paths.
#[derive(Asset, TypePath, Debug, Clone)]
pub struct AshfoxGameManifest {
    /// Owning manifest format discriminator (`"ashfox-game-assets"`).
    pub format: String,
    /// Schema version (`1`).
    pub version: u32,
    /// All validated block models, even for packs without a world entry.
    pub blocks: PackBlocks,
    /// Validated asset entries.
    pub assets: Vec<GameAssetEntry>,
    /// Optional lazy response table relative to this manifest.
    pub impacts: Option<GameFileRecord>,
    /// Optional UI sidecar, relative to this manifest.
    pub ui_tokens: Option<GameFileRecord>,
    /// File records for shared textures, including baked font pages.
    pub shared_textures: Vec<GameFileRecord>,
    /// Atlas files relative to this manifest.
    pub sprite_atlas: Option<GameSpriteAtlasWire>,
    /// Shared texture dependency paths resolved relative to the owning manifest.
    pub shared_texture_paths: Vec<AssetPath<'static>>,
    /// All asset dependency paths resolved relative to the owning manifest.
    pub resolved_dependencies: HashMap<AssetKey, Vec<AssetPath<'static>>>,
    /// The regional worlds of the pack; loading the manifest loads none of them.
    pub worlds: HashMap<AssetKey, AshfoxWorldEntry>,
}

impl AshfoxGameManifest {
    /// Look up a dependency by its manifest-relative name, including for labeled assets.
    pub fn file(&self, entry: &GameAssetEntry, name: &str) -> Option<AssetPath<'static>> {
        let i = entry.files().iter().position(|file| file.path == name)?;
        self.resolved_dependencies.get(entry.id())?.get(i).cloned()
    }
}

fn validate_files(
    owner: &AssetPath<'_>,
    files: &[GameFileRecord],
    label: &str,
) -> Result<Vec<AssetPath<'static>>, AshfoxManifestError> {
    if files.is_empty() {
        return Err(invalid(format!("{label} must be non-empty")));
    }
    let mut out = Vec::with_capacity(files.len());
    for (i, rec) in files.iter().enumerate() {
        check_non_empty(&rec.sha256, &format!("{label}[{i}].sha256"))?;
        out.push(resolve_manifest_relative(owner, &rec.path)?);
    }
    Ok(out)
}

/// A game manifest adds the two delivery paths to the BAT sidecar.
#[derive(Debug, Clone, Deserialize)]
pub struct GameCrowd {
    /// Texture payload path.
    pub texture: String,
    /// Metadata sidecar path.
    pub meta: String,
    /// The manifest supports the full safe integer range.
    #[serde(flatten)]
    pub bat: BatMetadata<u64>,
}

/// One action's contiguous rows in the bone animation texture.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BatClip {
    /// Animation index.
    pub id: usize,
    /// Exported animation name.
    pub clip_id: String,
    /// First row.
    pub start_row: u64,
    /// Number of rows.
    pub frame_count: u64,
    /// Clip duration.
    pub duration_seconds: f64,
    /// Playback mode.
    pub r#loop: String,
}

impl BatClip {
    /// Fractional row at the given local time.
    pub fn frame(&self, time: f32) -> f32 {
        let last = (self.frame_count - 1) as f32;
        self.start_row as f32
            + last * (time / (self.duration_seconds as f32).max(0.0001)).clamp(0., 1.)
    }
}

/// BAT header with dimensions in manifest or device units.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BatMetadata<T> {
    schema_version: u32,
    /// Joints per frame.
    pub bone_count: T,
    texels_per_bone: u32,
    /// Texels per frame.
    pub width: T,
    /// Total rows.
    pub height: T,
    /// Sampling frequency.
    pub fps: u32,
    format: String,
    /// Skin normal correction.
    pub normal_scale: Option<[f32; 3]>,
    /// Action to frame range.
    pub clips: HashMap<String, BatClip>,
}

impl<T: Into<u64> + Copy> BatMetadata<T> {
    fn validate(&self, label: &str) -> Result<(), String> {
        const MAX: u64 = 9_007_199_254_740_991;
        if self.schema_version != CROWD_BAT_VERSION {
            return Err(format!("{label}.schemaVersion must be {CROWD_BAT_VERSION}"));
        }
        if self.texels_per_bone != CROWD_TEXELS_PER_BONE {
            return Err(format!(
                "{label}.texelsPerBone must be {CROWD_TEXELS_PER_BONE}"
            ));
        }
        if self.format != "rgba16f" {
            return Err(format!("{label}.format must be rgba16f"));
        }
        let width = self.width.into();
        let height = self.height.into();
        if !(1..=MAX).contains(&width)
            || self
                .bone_count
                .into()
                .checked_mul(u64::from(CROWD_TEXELS_PER_BONE))
                != Some(width)
        {
            return Err(format!(
                "{label}.width must equal boneCount * {CROWD_TEXELS_PER_BONE}"
            ));
        }
        if !(1..=MAX).contains(&height) {
            return Err(format!("{label}.height is not a valid count"));
        }
        if !(1..=CROWD_MAX_FPS).contains(&self.fps) {
            return Err(format!("{label}.fps must be in 1..={CROWD_MAX_FPS}"));
        }
        if self
            .normal_scale
            .is_some_and(|s| s.iter().any(|v| !v.is_finite() || *v < 0.))
        {
            return Err(format!(
                "{label}.normalScale must be finite and non-negative"
            ));
        }
        for (name, clip) in &self.clips {
            if clip.id as u64 > MAX {
                return Err(format!("{label}.clips.{name}.id is not a valid index"));
            }
            if clip.clip_id.is_empty() {
                return Err(format!("{label}.clips.{name}.clipId is empty"));
            }
            if !clip.duration_seconds.is_finite() || clip.duration_seconds < 0. {
                return Err(format!("{label}.clips.{name}.durationSeconds is invalid"));
            }
            if !matches!(clip.r#loop.as_str(), "loop" | "once" | "hold_on_last_frame") {
                return Err(format!("{label}.clips.{name}.loop is invalid"));
            }
            if clip.frame_count == 0 || clip.frame_count > MAX {
                return Err(format!(
                    "{label}.clips.{name}.frameCount is not a valid count"
                ));
            }
            if clip.start_row > MAX {
                return Err(format!(
                    "{label}.clips.{name}.startRow is not a valid index"
                ));
            }
            if clip
                .start_row
                .checked_add(clip.frame_count)
                .is_none_or(|end| end > height)
            {
                return Err(format!(
                    "{label}.clips.{name} exceeds BAT texture height {height}"
                ));
            }
        }
        Ok(())
    }
}

impl BatMetadata<u32> {
    /// Read a regional BAT sidecar before requesting its texture payload.
    pub fn read(bytes: &[u8]) -> Result<Self, String> {
        let meta: Self = serde_json::from_slice(bytes).map_err(|e| format!("BAT metadata: {e}"))?;
        meta.validate("BAT")?;
        Ok(meta)
    }
}

fn validate_sound_variants(
    owner: &AssetPath<'_>,
    codec: &str,
    variants: &[Value],
    label: &str,
) -> Result<(), AshfoxManifestError> {
    if !matches!(codec, "wav" | "ogg") {
        return Err(invalid(format!("{label}.codec must be 'wav' or 'ogg'")));
    }
    if variants.is_empty() {
        return Err(invalid(format!("{label}.variants must be non-empty")));
    }
    let mut seen = HashSet::new();
    for (i, raw) in variants.iter().enumerate() {
        let v = GameSoundVariant::deserialize(raw)?;
        check_non_empty(v.id, &format!("{label}.variants[{i}].id"))?;
        if !seen.insert(v.id) {
            return Err(invalid(format!(
                "{label}.variants[{i}] duplicates id '{}'",
                v.id
            )));
        }
        resolve_manifest_relative(owner, v.file)?;
        if v.sample_rate != SOUND_SAMPLE_RATE
            || !matches!(v.channels, 1 | 2)
            || v.frames == 0
            || v.frames > SOUND_MAX_FRAMES
        {
            return Err(invalid(format!(
                "{label}.variants[{i}] has invalid PCM bounds"
            )));
        }
        check_positive_finite(
            v.duration_seconds,
            &format!("{label}.variants[{i}].durationSeconds"),
        )?;
        if (v.duration_seconds * f64::from(SOUND_SAMPLE_RATE)).round() as u32 != v.frames {
            return Err(invalid(format!(
                "{label}.variants[{i}].durationSeconds disagrees with frames"
            )));
        }
        if let GameSoundPlayback::Loop {
            start_frame,
            end_frame,
        } = v.playback
            && (start_frame != 0 || end_frame != v.frames || v.frames < SOUND_MIN_LOOP_FRAMES)
        {
            return Err(invalid(format!(
                "{label}.variants[{i}].playback loop bounds invalid"
            )));
        }
        if let Some(ov) = v.codec
            && (ov != "ogg" || codec != "wav" || !v.stream)
        {
            return Err(invalid(format!(
                "{label}.variants[{i}].codec override invalid"
            )));
        }
    }
    Ok(())
}

fn validate_entry(
    owner: &AssetPath<'_>,
    entry: &GameAssetEntry,
    label: &str,
    worlds: &mut HashMap<AssetKey, AshfoxWorldEntry>,
) -> Result<(), AshfoxManifestError> {
    match entry {
        GameAssetEntry::Model {
            model,
            coordinate_system,
            units_per_meter,
            required_extensions,
            clips,
            colliders,
            rig,
            armor,
            crowd,
            ..
        } => {
            if rig.as_ref().is_some_and(|r| !r.valid())
                || armor.as_ref().is_some_and(|a| !a.valid())
            {
                return Err(invalid(format!("{label} invalid equipment")));
            }
            if coordinate_system != "gltf2" {
                return Err(invalid(format!("{label}.coordinateSystem must be 'gltf2'")));
            }
            check_positive_finite(*units_per_meter, &format!("{label}.unitsPerMeter"))?;
            if clips
                .iter()
                .any(|c| c.name.is_empty() || c.clip_id.is_empty() || c.duration_seconds < 0.)
                || !colliders.valid(clips)
            {
                return Err(invalid(format!(
                    "{label} invalid clip or collision geometry"
                )));
            }
            ashfox_pose::validate_hit_zones(&colliders.hitzones)
                .map_err(|reason| invalid(format!("{label}.colliders.{reason}")))?;
            resolve_manifest_relative(owner, model)?;
            for ext in required_extensions {
                check_non_empty(ext, &format!("{label}.requiredExtensions[]"))?;
            }
            if let Some(c) = crowd {
                check_non_empty(&c.texture, &format!("{label}.crowd.texture"))?;
                check_non_empty(&c.meta, &format!("{label}.crowd.meta"))?;
                c.bat.validate(&format!("{label}.crowd")).map_err(invalid)?;
            }
        }
        GameAssetEntry::Structure {
            model,
            meta,
            coordinate_system,
            units_per_block,
            colliders,
            size,
            ..
        } => {
            if coordinate_system != "gltf2" || *units_per_block != 1 {
                return Err(invalid(format!("{label} invalid gltf2/unitsPerBlock")));
            }
            if !colliders.valid(&[])
                || !matches!(colliders.profile, ColliderProfile::Prop)
                || !colliders.hitzones.is_empty()
                || !colliders.spaces.is_empty()
                || !colliders.colliders.iter().all(|part| match part {
                    GameSolid::Box { bone, .. } | GameSolid::Convex { bone, .. } => bone == "root",
                })
            {
                return Err(invalid(format!("{label} invalid collision geometry")));
            }
            if size.contains(&0) {
                return Err(invalid(format!("{label}.size dimensions must be >= 1")));
            }
            resolve_manifest_relative(owner, model)?;
            resolve_manifest_relative(owner, meta)?;
        }
        GameAssetEntry::Sprite {
            image,
            width,
            height,
            pixels_per_unit,
            filter,
            nine_slice,
            ..
        } => {
            if *width == 0
                || *height == 0
                || !matches!(
                    (image, filter.as_deref()),
                    (Some(_), Some("nearest" | "linear")) | (None, None)
                )
            {
                return Err(invalid(format!("{label} invalid sprite bounds or filter")));
            }
            check_positive_finite(*pixels_per_unit, &format!("{label}.pixelsPerUnit"))?;
            if let Some(path) = image {
                resolve_manifest_relative(owner, path)?;
            }
            if let Some(ns) = nine_slice {
                let obj = ns
                    .as_object()
                    .ok_or_else(|| invalid(format!("{label}.nineSlice must be an object")))?;
                let get_side = |k: &str| obj.get(k).and_then(Value::as_u64).unwrap_or(u64::MAX);
                if get_side("left").saturating_add(get_side("right")) >= u64::from(*width)
                    || get_side("top").saturating_add(get_side("bottom")) >= u64::from(*height)
                {
                    return Err(invalid(format!(
                        "{label}.nineSlice exceeds sprite dimensions"
                    )));
                }
            }
        }
        GameAssetEntry::Vfx {
            model,
            vfx_spec,
            coordinate_system,
            loop_mode,
            duration_seconds,
            mark_start_seconds,
            ..
        } => {
            if coordinate_system != "gltf2" || !matches!(loop_mode.as_str(), "once" | "loop") {
                return Err(invalid(format!(
                    "{label} invalid vfx coordinateSystem or loop"
                )));
            }
            check_positive_finite(*duration_seconds, &format!("{label}.durationSeconds"))?;
            if !mark_start_seconds.is_finite() || *mark_start_seconds < 0. {
                return Err(invalid(format!("{label} invalid markStartSeconds")));
            }
            resolve_manifest_relative(owner, model)?;
            resolve_manifest_relative(owner, vfx_spec)?;
        }
        GameAssetEntry::World {
            id,
            files,
            meta,
            coordinate_system,
        } => {
            if coordinate_system != "gltf2" {
                return Err(invalid(format!("{label}.coordinateSystem must be 'gltf2'")));
            }
            let [record] = files.as_slice() else {
                return Err(invalid(format!("{label}.files must record meta alone")));
            };
            if record.path != *meta || !meta.ends_with("current.json") {
                return Err(invalid(format!(
                    "{label}.meta must be its recorded current.json"
                )));
            }
            let current = resolve_manifest_relative(owner, meta)?;
            let sha256 = record.sha256.clone();
            worlds.insert(
                id.clone(),
                AshfoxWorldEntry {
                    current,
                    sha256,
                    blocks: Default::default(),
                },
            );
        }
        GameAssetEntry::Sound {
            codec, variants, ..
        } => validate_sound_variants(owner, codec, variants, label)?,
    }
    Ok(())
}

fn check_state_links(assets: &[GameAssetEntry]) -> Result<PackBlocks, AshfoxManifestError> {
    let mut blocks = Vec::new();
    let mut bindings = HashMap::new();
    for a in assets {
        let kind = match a {
            GameAssetEntry::Sound { variants, .. } if StateCueKind::one_shot(variants) => {
                StateCueKind::Sound
            }
            GameAssetEntry::Vfx { loop_mode, .. } if loop_mode == "once" => StateCueKind::Vfx,
            _ => continue,
        };
        bindings.insert(a.id().as_str(), kind);
    }
    for asset in assets {
        let GameAssetEntry::Model {
            states,
            colliders,
            block,
            model,
            ..
        } = asset
        else {
            continue;
        };
        blocks.extend(PackBlock::resolve(
            asset.id().as_str(),
            model,
            &colliders.profile,
            block.as_ref(),
            states.as_ref(),
            |i, name| assets.get(i).is_some_and(|a| a.id().as_str() == name),
            |c| bindings.get(c.name.as_str()) == Some(&c.kind),
        )?);
        for name in colliders.spaces.iter().filter_map(|s| s.state.as_ref()) {
            if !states
                .as_ref()
                .is_some_and(|t| t.poses.iter().any(|p| p.name == *name))
            {
                return Err(invalid("Unknown access state"));
            }
        }
    }
    Ok(blocks.into())
}

/// Decode and validate a game product relative to its manifest path.
pub fn parse_game_manifest(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxGameManifest, AshfoxManifestError> {
    if owner.path().file_name().and_then(|n| n.to_str()) != Some("manifest.json") {
        return Err(invalid(format!(
            "AshfoxGameManifestLoader only accepts 'manifest.json', got '{}'",
            owner.path().display()
        )));
    }
    let wire: GameAssetsWire = serde_json::from_slice(bytes)?;
    if wire.format != GAME_ASSETS_FORMAT {
        return Err(invalid(format!(
            "manifest format must be '{GAME_ASSETS_FORMAT}', got '{}'",
            wire.format
        )));
    }
    if wire.version != GAME_ASSETS_VERSION {
        return Err(invalid(format!(
            "manifest version must be {GAME_ASSETS_VERSION}, got {}",
            wire.version
        )));
    }
    let shared_texture_paths = match wire.shared_textures {
        Some(ref list) => validate_files(owner, list, "sharedTextures")?,
        None => Vec::new(),
    };
    if let Some(ref atlas) = wire.sprite_atlas {
        atlas.validate_paths()?;
        let mut owned = wire
            .assets
            .iter()
            .flat_map(GameAssetEntry::files)
            .chain(wire.shared_textures.iter().flatten());
        if owned.any(|f| {
            f.path.eq_ignore_ascii_case(&atlas.image.path)
                || f.path.eq_ignore_ascii_case(&atlas.manifest.path)
        }) {
            return Err(invalid("conflicting sprite atlas file ownership"));
        }
        check_non_empty(&atlas.image.sha256, "spriteAtlas.image.sha256")?;
        check_non_empty(&atlas.manifest.sha256, "spriteAtlas.manifest.sha256")?;
        resolve_manifest_relative(owner, &atlas.image.path)?;
        resolve_manifest_relative(owner, &atlas.manifest.path)?;
    }
    for (record, path) in [
        (&wire.impacts, "impacts.json"),
        (&wire.ui_tokens, "ui/tokens.json"),
    ] {
        let Some(file) = record else { continue };
        if file.path != path
            || (path == "ui/tokens.json"
                && (wire.sprite_atlas.is_none()
                    || file.byte_length == 0
                    || file.byte_length > 9_007_199_254_740_991))
            || file.sha256.len() != 64
            || !file
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || wire
                .assets
                .iter()
                .flat_map(GameAssetEntry::files)
                .chain(wire.shared_textures.iter().flatten())
                .any(|f| f.path.eq_ignore_ascii_case(&file.path))
        {
            return Err(invalid("invalid or conflicting sidecar file"));
        }
        resolve_manifest_relative(owner, &file.path)?;
    }
    if wire.assets.is_empty() {
        return Err(invalid("manifest.assets must be non-empty"));
    }
    let mut seen_ids = HashSet::new();
    let mut resolved_dependencies = HashMap::new();
    let mut worlds = HashMap::new();
    for (i, entry) in wire.assets.iter().enumerate() {
        let label = format!("assets[{i}]");
        let id = entry.id();
        if !seen_ids.insert(id.clone()) {
            return Err(invalid(format!("{label} duplicates asset id '{id}'")));
        }
        let deps = if let GameAssetEntry::Sprite {
            image: None,
            nine_slice,
            files,
            ..
        } = entry
        {
            if wire.sprite_atlas.is_none() || nine_slice.is_some() || !files.is_empty() {
                return Err(invalid("invalid atlas sprite"));
            }
            Vec::new()
        } else {
            validate_files(owner, entry.files(), &format!("{label}.files"))?
        };
        validate_entry(owner, entry, &label, &mut worlds)?;
        resolved_dependencies.insert(id.clone(), deps);
    }
    let blocks = check_state_links(&wire.assets)?;
    for entry in worlds.values_mut() {
        entry.blocks = blocks.clone();
    }
    Ok(AshfoxGameManifest {
        blocks,
        format: wire.format,
        version: wire.version,
        assets: wire.assets,
        impacts: wire.impacts,
        ui_tokens: wire.ui_tokens,
        shared_textures: wire.shared_textures.unwrap_or_default(),
        sprite_atlas: wire.sprite_atlas,
        shared_texture_paths,
        resolved_dependencies,
        worlds,
    })
}

async fn verified_model(
    context: &mut LoadContext<'_>,
    path: &AssetPath<'_>,
    record: &GameFileRecord,
) -> Result<Vec<u8>, AshfoxManifestError> {
    let bytes = context
        .read_asset_bytes(path.clone_owned())
        .await
        .map_err(|e| invalid(format!("{path}: {e}")))?;
    if bytes.len() as u64 != record.byte_length || super::sha256_hex(&bytes) != record.sha256 {
        return Err(invalid(format!("{path}: model integrity")));
    }
    Ok(bytes)
}

#[cfg(feature = "client")]
async fn bind_effects(
    pack: &mut AshfoxGameManifest,
    context: &mut LoadContext<'_>,
) -> Result<(), AshfoxManifestError> {
    for entry in &mut pack.assets {
        let GameAssetEntry::Vfx {
            id,
            model,
            files,
            loaded,
            ..
        } = entry
        else {
            continue;
        };
        let i = files
            .iter()
            .position(|f| &f.path == model)
            .ok_or_else(|| invalid(format!("missing effect {model}")))?;
        let path = &pack.resolved_dependencies[id][i];
        let bytes = verified_model(context, path, &files[i]).await?;
        let normalized = crate::normalize_glb(&bytes, &path.to_string(), &Default::default())
            .map_err(|e| invalid(e.to_string()))?;
        let mut reader = bevy::asset::io::VecReader::new(normalized.bytes);
        let asset = context
            .load_builder()
            .load_value_from_reader::<bevy::gltf::Gltf>(path.clone_owned(), &mut reader)
            .await
            .map_err(|e| invalid(format!("{path}: {e}")))?;
        *loaded = context.add_loaded_labeled_asset(format!("effect/{}", id.as_str()), asset);
    }
    Ok(())
}

pub(super) async fn load_bound_pack(
    bytes: &[u8],
    owner: &AssetPath<'_>,
    context: &mut LoadContext<'_>,
) -> Result<AshfoxGameManifest, AshfoxManifestError> {
    let mut pack = parse_game_manifest(bytes, owner)?;
    #[cfg(feature = "client")]
    bind_effects(&mut pack, context).await?;
    if pack.blocks.iter().all(PackBlock::ready) {
        return Ok(pack);
    }
    let mut blocks = pack.blocks.to_vec();
    for block in blocks.iter_mut().filter(|b| !b.ready()) {
        let name = block.name.clone();
        let missing = || invalid(format!("invalid switch binding {name}"));
        let entry = pack
            .assets
            .iter()
            .find(|a| a.id().as_str() == block.name)
            .ok_or_else(missing)?;
        let path = pack.file(entry, &block.model).ok_or_else(missing)?;
        let file = entry
            .files()
            .iter()
            .find(|f| f.path == block.model)
            .ok_or_else(missing)?;
        let model = verified_model(context, &path, file).await?;
        block
            .bind_switch(&model)
            .map_err(|e| invalid(e.to_string()))?;
    }
    pack.blocks = blocks.into();
    for entry in pack.worlds.values_mut() {
        entry.blocks = pack.blocks.clone();
    }
    Ok(pack)
}

/// Custom async [`AssetLoader`] for `manifest.json` (`ashfox-game-assets`).
///
/// Registers no bare `.json` extension so unrelated JSON files are never captured.
#[derive(Default, TypePath)]
pub struct AshfoxGameManifestLoader;

impl AssetLoader for AshfoxGameManifestLoader {
    type Asset = AshfoxGameManifest;
    type Settings = ();
    type Error = AshfoxManifestError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        load_bound_pack(&bytes, &load_context.path().clone_owned(), load_context).await
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}
