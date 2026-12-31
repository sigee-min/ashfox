//! Renderer-free Bevy 0.20.1 foundation for Ashfox manifests and large-world floating origin.
//!
//! This crate intentionally excludes `bevy_render` and `bevy_pbr`. It owns:
//! - [`AshfoxSet`]: canonical frame ordering across all Ashfox domains.
//! - [`AssetKey`] and [`SocketId`]: typed identities.
//! - [`AshfoxAssetsPlugin`]: asynchronous game manifest and regional generation loaders.
//! - [`AshfoxOriginPlugin`]: [`GridCell`] + bounded local [`bevy::transform::components::Transform`]
//!   floating origin with checked wide/`f64` math and interpolation-preserving rebasing.

pub mod assets;
#[cfg(feature = "client")]
pub mod glb;
pub mod origin;
pub mod regional;

use bevy::app::App;
use bevy::ecs::schedule::{ApplyDeferred, IntoScheduleConfigs, SystemSet};
use bevy::state::state::States;
use bevy::transform::{TransformSystems, systems};
use core::fmt;
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub use assets::{
    AshfoxAssetRequest, AshfoxAssetState, AshfoxAssetStatusEvent, AshfoxAssetTracker,
    AshfoxAssetsPlugin, AshfoxGameManifest, AshfoxGameManifestLoader, AshfoxManifestError,
    AshfoxRegionalGeneration, AshfoxRegionalGenerationLoader, AshfoxWorldEntry, GAME_ASSETS_FORMAT,
    GAME_ASSETS_VERSION, GameAssetEntry, GameFileRecord, ImpactMatrix, ImpactMatrixLoader,
    SpriteAtlas, SpriteAtlasLoader, SpritePlayer, SpriteSample, UiLoader, UiProduct,
    regional_file_path, resolve_manifest_relative, sha256_hex, verify_regional_bytes,
};
#[cfg(feature = "client")]
pub use glb::{
    AshfoxGlbAssetReader, GlbDecodeLimits, GlbNormalizeError, GlbNormalizeStats, ashfox_glb_source,
    normalize_glb, register_ashfox_glb_source,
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
    /// Diffs loaded and target regional tiles around the rebased observer.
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

/// Inside [`TransformSystems::Propagate`], so before Bevy's private audio pass. A sound starts
/// this frame if requested before [`Self::Intake`], else in the next one.
#[derive(Debug, Hash, PartialEq, Eq, Clone, Copy, SystemSet)]
pub enum AshfoxSoundSet {
    /// Producers that need this frame's final transforms.
    Request,
    /// Admits and mixes. Audio players are committed before Bevy's audio pass.
    Intake,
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
    use bevy::app::{PostUpdate, Update};
    app.configure_sets(
        PostUpdate,
        (AshfoxSoundSet::Request, AshfoxSoundSet::Intake)
            .chain()
            .in_set(TransformSystems::Propagate)
            .after(systems::propagate_parent_transforms)
            .after(systems::sync_simple_transforms),
    );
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
