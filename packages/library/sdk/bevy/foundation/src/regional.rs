//! The index and tile selection of a regional world (`spec/regionalIndex.ts`).
//!
//! Positions are blocks in X and Z and half-block ticks in Y. A host decides which tiles to show
//! and when to load them, never what a tile holds. This module needs no renderer.

pub mod acoustics;
mod movement;
mod ray;
mod select;
pub mod spatial;
pub use ashfox_spatial::*;
pub use movement::{
    REGIONAL_WALK_RADIUS, RegionalFlightPose, RegionalPose, plan_regional_walk, regional_flight_at,
    regional_life_share, regional_pose_at,
};
pub use ray::{RayBrick, RaySection, read_ray_section};
pub use select::{RegionalRoots, select_regional_tiles};
