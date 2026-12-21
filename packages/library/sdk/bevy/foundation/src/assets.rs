//! Asynchronous, fail-closed Bevy `AssetLoader`s for Ashfox manifests and chunk metadata.
//!
//! Mirrors the canonical wire contracts in `packages/library/sdk/spec/gameManifest.ts`,
//! `packages/library/sdk/spec/worldManifest.ts`, and `worldChunk.ts` (`WorldChunkMeta`).
//! All I/O and JSON decoding run inside `AssetLoader::load` off the main thread.
//! No bare `.json` extension is registered so unrelated JSON assets are never captured.

use crate::{
    AshfoxSet, AshfoxWorldPhase, AssetKey, ChunkCoord, WorldChunkFileKind, configure_ashfox_sets,
};
use bevy::app::{App, Plugin, Update};
use bevy::asset::io::Reader;
use bevy::asset::{
    Asset, AssetApp, AssetEvent, AssetId, AssetLoadFailedEvent, AssetLoader, AssetPath,
    AssetServer, Handle, LoadContext, LoadState, RecursiveDependencyLoadState, UntypedAssetId,
    UntypedAssetLoadFailedEvent, UntypedHandle,
};
use bevy::ecs::component::Component;
use bevy::ecs::event::Event;
use bevy::ecs::lifecycle::Remove;
use bevy::ecs::message::MessageReader;
use bevy::ecs::observer::On;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Res, ResMut};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::reflect::TypePath;
use bevy::state::app::{AppExtStates, StatesPlugin};
use serde::Deserialize;
use serde_json::Value;
use std::path::{Component as PathComponent, Path};
use thiserror::Error;

/// Canonical `manifest.json` format discriminator (`gameManifest.ts`).
pub const GAME_ASSETS_FORMAT: &str = "ashfox-game-assets";
/// Canonical `manifest.json` schema version (`gameManifest.ts`).
pub const GAME_ASSETS_VERSION: u32 = 1;
/// Canonical `.world.json` schema version (`worldManifest.ts`).
pub const WORLD_MANIFEST_SCHEMA_VERSION: u32 = 1;
/// Canonical `.height.bin` layout string (`worldManifest.ts`).
pub const WORLD_HEIGHT_BIN_LAYOUT: &str = "column_top_u16";
/// Canonical diurnal stage identifiers (`timeStages.ts`).
pub const WORLD_TIME_STAGES: &[&str] = &["dawn", "noon", "golden_hour", "night"];

const SOUND_SAMPLE_RATE: u32 = 48_000;
const SOUND_MAX_FRAMES: u32 = 1_440_000;
const SOUND_MIN_LOOP_FRAMES: u32 = 2_400;
const SOUND_STREAM_MIN_SECONDS: u32 = 6;
const CROWD_BAT_VERSION: u32 = 2;
const CROWD_TEXELS_PER_BONE: u32 = 3;
const CROWD_MAX_FPS: u32 = 120;

/// Fail-closed manifest loading and validation error.
#[derive(Debug, Error)]
pub enum AshfoxManifestError {
    /// Underlying async byte reader failure.
    #[error("failed reading asset bytes: {0}")]
    Io(#[from] std::io::Error),
    /// Strict JSON parse or closed-schema violation.
    #[error("invalid JSON schema: {0}")]
    Json(#[from] serde_json::Error),
    /// Semantic contract violation (version, bounds, duplicates, path escape, filename mismatch).
    #[error("manifest validation failed: {0}")]
    Validation(String),
}

fn invalid(msg: impl Into<String>) -> AshfoxManifestError {
    AshfoxManifestError::Validation(msg.into())
}

/// Resolves a relative dependency path against the directory containing `owner`.
///
/// Rejects absolute paths, parent traversal (`..`), empty segments, backslashes, and schemes.
pub fn resolve_manifest_relative(
    owner: &AssetPath<'_>,
    relative: &str,
) -> Result<AssetPath<'static>, AshfoxManifestError> {
    if relative.is_empty()
        || relative.contains('\\')
        || relative.contains(':')
        || relative.starts_with('/')
    {
        return Err(invalid(format!("invalid relative asset path '{relative}'")));
    }
    let rel_path = Path::new(relative);
    if rel_path.is_absolute() {
        return Err(invalid(format!(
            "absolute dependency path rejected: '{relative}'"
        )));
    }
    let mut parts = Vec::new();
    for comp in rel_path.components() {
        match comp {
            PathComponent::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| invalid(format!("non-UTF-8 path segment in '{relative}'")))?;
                if s.is_empty() {
                    return Err(invalid(format!("empty segment in '{relative}'")));
                }
                parts.push(s);
            }
            _ => {
                return Err(invalid(format!(
                    "disallowed path component in '{relative}'"
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(invalid(format!("empty dependency path '{relative}'")));
    }
    let joined_rel = parts.join("/");
    let base = owner
        .parent()
        .unwrap_or_else(|| AssetPath::from_path(Path::new("")));
    let full = if base.path().as_os_str().is_empty() {
        joined_rel
    } else {
        format!("{}/{}", base.path().to_string_lossy(), joined_rel)
    };
    Ok(AssetPath::from_path_buf(full.into()).with_source(owner.source().clone_owned()))
}

fn check_non_empty(s: &str, label: &str) -> Result<(), AshfoxManifestError> {
    if s.is_empty() {
        return Err(invalid(format!("{label} must be non-empty")));
    }
    Ok(())
}

fn check_positive_finite(v: f64, label: &str) -> Result<(), AshfoxManifestError> {
    if !v.is_finite() || v <= 0.0 {
        return Err(invalid(format!("{label} must be finite and > 0, got {v}")));
    }
    Ok(())
}

fn check_nonneg_finite(v: f64, label: &str) -> Result<(), AshfoxManifestError> {
    if !v.is_finite() || v < 0.0 {
        return Err(invalid(format!("{label} must be finite and >= 0, got {v}")));
    }
    Ok(())
}

/// File entry shared by `files[]`, `sharedTextures[]`, and `spriteAtlas.*` (`GAME_FILE_WIRE`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GameFileRecord {
    /// Manifest-relative file path.
    pub path: String,
    /// Hex SHA-256 digest.
    pub sha256: String,
    /// File size in bytes.
    pub byte_length: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct GameSpriteAtlasWire {
    image: GameFileRecord,
    manifest: GameFileRecord,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GameSoundVariantWire {
    id: String,
    file: String,
    duration_seconds: f64,
    sample_rate: u32,
    channels: u8,
    frames: u32,
    playback: GameSoundPlaybackWire,
    stream: bool,
    #[serde(default)]
    codec: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum GameSoundPlaybackWire {
    Oneshot {},
    #[serde(rename_all = "camelCase")]
    Loop {
        start_frame: u32,
        end_frame: u32,
    },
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
        /// Baked clip descriptors.
        clips: Vec<Value>,
        /// Required glTF extension names.
        required_extensions: Vec<String>,
        /// Optional collider payload.
        #[serde(default)]
        colliders: Option<Value>,
        /// Optional damage state payload.
        #[serde(default)]
        damage_state: Option<Value>,
        /// Optional rig contract payload.
        #[serde(default)]
        rig: Option<Value>,
        /// Optional armor slot payload.
        #[serde(default)]
        armor: Option<Value>,
        /// Optional crowd BAT payload.
        #[serde(default)]
        crowd: Option<Value>,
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
        image: String,
        /// Pixel width (`>= 1`).
        width: u32,
        /// Pixel height (`>= 1`).
        height: u32,
        /// Pixels per world meter (`> 0`).
        pixels_per_unit: f64,
        /// `"nearest"` or `"linear"`.
        filter: String,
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
    },
    /// Exported world asset referencing a `.world.json` manifest.
    #[serde(rename_all = "camelCase")]
    World {
        /// Unique asset identifier.
        id: AssetKey,
        /// Owned file records.
        files: Vec<GameFileRecord>,
        /// Relative `.world.json` path.
        meta: String,
        /// Must be `"gltf2"`.
        coordinate_system: String,
        /// Total world edge length in meters (`> 0`).
        size: f64,
        /// Chunk edge length in meters (`> 0`).
        chunk_size: f64,
        /// Total chunk count (`>= 1`).
        chunk_count: u32,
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
    assets: Vec<GameAssetEntry>,
}

/// Validated `manifest.json` (`ashfox-game-assets`) asset with resolved dependency handles.
#[derive(Asset, TypePath, Debug, Clone)]
pub struct AshfoxGameManifest {
    /// Owning manifest format discriminator (`"ashfox-game-assets"`).
    pub format: String,
    /// Schema version (`1`).
    pub version: u32,
    /// Validated asset entries.
    pub assets: Vec<GameAssetEntry>,
    /// Shared texture dependency paths resolved relative to the owning manifest.
    pub shared_texture_paths: Vec<AssetPath<'static>>,
    /// All asset dependency paths resolved relative to the owning manifest.
    pub resolved_dependencies: HashMap<AssetKey, Vec<AssetPath<'static>>>,
    /// Strong handles to nested `.world.json` manifests queued via `LoadContext::load`.
    pub world_handles: HashMap<AssetKey, Handle<AshfoxWorldManifest>>,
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

fn validate_crowd(raw: &Value, label: &str) -> Result<(), AshfoxManifestError> {
    let obj = raw
        .as_object()
        .ok_or_else(|| invalid(format!("{label} must be an object")))?;
    let ver = obj.get("schemaVersion").and_then(Value::as_u64);
    if ver != Some(u64::from(CROWD_BAT_VERSION)) {
        return Err(invalid(format!(
            "{label}.schemaVersion must be {CROWD_BAT_VERSION}"
        )));
    }
    let bone_count = obj.get("boneCount").and_then(Value::as_u64).unwrap_or(0);
    let texels = obj
        .get("texelsPerBone")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let width = obj.get("width").and_then(Value::as_u64).unwrap_or(0);
    let height = obj.get("height").and_then(Value::as_u64).unwrap_or(0);
    let fps = obj.get("fps").and_then(Value::as_u64).unwrap_or(0);
    if bone_count == 0
        || texels != u64::from(CROWD_TEXELS_PER_BONE)
        || width != bone_count * u64::from(CROWD_TEXELS_PER_BONE)
        || height == 0
        || fps == 0
        || fps > u64::from(CROWD_MAX_FPS)
    {
        return Err(invalid(format!(
            "{label} has invalid BAT dimensions or fps"
        )));
    }
    let clips = obj
        .get("clips")
        .and_then(Value::as_object)
        .ok_or_else(|| invalid(format!("{label}.clips must be an object")))?;
    for (name, clip) in clips {
        let start = clip
            .get("startRow")
            .and_then(Value::as_u64)
            .unwrap_or(u64::MAX);
        let frames = clip.get("frameCount").and_then(Value::as_u64).unwrap_or(0);
        if frames == 0 || start > height.saturating_sub(frames) {
            return Err(invalid(format!(
                "{label}.clips.{name} exceeds BAT height {height}"
            )));
        }
    }
    Ok(())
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
        let v: GameSoundVariantWire = serde_json::from_value(raw.clone())?;
        check_non_empty(&v.id, &format!("{label}.variants[{i}].id"))?;
        if !seen.insert(v.id.clone()) {
            return Err(invalid(format!(
                "{label}.variants[{i}] duplicates id '{}'",
                v.id
            )));
        }
        resolve_manifest_relative(owner, &v.file)?;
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
        let is_loop = match v.playback {
            GameSoundPlaybackWire::Oneshot {} => false,
            GameSoundPlaybackWire::Loop {
                start_frame,
                end_frame,
            } => {
                if start_frame != 0 || end_frame != v.frames || v.frames < SOUND_MIN_LOOP_FRAMES {
                    return Err(invalid(format!(
                        "{label}.variants[{i}].playback loop bounds invalid"
                    )));
                }
                true
            }
        };
        let expected_stream = is_loop || v.frames >= SOUND_STREAM_MIN_SECONDS * SOUND_SAMPLE_RATE;
        if v.stream != expected_stream {
            return Err(invalid(format!(
                "{label}.variants[{i}].stream violates streaming policy"
            )));
        }
        if let Some(ref ov) = v.codec
            && (ov != "ogg" || codec != "wav" || !v.stream)
        {
            return Err(invalid(format!(
                "{label}.variants[{i}].codec override invalid"
            )));
        }
    }
    Ok(())
}

/// Validates and resolves a raw `manifest.json` buffer against `GAME_ASSETS_WIRE`.
fn parse_game_manifest(
    bytes: &[u8],
    owner: &AssetPath<'_>,
    mut load_world: impl FnMut(AssetPath<'static>) -> Handle<AshfoxWorldManifest>,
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
        check_non_empty(&atlas.image.sha256, "spriteAtlas.image.sha256")?;
        check_non_empty(&atlas.manifest.sha256, "spriteAtlas.manifest.sha256")?;
        resolve_manifest_relative(owner, &atlas.image.path)?;
        resolve_manifest_relative(owner, &atlas.manifest.path)?;
    }
    if wire.assets.is_empty() {
        return Err(invalid("manifest.assets must be non-empty"));
    }
    let mut seen_ids = HashSet::new();
    let mut resolved_dependencies = HashMap::new();
    let mut world_handles = HashMap::new();
    for (i, entry) in wire.assets.iter().enumerate() {
        let label = format!("assets[{i}]");
        let id = entry.id();
        if !seen_ids.insert(id.clone()) {
            return Err(invalid(format!("{label} duplicates asset id '{id}'")));
        }
        let deps = validate_files(owner, entry.files(), &format!("{label}.files"))?;
        match entry {
            GameAssetEntry::Model {
                model,
                coordinate_system,
                units_per_meter,
                required_extensions,
                crowd,
                ..
            } => {
                if coordinate_system != "gltf2" {
                    return Err(invalid(format!("{label}.coordinateSystem must be 'gltf2'")));
                }
                check_positive_finite(*units_per_meter, &format!("{label}.unitsPerMeter"))?;
                resolve_manifest_relative(owner, model)?;
                for ext in required_extensions {
                    check_non_empty(ext, &format!("{label}.requiredExtensions[]"))?;
                }
                if let Some(c) = crowd {
                    validate_crowd(c, &format!("{label}.crowd"))?;
                }
            }
            GameAssetEntry::Structure {
                model,
                meta,
                coordinate_system,
                units_per_block,
                size,
                ..
            } => {
                if coordinate_system != "gltf2" || *units_per_block != 1 {
                    return Err(invalid(format!("{label} invalid gltf2/unitsPerBlock")));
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
                if *width == 0 || *height == 0 || !matches!(filter.as_str(), "nearest" | "linear") {
                    return Err(invalid(format!("{label} invalid sprite bounds or filter")));
                }
                check_positive_finite(*pixels_per_unit, &format!("{label}.pixelsPerUnit"))?;
                resolve_manifest_relative(owner, image)?;
                if let Some(ns) = nine_slice {
                    let obj = ns
                        .as_object()
                        .ok_or_else(|| invalid(format!("{label}.nineSlice must be an object")))?;
                    let l = obj.get("left").and_then(Value::as_u64).unwrap_or(u64::MAX);
                    let r = obj.get("right").and_then(Value::as_u64).unwrap_or(u64::MAX);
                    let t = obj.get("top").and_then(Value::as_u64).unwrap_or(u64::MAX);
                    let b = obj
                        .get("bottom")
                        .and_then(Value::as_u64)
                        .unwrap_or(u64::MAX);
                    if l.saturating_add(r) >= u64::from(*width)
                        || t.saturating_add(b) >= u64::from(*height)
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
                ..
            } => {
                if coordinate_system != "gltf2" || !matches!(loop_mode.as_str(), "once" | "loop") {
                    return Err(invalid(format!(
                        "{label} invalid vfx coordinateSystem or loop"
                    )));
                }
                check_positive_finite(*duration_seconds, &format!("{label}.durationSeconds"))?;
                resolve_manifest_relative(owner, model)?;
                resolve_manifest_relative(owner, vfx_spec)?;
            }
            GameAssetEntry::World {
                meta,
                coordinate_system,
                size,
                chunk_size,
                chunk_count,
                ..
            } => {
                if coordinate_system != "gltf2" || *chunk_count == 0 {
                    return Err(invalid(format!(
                        "{label} invalid world coordinateSystem or chunkCount"
                    )));
                }
                check_positive_finite(*size, &format!("{label}.size"))?;
                check_positive_finite(*chunk_size, &format!("{label}.chunkSize"))?;
                let meta_path = resolve_manifest_relative(owner, meta)?;
                world_handles.insert(id.clone(), load_world(meta_path));
            }
            GameAssetEntry::Sound {
                codec, variants, ..
            } => {
                validate_sound_variants(owner, codec, variants, &label)?;
            }
        }
        resolved_dependencies.insert(id.clone(), deps);
    }
    Ok(AshfoxGameManifest {
        format: wire.format,
        version: wire.version,
        assets: wire.assets,
        shared_texture_paths,
        resolved_dependencies,
        world_handles,
    })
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
        let owner = load_context.path().clone_owned();
        parse_game_manifest(&bytes, &owner, |dep| {
            load_context.load::<AshfoxWorldManifest>(dep)
        })
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}

/// Closed `heightBin` decode contract (`WORLD_HEIGHT_BIN_WIRE`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorldHeightBinFormat {
    /// Must be `"column_top_u16"`.
    pub layout: String,
    /// Grid samples per axis (`>= 1`).
    pub samples_per_axis: u32,
    /// Sample spacing in meters (`> 0`).
    pub spacing: f64,
    /// Minimum encoded elevation.
    pub decode_min: f64,
    /// Maximum encoded elevation (`> decode_min`).
    pub decode_max: f64,
}

/// Required grid coordinates of each entry in `world.chunks[]` (`WORLD_CHUNK_WIRE`).
#[derive(Debug, Clone, Deserialize)]
pub struct WorldChunkRef {
    /// Chunk X index (`0 <= cx < chunksPerAxis`).
    pub cx: i32,
    /// Chunk Z index (`0 <= cz < chunksPerAxis`).
    pub cz: i32,
}

impl WorldChunkRef {
    /// Returns the typed [`ChunkCoord`] for this entry.
    pub const fn coord(&self) -> ChunkCoord {
        ChunkCoord::new(self.cx, self.cz)
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorldManifestWire {
    schema_version: u32,
    id: AssetKey,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    streaming: Option<bool>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    edge: Option<String>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    playable_bounds: Option<Value>,
    #[serde(default)]
    camera_spawn: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    previews: Option<Vec<Value>>,
    size: f64,
    chunk_size: f64,
    chunks_per_axis: u32,
    sea_level: f64,
    #[serde(default)]
    ocean_floor: Option<f64>,
    height_min: f64,
    height_max: f64,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    atmosphere: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    ambience: Option<Value>,
    #[serde(default)]
    world_state: Option<Value>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    regions: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    settlements: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    roads: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    rivers: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    caves: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    waterfalls: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    lakes: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    water: Option<Vec<Value>>,
    #[serde(default)]
    water_flow_speed: Option<f64>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    crossings: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    bridges: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    pois: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    landmarks: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    zones: Option<Vec<Value>>,
    #[serde(default)]
    #[expect(dead_code, reason = "closed schema acceptance for optional wire field")]
    nav_graph: Option<Value>,
    #[serde(default)]
    horizon_file: Option<String>,
    height_bin: WorldHeightBinFormat,
    #[serde(default)]
    texture_files: Option<Vec<String>>,
    #[serde(default)]
    canopy_file: Option<String>,
    chunks: Vec<WorldChunkRef>,
}

/// Validated `.world.json` asset with owning-manifest-relative sidecar paths.
#[derive(Asset, TypePath, Debug, Clone)]
pub struct AshfoxWorldManifest {
    /// World identifier.
    pub id: AssetKey,
    /// Schema version (`1`).
    pub schema_version: u32,
    /// Total world span in meters.
    pub size: f64,
    /// Chunk span in meters.
    pub chunk_size: f64,
    /// Number of chunks along each axis.
    pub chunks_per_axis: u32,
    /// Sea level elevation in meters.
    pub sea_level: f64,
    /// Minimum world terrain elevation.
    pub height_min: f64,
    /// Maximum world terrain elevation.
    pub height_max: f64,
    /// Decode contract for `.height.bin` sidecars.
    pub height_bin: WorldHeightBinFormat,
    /// Validated, duplicate-free chunk coordinates.
    pub chunks: Vec<ChunkCoord>,
    /// Resolved optional horizon GLB path.
    pub horizon_path: Option<AssetPath<'static>>,
    /// Resolved optional canopy GLB path.
    pub canopy_path: Option<AssetPath<'static>>,
    /// Resolved shared terrain texture paths.
    pub texture_paths: Vec<AssetPath<'static>>,
    /// Owning manifest path used to resolve per-chunk sidecars.
    pub owner_path: AssetPath<'static>,
}

impl AshfoxWorldManifest {
    /// Resolves any canonical chunk wire file (`worldChunkFile`) relative to this world manifest.
    pub fn chunk_file_path(
        &self,
        coord: ChunkCoord,
        kind: WorldChunkFileKind,
    ) -> Result<AssetPath<'static>, AshfoxManifestError> {
        resolve_manifest_relative(&self.owner_path, &coord.file_path(kind))
    }
}

fn parse_world_manifest(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxWorldManifest, AshfoxManifestError> {
    let w: WorldManifestWire = serde_json::from_slice(bytes)?;
    if w.schema_version != WORLD_MANIFEST_SCHEMA_VERSION {
        return Err(invalid(format!(
            "world schemaVersion must be {WORLD_MANIFEST_SCHEMA_VERSION}, got {}",
            w.schema_version
        )));
    }
    check_positive_finite(w.size, "size")?;
    check_positive_finite(w.chunk_size, "chunkSize")?;
    if w.chunks_per_axis == 0 {
        return Err(invalid("chunksPerAxis must be >= 1"));
    }
    let span = w.chunk_size * f64::from(w.chunks_per_axis);
    if (span - w.size).abs() > 1e-6 * w.size {
        return Err(invalid(format!(
            "chunkSize * chunksPerAxis ({span}) does not equal size ({})",
            w.size
        )));
    }
    if !w.sea_level.is_finite() || !w.height_min.is_finite() || !w.height_max.is_finite() {
        return Err(invalid("seaLevel/heightMin/heightMax must be finite"));
    }
    if let Some(floor) = w.ocean_floor
        && !floor.is_finite()
    {
        return Err(invalid("oceanFloor must be finite"));
    }
    if w.height_max < w.height_min {
        return Err(invalid("heightMax is below heightMin"));
    }
    if let Some(speed) = w.water_flow_speed {
        check_nonneg_finite(speed, "waterFlowSpeed")?;
    }
    if let Some(ref spawn) = w.camera_spawn
        && let Some(fov) = spawn.get("fovDeg").and_then(Value::as_f64)
    {
        check_positive_finite(fov, "cameraSpawn.fovDeg")?;
    }
    if let Some(ref state) = w.world_state
        && let Some(stage) = state.get("defaultStage").and_then(Value::as_str)
        && !WORLD_TIME_STAGES.contains(&stage)
    {
        return Err(invalid(format!(
            "worldState.defaultStage '{stage}' is not a valid stage"
        )));
    }
    if w.height_bin.layout != WORLD_HEIGHT_BIN_LAYOUT
        || w.height_bin.samples_per_axis == 0
        || !w.height_bin.spacing.is_finite()
        || w.height_bin.spacing <= 0.0
        || !w.height_bin.decode_min.is_finite()
        || !w.height_bin.decode_max.is_finite()
        || w.height_bin.decode_max <= w.height_bin.decode_min
    {
        return Err(invalid("invalid heightBin decode contract"));
    }
    let per_axis =
        i32::try_from(w.chunks_per_axis).map_err(|_| invalid("chunksPerAxis exceeds i32 range"))?;
    let mut seen = HashSet::with_capacity(w.chunks.len());
    let mut chunks = Vec::with_capacity(w.chunks.len());
    for (i, c) in w.chunks.iter().enumerate() {
        if c.cx < 0 || c.cz < 0 || c.cx >= per_axis || c.cz >= per_axis {
            return Err(invalid(format!(
                "chunks[{i}] ({}, {}) is outside grid 0..{per_axis}",
                c.cx, c.cz
            )));
        }
        let coord = c.coord();
        if !seen.insert(coord) {
            return Err(invalid(format!("chunks[{i}] duplicates chunk {coord}")));
        }
        chunks.push(coord);
    }
    let horizon_path = w
        .horizon_file
        .as_deref()
        .map(|p| resolve_manifest_relative(owner, p))
        .transpose()?;
    let canopy_path = w
        .canopy_file
        .as_deref()
        .map(|p| resolve_manifest_relative(owner, p))
        .transpose()?;
    let texture_paths = w
        .texture_files
        .unwrap_or_default()
        .iter()
        .map(|p| resolve_manifest_relative(owner, p))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(AshfoxWorldManifest {
        id: w.id,
        schema_version: w.schema_version,
        size: w.size,
        chunk_size: w.chunk_size,
        chunks_per_axis: w.chunks_per_axis,
        sea_level: w.sea_level,
        height_min: w.height_min,
        height_max: w.height_max,
        height_bin: w.height_bin,
        chunks,
        horizon_path,
        canopy_path,
        texture_paths,
        owner_path: owner.clone_owned(),
    })
}

/// Custom async [`AssetLoader`] matching `.world.json` (never bare `.json`).
#[derive(Default, TypePath)]
pub struct AshfoxWorldManifestLoader;

impl AssetLoader for AshfoxWorldManifestLoader {
    type Asset = AshfoxWorldManifest;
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
        parse_world_manifest(&bytes, load_context.path())
    }

    fn extensions(&self) -> &[&str] {
        &["world.json"]
    }
}

/// Closed chunk metadata asset matching `WorldChunkMeta` in `worldChunk.ts`.
#[derive(Asset, TypePath, Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AshfoxChunkMeta {
    /// Chunk X index.
    pub cx: i32,
    /// Chunk Z index.
    pub cz: i32,
    /// World-space AABB minimum `[x, y, z]`.
    pub bounds_min: [f64; 3],
    /// World-space AABB maximum `[x, y, z]`.
    pub bounds_max: [f64; 3],
    /// Minimum chunk terrain elevation.
    pub height_min: f64,
    /// Maximum chunk terrain elevation.
    pub height_max: f64,
    /// Minimum world terrain elevation.
    pub world_height_min: f64,
    /// Maximum world terrain elevation.
    pub world_height_max: f64,
    /// Geometric errors for LOD0..LOD2.
    pub lod_errors: [f64; 3],
    /// Switch distances for LOD0..LOD2.
    pub lod_distances: [f64; 3],
    /// Draw call count at LOD0.
    pub draw_calls_lod0: u32,
    /// Scatter instance count.
    pub scatter_count: u32,
    /// POI count inside chunk.
    pub poi_count: u32,
    /// Settlement IDs intersecting this chunk.
    pub settlements: Vec<String>,
    /// Bridge count inside chunk.
    pub bridge_count: u32,
    /// Cave entrance count inside chunk.
    pub cave_count: u32,
    /// Navigation grid resolution per axis.
    pub nav_res: u32,
    /// Zone IDs intersecting this chunk.
    pub zone_ids: Vec<String>,
    /// Landmark count inside chunk.
    pub landmark_count: u32,
    /// Optional subterranean sidecar path.
    #[serde(default)]
    pub sub_bin_path: Option<String>,
    /// Optional subterranean span count.
    #[serde(default)]
    pub sub_span_count: Option<u32>,
    /// Optional voxel GI sidecar path.
    #[serde(default)]
    pub gi_bin_path: Option<String>,
    /// Optional voxel GI brick count.
    #[serde(default)]
    pub gi_brick_count: Option<u32>,
    /// Optional voxel ray sidecar path.
    #[serde(default)]
    pub ray_bin_path: Option<String>,
    /// Optional voxel ray brick count.
    #[serde(default)]
    pub ray_brick_count: Option<u32>,
    /// Box collider count.
    pub box_collider_count: u32,
    /// Optional box collider records.
    #[serde(default)]
    pub box_colliders: Option<Vec<Value>>,
    /// Optional voxel GI chunk metadata block.
    #[serde(default)]
    pub voxel_gi: Option<Value>,
}

impl AshfoxChunkMeta {
    /// Returns the typed [`ChunkCoord`] of this chunk metadata.
    pub const fn coord(&self) -> ChunkCoord {
        ChunkCoord::new(self.cx, self.cz)
    }
}

fn check_sidecar_pair(
    coord: ChunkCoord,
    path: Option<&str>,
    count: Option<u32>,
    kind: WorldChunkFileKind,
    label: &str,
) -> Result<(), AshfoxManifestError> {
    match (path, count) {
        (None, None) => Ok(()),
        (Some(p), Some(_)) => {
            let expected = coord.file_path(kind);
            if p != expected {
                return Err(invalid(format!("{label} expected '{expected}', got '{p}'")));
            }
            Ok(())
        }
        _ => Err(invalid(format!(
            "{label} path and count must both be present or absent"
        ))),
    }
}

fn parse_chunk_meta(
    bytes: &[u8],
    owner: &AssetPath<'_>,
) -> Result<AshfoxChunkMeta, AshfoxManifestError> {
    let meta: AshfoxChunkMeta = serde_json::from_slice(bytes)?;
    if meta.cx < 0 || meta.cz < 0 {
        return Err(invalid(format!(
            "chunk coordinates must be non-negative: ({}, {})",
            meta.cx, meta.cz
        )));
    }
    let coord = meta.coord();
    if let Some(name) = owner.path().file_name().and_then(|n| n.to_str()) {
        let expected = format!("c_{}_{}.meta.json", coord.cx, coord.cz);
        if name.starts_with("c_") && name != expected {
            return Err(invalid(format!(
                "chunk meta filename '{name}' disagrees with payload '{expected}'"
            )));
        }
    }
    for axis in 0..3 {
        let lo = meta.bounds_min[axis];
        let hi = meta.bounds_max[axis];
        if !lo.is_finite() || !hi.is_finite() || hi < lo {
            return Err(invalid(format!(
                "invalid bounds on axis {axis}: [{lo}, {hi}]"
            )));
        }
        check_nonneg_finite(meta.lod_errors[axis], &format!("lodErrors[{axis}]"))?;
        check_nonneg_finite(meta.lod_distances[axis], &format!("lodDistances[{axis}]"))?;
    }
    if !meta.height_min.is_finite()
        || !meta.height_max.is_finite()
        || meta.height_max < meta.height_min
        || !meta.world_height_min.is_finite()
        || !meta.world_height_max.is_finite()
        || meta.world_height_max < meta.world_height_min
    {
        return Err(invalid("chunk or world height range is invalid"));
    }
    check_sidecar_pair(
        coord,
        meta.sub_bin_path.as_deref(),
        meta.sub_span_count,
        WorldChunkFileKind::Sub,
        "subBin",
    )?;
    check_sidecar_pair(
        coord,
        meta.gi_bin_path.as_deref(),
        meta.gi_brick_count,
        WorldChunkFileKind::Gi,
        "giBin",
    )?;
    check_sidecar_pair(
        coord,
        meta.ray_bin_path.as_deref(),
        meta.ray_brick_count,
        WorldChunkFileKind::Ray,
        "rayBin",
    )?;
    if let Some(ref colliders) = meta.box_colliders
        && colliders.len() != meta.box_collider_count as usize
    {
        return Err(invalid(
            "boxColliderCount disagrees with boxColliders length",
        ));
    }
    if let Some(ref gi) = meta.voxel_gi {
        let obj = gi
            .as_object()
            .ok_or_else(|| invalid("voxelGi must be an object"))?;
        if obj.get("schemaVersion").and_then(Value::as_u64) != Some(1)
            || obj.get("cx").and_then(Value::as_i64) != Some(i64::from(coord.cx))
            || obj.get("cz").and_then(Value::as_i64) != Some(i64::from(coord.cz))
        {
            return Err(invalid(
                "voxelGi header disagrees with chunk coord or schemaVersion",
            ));
        }
    }
    Ok(meta)
}

/// Custom async [`AssetLoader`] matching `.meta.json` (never bare `.json`).
#[derive(Default, TypePath)]
pub struct AshfoxChunkMetaLoader;

impl AssetLoader for AshfoxChunkMetaLoader {
    type Asset = AshfoxChunkMeta;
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
        parse_chunk_meta(&bytes, load_context.path())
    }

    fn extensions(&self) -> &[&str] {
        &["meta.json"]
    }
}

/// Structured lifecycle state of a tracked asynchronous Ashfox asset request.
#[derive(Component, Debug, Clone, PartialEq, Eq)]
pub enum AshfoxAssetState {
    /// Load or reload is in flight for `generation`.
    Pending {
        /// Monotonic generation assigned to this request.
        generation: u64,
    },
    /// Asset and all recursive dependencies loaded cleanly.
    Ready {
        /// Generation that reached ready state.
        generation: u64,
    },
    /// Load or dependency validation failed closed.
    Failed {
        /// Generation that failed.
        generation: u64,
        /// Structured diagnostic message.
        reason: String,
    },
    /// Request was explicitly cancelled or its state-scoped entity exited.
    Cancelled {
        /// Generation that was cancelled.
        generation: u64,
    },
}

/// Component binding an entity to a typed tracked asset request.
///
/// Automatically requires [`AshfoxAssetState`] so every request entity carries its current state.
#[derive(Component, Debug, Clone)]
#[require(AshfoxAssetState = AshfoxAssetState::Pending { generation: 0 })]
pub struct AshfoxAssetRequest<A: Asset> {
    /// Logical asset identifier.
    pub key: AssetKey,
    /// Active Bevy strong handle.
    pub handle: Handle<A>,
    /// Generation associated with this handle.
    pub generation: u64,
}

/// Observer [`Event`] triggered whenever a tracked asset transitions state.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxAssetStatusEvent {
    /// Logical asset identifier.
    pub key: AssetKey,
    /// Canonical asset path string.
    pub path: String,
    /// New structured state.
    pub state: AshfoxAssetState,
}

struct TrackedEntry {
    path: String,
    generation: u64,
    handle: Option<UntypedHandle>,
    state: AshfoxAssetState,
}

/// Event-driven tracker for async manifest/chunk requests with generation-guarded reload & cancel.
///
/// Lookups run in O(1) from Bevy [`AssetEvent`] / [`AssetLoadFailedEvent`] messages with zero
/// unbounded polling and zero synchronous I/O or JSON parsing on the main thread.
#[derive(Resource, Default)]
pub struct AshfoxAssetTracker {
    next_generation: u64,
    entries: HashMap<AssetKey, TrackedEntry>,
    by_id: HashMap<UntypedAssetId, Vec<AssetKey>>,
    pending: HashSet<AssetKey>,
}

impl AshfoxAssetTracker {
    fn alloc_generation(&mut self) -> u64 {
        self.next_generation = self.next_generation.wrapping_add(1);
        self.next_generation
    }

    fn detach_id(&mut self, id: UntypedAssetId, key: &AssetKey) {
        if let Some(keys) = self.by_id.get_mut(&id) {
            keys.retain(|k| k != key);
            if keys.is_empty() {
                self.by_id.remove(&id);
            }
        }
    }

    /// Starts (or supersedes with a new generation) an asynchronous typed load.
    pub fn request<A: Asset>(
        &mut self,
        asset_server: &AssetServer,
        key: AssetKey,
        path: impl Into<AssetPath<'static>>,
    ) -> AshfoxAssetRequest<A> {
        let asset_path: AssetPath<'static> = path.into();
        let path_str = asset_path.to_string();
        let generation = self.alloc_generation();
        if let Some(prev) = self.entries.get(&key)
            && let Some(ref h) = prev.handle
        {
            self.detach_id(h.id(), &key);
        }
        let handle = asset_server.load::<A>(asset_path);
        let id = handle.id().untyped();
        self.by_id.entry(id).or_default().push(key.clone());
        self.entries.insert(
            key.clone(),
            TrackedEntry {
                path: path_str,
                generation,
                handle: Some(handle.clone().untyped()),
                state: AshfoxAssetState::Pending { generation },
            },
        );
        self.pending.insert(key.clone());
        AshfoxAssetRequest {
            key,
            handle,
            generation,
        }
    }

    /// Triggers a concurrent reload of an already-requested key, superseding prior generations.
    pub fn reload(&mut self, asset_server: &AssetServer, key: &AssetKey) -> Option<u64> {
        let generation = self.alloc_generation();
        let entry = self.entries.get_mut(key)?;
        entry.generation = generation;
        entry.state = AshfoxAssetState::Pending { generation };
        self.pending.insert(key.clone());
        let path = entry.path.clone();
        asset_server.reload(path);
        Some(generation)
    }

    /// Cancels an active request, releasing its strong handle so late completions are ignored.
    pub fn cancel(&mut self, key: &AssetKey, commands: &mut Commands) -> bool {
        if self
            .entries
            .get(key)
            .is_none_or(|e| matches!(e.state, AshfoxAssetState::Cancelled { .. }))
        {
            return false;
        }
        let generation = self.alloc_generation();
        let Some(entry) = self.entries.get_mut(key) else {
            return false;
        };
        let old_id = entry.handle.take().map(|h| h.id());
        entry.generation = generation;
        entry.state = AshfoxAssetState::Cancelled { generation };
        self.pending.remove(key);
        let path = entry.path.clone();
        if let Some(id) = old_id {
            self.detach_id(id, key);
        }
        commands.trigger(AshfoxAssetStatusEvent {
            key: key.clone(),
            path,
            state: AshfoxAssetState::Cancelled { generation },
        });
        true
    }

    /// Returns the current structured state of `key`, if tracked.
    pub fn state(&self, key: &AssetKey) -> Option<&AshfoxAssetState> {
        self.entries.get(key).map(|e| &e.state)
    }

    /// Returns the active strong handle for `key`, if not cancelled.
    pub fn handle<A: Asset>(&self, key: &AssetKey) -> Option<Handle<A>> {
        self.entries
            .get(key)?
            .handle
            .as_ref()?
            .clone()
            .try_typed::<A>()
            .ok()
    }

    fn mark_ready(&mut self, id: UntypedAssetId, server: &AssetServer, commands: &mut Commands) {
        let Some(keys) = self.by_id.get(&id).cloned() else {
            return;
        };
        for key in keys {
            let Some(entry) = self.entries.get_mut(&key) else {
                continue;
            };
            if matches!(entry.state, AshfoxAssetState::Cancelled { .. }) {
                continue;
            }
            match server.get_recursive_dependency_load_state(id) {
                Some(RecursiveDependencyLoadState::Loaded) => {
                    let generation = entry.generation;
                    if entry.state != (AshfoxAssetState::Ready { generation }) {
                        entry.state = AshfoxAssetState::Ready { generation };
                        self.pending.remove(&key);
                        commands.trigger(AshfoxAssetStatusEvent {
                            key: key.clone(),
                            path: entry.path.clone(),
                            state: entry.state.clone(),
                        });
                    }
                }
                Some(RecursiveDependencyLoadState::Failed(err)) => {
                    let generation = entry.generation;
                    let state = AshfoxAssetState::Failed {
                        generation,
                        reason: err.to_string(),
                    };
                    if entry.state != state {
                        entry.state = state.clone();
                        self.pending.remove(&key);
                        commands.trigger(AshfoxAssetStatusEvent {
                            key: key.clone(),
                            path: entry.path.clone(),
                            state,
                        });
                    }
                }
                _ => {
                    if let Some(LoadState::Failed(err)) = server.get_load_state(id) {
                        let generation = entry.generation;
                        let state = AshfoxAssetState::Failed {
                            generation,
                            reason: err.to_string(),
                        };
                        if entry.state != state {
                            entry.state = state.clone();
                            self.pending.remove(&key);
                            commands.trigger(AshfoxAssetStatusEvent {
                                key: key.clone(),
                                path: entry.path.clone(),
                                state,
                            });
                        }
                    }
                }
            }
        }
    }

    fn mark_failed(&mut self, id: UntypedAssetId, reason: String, commands: &mut Commands) {
        let Some(keys) = self.by_id.get(&id).cloned() else {
            return;
        };
        for key in keys {
            let Some(entry) = self.entries.get_mut(&key) else {
                continue;
            };
            if matches!(entry.state, AshfoxAssetState::Cancelled { .. }) {
                continue;
            }
            let state = AshfoxAssetState::Failed {
                generation: entry.generation,
                reason: reason.clone(),
            };
            entry.state = state.clone();
            self.pending.remove(&key);
            commands.trigger(AshfoxAssetStatusEvent {
                key: key.clone(),
                path: entry.path.clone(),
                state,
            });
        }
    }

    fn recheck_pending_failures(&mut self, server: &AssetServer, commands: &mut Commands) {
        let pending_ids: Vec<UntypedAssetId> = self
            .pending
            .iter()
            .filter_map(|key| self.entries.get(key)?.handle.as_ref().map(|h| h.id()))
            .collect();
        for id in pending_ids {
            if matches!(
                server.get_recursive_dependency_load_state(id),
                Some(RecursiveDependencyLoadState::Failed(_))
            ) || matches!(server.get_load_state(id), Some(LoadState::Failed(_)))
            {
                self.mark_ready(id, server, commands);
            }
        }
    }
}

fn sync_untyped_failures(
    mut failures: MessageReader<UntypedAssetLoadFailedEvent>,
    server: Res<AssetServer>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut commands: Commands,
) {
    if failures.read().next().is_some() {
        tracker.recheck_pending_failures(&server, &mut commands);
    }
}

fn sync_asset_events<A: Asset>(
    mut events: MessageReader<AssetEvent<A>>,
    mut failures: MessageReader<AssetLoadFailedEvent<A>>,
    server: Res<AssetServer>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut commands: Commands,
) {
    let mut dirty_ready: Vec<AssetId<A>> = Vec::new();
    for ev in events.read() {
        match ev {
            AssetEvent::Added { id }
            | AssetEvent::Modified { id }
            | AssetEvent::LoadedWithDependencies { id } => {
                dirty_ready.push(*id);
            }
            AssetEvent::Removed { .. } | AssetEvent::Unused { .. } => {}
        }
    }
    for id in dirty_ready {
        tracker.mark_ready(id.untyped(), &server, &mut commands);
    }
    for fail in failures.read() {
        tracker.mark_failed(fail.id.untyped(), fail.error.to_string(), &mut commands);
    }
}

fn on_request_removed<A: Asset>(
    removed: On<Remove<AshfoxAssetRequest<A>>>,
    mut tracker: ResMut<AshfoxAssetTracker>,
    requests: bevy::ecs::system::Query<&AshfoxAssetRequest<A>>,
    mut commands: Commands,
) {
    let Ok(req) = requests.get(removed.entity) else {
        return;
    };
    if let Some(entry) = tracker.entries.get(&req.key)
        && entry.generation == req.generation
    {
        tracker.cancel(&req.key, &mut commands);
    }
}

/// Registers Ashfox manifest/chunk asset types, async loaders, state cleanup, and event sync.
///
/// Requires `MinimalPlugins` and `AssetPlugin` (or `DefaultPlugins`).
#[derive(Default)]
pub struct AshfoxAssetsPlugin;

impl Plugin for AshfoxAssetsPlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<StatesPlugin>() {
            app.add_plugins(StatesPlugin);
        }
        app.init_state::<AshfoxWorldPhase>();
        app.init_asset::<AshfoxGameManifest>()
            .init_asset::<AshfoxWorldManifest>()
            .init_asset::<AshfoxChunkMeta>()
            .register_asset_loader(AshfoxGameManifestLoader)
            .register_asset_loader(AshfoxWorldManifestLoader)
            .register_asset_loader(AshfoxChunkMetaLoader)
            .init_resource::<AshfoxAssetTracker>();
        configure_ashfox_sets(app);
        app.add_systems(
            Update,
            (
                sync_asset_events::<AshfoxGameManifest>,
                sync_asset_events::<AshfoxWorldManifest>,
                sync_asset_events::<AshfoxChunkMeta>,
                sync_untyped_failures,
            )
                .in_set(AshfoxSet::AssetSync),
        );
        app.add_observer(on_request_removed::<AshfoxGameManifest>)
            .add_observer(on_request_removed::<AshfoxWorldManifest>)
            .add_observer(on_request_removed::<AshfoxChunkMeta>);
    }
}
