//! Streaming of a regional world: verified reads, the tile state machine, queries over the loaded
//! finest ground and, with a renderer, the picture.

#[cfg(feature = "render")]
mod draw;
mod plugin;
mod query;
mod source;
mod spatial;
mod stream;
mod tile;
#[doc(hidden)]
pub mod voxels;
pub use voxels::{RegionalVoxels, VoxelAction, VoxelEdit, VoxelError, VoxelRevision};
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
