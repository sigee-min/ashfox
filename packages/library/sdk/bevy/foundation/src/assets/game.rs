//! Game asset catalog (`manifest.json`) schema, validation, and async `AssetLoader`.

use super::world::AshfoxWorldManifest;
use super::{
    AshfoxManifestError, check_non_empty, check_positive_finite, invalid, resolve_manifest_relative,
};
use crate::AssetKey;
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, Handle, LoadContext};
use bevy::platform::collections::{HashMap, HashSet};
use bevy::reflect::TypePath;
use serde::Deserialize;
use serde_json::Value;

/// Canonical `manifest.json` format discriminator (`gameManifest.ts`).
pub const GAME_ASSETS_FORMAT: &str = "ashfox-game-assets";
/// Canonical `manifest.json` schema version (`gameManifest.ts`).
pub const GAME_ASSETS_VERSION: u32 = 1;

const SOUND_SAMPLE_RATE: u32 = 48_000;
const SOUND_MAX_FRAMES: u32 = 1_440_000;
const SOUND_MIN_LOOP_FRAMES: u32 = 2_400;
const SOUND_STREAM_MIN_SECONDS: u32 = 6;
const CROWD_BAT_VERSION: u32 = 2;
const CROWD_TEXELS_PER_BONE: u32 = 3;
const CROWD_MAX_FPS: u32 = 120;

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
    if obj.get("schemaVersion").and_then(Value::as_u64) != Some(u64::from(CROWD_BAT_VERSION)) {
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

fn validate_entry(
    owner: &AssetPath<'_>,
    entry: &GameAssetEntry,
    label: &str,
    load_world: &mut impl FnMut(AssetPath<'static>) -> Handle<AshfoxWorldManifest>,
    world_handles: &mut HashMap<AssetKey, Handle<AshfoxWorldManifest>>,
) -> Result<(), AshfoxManifestError> {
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
            id,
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
        } => validate_sound_variants(owner, codec, variants, label)?,
    }
    Ok(())
}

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
        validate_entry(owner, entry, &label, &mut load_world, &mut world_handles)?;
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
