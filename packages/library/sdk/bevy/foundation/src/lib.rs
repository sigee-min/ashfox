//! Renderer-free Bevy 0.20.1 foundation for Ashfox manifests and large-world floating origin.
//!
//! This crate intentionally excludes `bevy_render` and `bevy_pbr`. It owns:
//! - [`AshfoxSet`]: canonical frame ordering across all Ashfox domains.
//! - [`AssetKey`], [`ChunkCoord`], [`SocketId`], and [`WorldChunkFileKind`]: typed identities.
//! - [`AshfoxAssetsPlugin`]: async off-thread `AssetLoader`s for `manifest.json`, `.world.json`,
//!   and chunk `.meta.json` with generation-tracked ready/failed/cancelled state.
//! - [`AshfoxOriginPlugin`]: [`GridCell`] + bounded local [`bevy::transform::components::Transform`]
//!   floating origin with checked wide/`f64` math and interpolation-preserving rebasing.

pub mod assets;
pub mod delivery;
#[cfg(feature = "client")]
pub mod glb;
pub mod origin;
pub mod regional;

use bevy::app::App;
use bevy::ecs::schedule::{ApplyDeferred, IntoScheduleConfigs, SystemSet};
use bevy::state::state::States;
use core::fmt;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use assets::{
    AshfoxAssetRequest, AshfoxAssetState, AshfoxAssetStatusEvent, AshfoxAssetTracker,
    AshfoxAssetsPlugin, AshfoxChunkMeta, AshfoxChunkMetaLoader, AshfoxGameManifest,
    AshfoxGameManifestLoader, AshfoxManifestError, AshfoxRegionalGeneration,
    AshfoxRegionalGenerationLoader, AshfoxWorldEntry, AshfoxWorldManifest,
    AshfoxWorldManifestLoader, GAME_ASSETS_FORMAT, GAME_ASSETS_VERSION, GameAssetEntry,
    GameFileRecord, WORLD_HEIGHT_BIN_LAYOUT, WORLD_MANIFEST_SCHEMA_VERSION, WORLD_TIME_STAGES,
    WorldChunkRef, WorldHeightBinFormat, regional_file_path, resolve_manifest_relative,
    verify_regional_bytes,
};
pub use delivery::{
    AshfoxWorldDeliveryLoader, Ktx2HeaderInfo, Sha256Hasher, TerrainArrayProfile,
    TerrainArraySlotId, TerrainArraySlotRecord, TerrainArraysDescriptor, WORLD_DELIVERY_FILE,
    WORLD_DELIVERY_FORMAT, WORLD_DELIVERY_GENERATION_DOMAIN, WORLD_DELIVERY_MAX_FILE_BYTES,
    WORLD_DELIVERY_MAX_FILES, WORLD_DELIVERY_MAX_PARTS, WORLD_DELIVERY_VERSION,
    WORLD_HOSTED_MAX_FILE_BYTES, WORLD_OOO_MAX_BYTES, WORLD_PART_MAX_BYTES,
    WORLD_TERRAIN_ARRAY_SLOTS, WORLD_TERRAIN_ARRAYS_ENCODER_ID, WORLD_TERRAIN_ARRAYS_FILE,
    WORLD_TERRAIN_ARRAYS_FORMAT, WORLD_TERRAIN_ARRAYS_GENERATION_DOMAIN,
    WORLD_TERRAIN_ARRAYS_VERSION, WorldDeliveryError, WorldDeliveryFileRecord, WorldDeliveryLayout,
    WorldDeliveryLimits, WorldDeliveryManifest, WorldDeliveryPartRecord, WorldDeliveryReader,
    WorldDeliveryStats, compute_terrain_arrays_generation, compute_world_delivery_generation,
    is_safe_world_delivery_path, is_world_delivery_part_path, parse_terrain_arrays_descriptor,
    parse_world_delivery, sha256_hex, validate_ktx2_header, verify_world_delivery_dir,
    world_delivery_part_path, world_delivery_physical_paths,
};
#[cfg(feature = "client")]
pub use glb::{
    AshfoxGlbAssetReader, GlbDecodeLimits, GlbNormalizeError, GlbNormalizeStats,
    TerrainArrayGlbContext, ashfox_glb_source, ashfox_glb_source_with_terrain, normalize_glb,
    normalize_glb_with_terrain, register_ashfox_glb_source,
    register_ashfox_glb_source_with_terrain,
};
pub use origin::{
    AshfoxOriginConfig, AshfoxOriginPlugin, CellLocalOffset, DEFAULT_CELL_SIZE_M,
    FloatingOriginObserver, FloatingOriginRoot, GridCell, InterpolationHistory, OriginAnchor,
    OriginError, OriginShiftEvent, local_quantization_bound, normalize_cell_local, relative_f32,
    to_world_f64,
};

/// Ordered frame sets shared across Ashfox Bevy domains (epic #3434).
///
/// Explicit [`ApplyDeferred`] boundaries sit between stages so deferred commands,
/// spawns, and triggered observer events commit before the next domain executes.
#[derive(Debug, Hash, PartialEq, Eq, Clone, Copy, SystemSet)]
pub enum AshfoxSet {
    /// Synchronizes asynchronous asset completion/failure/cancellation transitions.
    AssetSync,
    /// Rebases floating-origin roots and observer before streaming and physics.
    OriginShift,
    /// Diffs loaded and target world chunks around the rebased observer.
    StreamDiff,
    /// Spawns or despawns world entities within frame budgets.
    SpawnBudget,
    /// Binds look/material data onto spawned entities (visual domains only).
    LookBind,
    /// Advances animation state and masked layers.
    AnimationSync,
    /// Resolves typed socket attachments after pose updates.
    SocketSync,
}

/// Top-level world lifecycle phase for [`bevy::state::state_scoped::DespawnOnExit`] cleanup.
#[derive(States, Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum AshfoxWorldPhase {
    /// No active world session is mounted.
    #[default]
    Idle,
    /// A world session is active; entities marked with `DespawnOnExit(AshfoxWorldPhase::Active)`
    /// are automatically despawned when transitioning back to [`Self::Idle`].
    Active,
}

/// Configures the canonical [`AshfoxSet`] chain with explicit deferred-command boundaries.
///
/// Safe to call from multiple Ashfox plugins; duplicate chain edges are idempotent in Bevy.
pub fn configure_ashfox_sets(app: &mut App) {
    use bevy::app::Update;
    app.configure_sets(
        Update,
        (
            AshfoxSet::AssetSync,
            AshfoxSet::OriginShift,
            AshfoxSet::StreamDiff,
            AshfoxSet::SpawnBudget,
            AshfoxSet::LookBind,
            AshfoxSet::AnimationSync,
            AshfoxSet::SocketSync,
        )
            .chain(),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::AssetSync)
            .before(AshfoxSet::OriginShift),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::OriginShift)
            .before(AshfoxSet::StreamDiff),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::StreamDiff)
            .before(AshfoxSet::SpawnBudget),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::SpawnBudget)
            .before(AshfoxSet::LookBind),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::LookBind)
            .before(AshfoxSet::AnimationSync),
    );
    app.add_systems(
        Update,
        ApplyDeferred
            .after(AshfoxSet::AnimationSync)
            .before(AshfoxSet::SocketSync),
    );
}

/// Error returned when constructing a typed domain identifier from invalid text.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum IdentityError {
    /// Identifier was empty or contained only whitespace.
    #[error("{kind} must be non-empty")]
    Empty {
        /// Identifier category (`AssetKey` or `SocketId`).
        kind: &'static str,
    },
    /// Identifier contained ASCII control characters.
    #[error("{kind} contains control characters: {value:?}")]
    ControlChar {
        /// Identifier category (`AssetKey` or `SocketId`).
        kind: &'static str,
        /// Rejected raw string.
        value: String,
    },
}

fn validate_non_empty_id(kind: &'static str, raw: String) -> Result<String, IdentityError> {
    if raw.trim().is_empty() {
        return Err(IdentityError::Empty { kind });
    }
    if raw.chars().any(char::is_control) {
        return Err(IdentityError::ControlChar { kind, value: raw });
    }
    Ok(raw)
}

/// Typed, validated Ashfox asset identifier (never a raw `Entity`).
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct AssetKey(String);

impl AssetKey {
    /// Validates and constructs a new [`AssetKey`].
    pub fn new(raw: impl Into<String>) -> Result<Self, IdentityError> {
        validate_non_empty_id("AssetKey", raw.into()).map(Self)
    }

    /// Returns the underlying string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for AssetKey {
    type Error = IdentityError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<AssetKey> for String {
    fn from(value: AssetKey) -> Self {
        value.0
    }
}

impl fmt::Display for AssetKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Typed, validated socket identifier on an asset or rig contract.
#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct SocketId(String);

impl SocketId {
    /// Validates and constructs a new [`SocketId`].
    pub fn new(raw: impl Into<String>) -> Result<Self, IdentityError> {
        validate_non_empty_id("SocketId", raw.into()).map(Self)
    }

    /// Returns the underlying string slice.
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl TryFrom<String> for SocketId {
    type Error = IdentityError;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::new(value)
    }
}

impl From<SocketId> for String {
    fn from(value: SocketId) -> Self {
        value.0
    }
}

impl fmt::Display for SocketId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Per-chunk sidecar file kinds defined by `worldManifest.ts` (`WORLD_CHUNK_FILES`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WorldChunkFileKind {
    /// Chunk geometry (`chunks/c_<cx>_<cz>.glb`).
    Glb,
    /// Column-top u16 heightfield (`chunks/c_<cx>_<cz>.height.bin`).
    Height,
    /// Walkability bitmask (`chunks/c_<cx>_<cz>.nav.bin`).
    Nav,
    /// Subterranean span data (`chunks/c_<cx>_<cz>.sub.bin`).
    Sub,
    /// Voxel GI brick volume (`chunks/c_<cx>_<cz>.gi.bin`).
    Gi,
    /// Voxel ray grid (`chunks/c_<cx>_<cz>.ray.bin`).
    Ray,
    /// Chunk metadata sidecar (`chunks/c_<cx>_<cz>.meta.json`).
    Meta,
}

impl WorldChunkFileKind {
    /// Canonical filename suffix matching `worldManifest.ts`.
    pub const fn suffix(self) -> &'static str {
        match self {
            Self::Glb => ".glb",
            Self::Height => ".height.bin",
            Self::Nav => ".nav.bin",
            Self::Sub => ".sub.bin",
            Self::Gi => ".gi.bin",
            Self::Ray => ".ray.bin",
            Self::Meta => ".meta.json",
        }
    }
}

/// Canonical integer world chunk coordinate `(cx, cz)`.
#[derive(
    Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize,
)]
pub struct ChunkCoord {
    /// Chunk index along `+X`.
    pub cx: i32,
    /// Chunk index along `+Z`.
    pub cz: i32,
}

impl ChunkCoord {
    /// Creates a new chunk coordinate.
    pub const fn new(cx: i32, cz: i32) -> Self {
        Self { cx, cz }
    }

    /// Returns the manifest-relative path `chunks/c_<cx>_<cz><suffix>`.
    pub fn file_path(self, kind: WorldChunkFileKind) -> String {
        format!("chunks/c_{}_{}{}", self.cx, self.cz, kind.suffix())
    }
}

impl fmt::Display for ChunkCoord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "({}, {})", self.cx, self.cz)
    }
}
