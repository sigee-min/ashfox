//! Asynchronous, fail-closed Bevy `AssetLoader`s for Ashfox manifests and regional generations.
//!
//! All I/O and JSON decoding run inside `AssetLoader::load` off the main thread.
//! No bare `.json` extension is registered so unrelated JSON assets are never captured.

pub mod game;
pub mod motion;
mod regional;

mod tracker;
pub use ashfox_spatial::{sha256_hex, verify_regional_bytes};

pub use game::impact::{ImpactMatrix, ImpactMatrixLoader};
pub use game::sprite::{SpriteAtlas, SpriteAtlasLoader, SpritePlayer, SpriteSample};
pub use game::ui::{UiLoader, UiProduct};
pub use game::{
    AshfoxGameManifest, AshfoxGameManifestLoader, AshfoxWorldEntry, GAME_ASSETS_FORMAT,
    GAME_ASSETS_VERSION, GameAssetEntry, GameFileRecord,
};
pub use regional::{AshfoxRegionalGeneration, AshfoxRegionalGenerationLoader, regional_file_path};
pub use tracker::{
    AshfoxAssetRequest, AshfoxAssetState, AshfoxAssetStatusEvent, AshfoxAssetTracker,
};

use crate::{AshfoxSet, AshfoxWorldPhase, configure_ashfox_sets};
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetApp, AssetPath};
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::state::app::{AppExtStates, StatesPlugin};
use std::path::{Component as PathComponent, Path};
use thiserror::Error;

/// Fail-closed manifest loading and validation error.
#[derive(Debug, Error)]
pub enum AshfoxManifestError {
    /// A regional generation failed verification.
    #[error(transparent)]
    Regional(#[from] ashfox_spatial::RegionalError),
    /// No baked glyph for this NFC scalar.
    #[error("MissingGlyph U+{0:04X}")]
    MissingGlyph(u32),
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

pub(crate) fn invalid(msg: impl Into<String>) -> AshfoxManifestError {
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

pub(crate) fn check_non_empty(s: &str, label: &str) -> Result<(), AshfoxManifestError> {
    if s.is_empty() {
        return Err(invalid(format!("{label} must be non-empty")));
    }
    Ok(())
}

pub(crate) fn check_positive_finite(v: f64, label: &str) -> Result<(), AshfoxManifestError> {
    if !v.is_finite() || v <= 0.0 {
        return Err(invalid(format!("{label} must be finite and > 0, got {v}")));
    }
    Ok(())
}

/// Registers Ashfox manifest and regional asset types, async loaders, state cleanup, and event sync.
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
            .init_asset::<motion::MotionSet>()
            .register_asset_loader(motion::MotionLoader::default())
            .init_asset::<ImpactMatrix>()
            .register_asset_loader(ImpactMatrixLoader)
            .init_asset::<UiProduct>()
            .register_asset_loader(UiLoader)
            .init_asset::<SpriteAtlas>()
            .register_asset_loader(SpriteAtlasLoader)
            .init_asset::<AshfoxRegionalGeneration>()
            .register_asset_loader(AshfoxRegionalGenerationLoader)
            .register_asset_loader(AshfoxGameManifestLoader)
            .init_resource::<AshfoxAssetTracker>();
        configure_ashfox_sets(app);
        app.add_systems(
            Update,
            (
                tracker::flush_deferred_events,
                tracker::sync_asset_events::<AshfoxGameManifest>,
                tracker::sync_asset_events::<ImpactMatrix>,
                tracker::sync_asset_events::<UiProduct>,
                tracker::sync_asset_events::<SpriteAtlas>,
                tracker::sync_asset_events::<AshfoxRegionalGeneration>,
                tracker::sync_untyped_failures,
            )
                .in_set(AshfoxSet::AssetSync),
        );
        app.add_observer(tracker::on_request_removed::<AshfoxGameManifest>)
            .add_observer(tracker::on_request_removed::<ImpactMatrix>)
            .add_observer(tracker::on_request_removed::<UiProduct>)
            .add_observer(tracker::on_request_removed::<SpriteAtlas>)
            .add_observer(tracker::on_request_removed::<AshfoxRegionalGeneration>);
    }
}
