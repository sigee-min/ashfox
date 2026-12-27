//! Host-driven fixed simulation.
pub mod combat;
#[cfg(feature = "client")]
pub mod debug;
pub mod control;
pub mod entities;
pub mod delta;
pub mod edits;
pub mod feedback;
pub mod interact;
pub mod navigation;
pub mod mount;
pub mod view;

use crate::foundation::regional::spatial::{SpatialAllowance, SpatialScratch, SpatialWorld};

/// One gameplay batch borrowing a shared snapshot and its own query storage and credit.
pub struct SpatialReader<'a> {
    /// Shared spatial snapshot.
    pub world: &'a SpatialWorld,
    /// Exclusive to this reader until its last contact is consumed.
    pub scratch: &'a mut SpatialScratch,
    /// Reserved from the frame total before dispatch.
    pub allowance: &'a mut SpatialAllowance,
}
