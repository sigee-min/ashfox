//! Streaming of a regional world: verified reads, the tile state machine, queries over the loaded
//! finest ground and, with a renderer, the picture.

#[cfg(feature = "render")]
mod draw;
mod edits;
pub use edits::{BlockPlacement, RegionalChange};
mod plugin;
mod quads;
mod query;
mod source;
mod spatial;
mod stream;
mod tile;
/// Opt-in local brick transport. The streaming plugin keeps its static renderer.
#[doc(hidden)]
pub mod voxels;
mod world;

#[cfg(feature = "render")]
pub use draw::AshfoxRegionalLook;
pub use plugin::{
    AshfoxRegionalConfig, AshfoxRegionalPlugin, AshfoxRegionalState, AshfoxRegionalWorld,
    AshfoxRegionalWorldFailed, AshfoxRegionalWorldReady, AshfoxTileFailed, AshfoxTileLeft,
    AshfoxTileShown,
};
pub use query::{
    AshfoxRegionalGround, RegionalGroundData, RegionalPath, RegionalSubSpan, RegionalVerticalSpan,
};
pub use stream::{RegionalBudget, RegionalStep, RegionalStream, RegionalStreamStats};
pub use world::AshfoxTile;
