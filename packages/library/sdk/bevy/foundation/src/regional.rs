//! The index and tile selection of a regional world (`spec/regionalIndex.ts`).
//!
//! Positions are blocks in X and Z and half-block ticks in Y. A host decides which tiles to show
//! and when to load them, never what a tile holds. This module needs no renderer.

pub mod acoustics;
mod arrays;
mod index;
mod movement;
mod ray;
mod select;
pub mod spatial;

pub use arrays::{
    RegionalArrays, RegionalGlow, RegionalLayer, RegionalMaps, RegionalTextureArray, SurfaceFamily,
};
pub use index::{
    Box16, LeafMotion, LightAppearance, OpeningKind, REGIONAL_INDEX_FILE, REGIONAL_INDEX_FORMAT,
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalArchetypeFile, RegionalBatch, RegionalBounds, RegionalBox, RegionalBrick,
    RegionalBrickPack, RegionalClosing, RegionalClusterRun, RegionalDecoration, RegionalDrawRange,
    RegionalError, RegionalExtent, RegionalFileRef, RegionalFlight, RegionalFragment,
    RegionalFragments, RegionalHeader, RegionalIndex, RegionalInterior, RegionalLeaf,
    RegionalLight, RegionalLightMember, RegionalLightWhen, RegionalPlacement, RegionalPoint,
    RegionalProp, RegionalPropLayer, RegionalPropPage, RegionalRange, RegionalRevision,
    RegionalTarget, RegionalTileRecord, RegionalVoxelDirectory, RoomEmitter, RoomOpeningRecord,
    RoomSupport, RoomSurface, RoomWall, StructureRoomRecord, TileKey, read_regional_index,
};
pub use movement::{
    REGIONAL_WALK_RADIUS, RegionalCell, RegionalFlightPose, RegionalGroundFn, RegionalPose,
    RegionalWay, find_regional_way, plan_regional_walk, regional_flight_at, regional_life_share,
    regional_pose_at,
};
pub use ray::{RayBrick, RaySection, read_ray_section};
pub use select::{RegionalRoots, select_regional_tiles};
