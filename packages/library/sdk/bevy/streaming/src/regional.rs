//! Streaming of a regional world: verified reads, the tile state machine, queries over the loaded
//! finest ground and, with a renderer, the picture.

#[cfg(feature = "render")]
mod draw;
mod plugin;
mod query;
mod source;
mod stream;
mod tile;

#[cfg(feature = "render")]
pub use draw::AshfoxRegionalLook;
pub use plugin::{
    AshfoxRegionalConfig, AshfoxRegionalPlugin, AshfoxRegionalState, AshfoxRegionalWorld,
    AshfoxRegionalWorldFailed, AshfoxRegionalWorldReady, AshfoxTileHidden, AshfoxTileShown,
};
pub use query::{
    AshfoxRegionalGround, RegionalGroundData, RegionalPath, RegionalSubSpan, RegionalVerticalSpan,
};
pub use stream::{RegionalBudget, RegionalStep, RegionalStream, RegionalStreamStats};
