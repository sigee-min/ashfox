//! Streaming of a regional world: verified reads, the tile state machine, queries over the loaded
//! finest ground and, with a renderer, the picture.

#[cfg(feature = "render")]
mod draw;
mod light;
mod light_spec;
mod plugin;
mod query;
mod source;
mod spatial;
mod stream;
mod tile;
pub mod voxels;
pub use voxels::{RegionalVoxels, VoxelError, VoxelRevision};
mod world;

#[cfg(feature = "render")]
pub use draw::AshfoxRegionalLook;
pub use light::read_light_st;
pub use plugin::{
    AshfoxRegionalConfig, AshfoxRegionalPlugin, AshfoxRegionalState, AshfoxRegionalWorldFailed,
    AshfoxRegionalWorldReady, AshfoxRegionalWorlds, AshfoxTileFailed, AshfoxTileLeft,
    AshfoxTileShown, GridPlacement, RegionalRequest, RegionalSlot,
};
pub use query::{
    AshfoxRegionalGround, RegionalGroundData, RegionalPath, RegionalSubSpan, RegionalVerticalSpan,
};
pub use spatial::{PinSet, PinStatus};
pub use stream::{RegionalBudget, RegionalStep, RegionalStream, RegionalStreamStats};
pub use world::AshfoxTile;
