//! The index and tile selection of a regional world (`spec/regionalIndex.ts`).
//!
//! Positions are blocks in X and Z and half-block ticks in Y. A host decides which tiles to show
//! and when to load them, never what a tile holds. This module needs no renderer.

pub mod acoustics;
mod movement;
mod ray;
mod select;
pub mod spatial;
pub use ashfox_spatial::{
    Box16, LightAppearance, OpeningKind, REGIONAL_INDEX_FILE, REGIONAL_INDEX_FORMAT,
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalArchetypeFile, RegionalArrays, RegionalBatch, RegionalBounds, RegionalBox,
    RegionalBrick, RegionalBrickPack, RegionalCell, RegionalClosing, RegionalClusterRun,
    RegionalDecoration, RegionalDrawRange, RegionalError, RegionalExtent, RegionalFileRef,
    RegionalFlight, RegionalFragment, RegionalFragments, RegionalGlow, RegionalGroundFn,
    RegionalHeader, RegionalIndex, RegionalInterior, RegionalLayer, RegionalLight,
    RegionalLightMember, RegionalMaps, RegionalPlacement, RegionalPoint, RegionalPropLayer,
    RegionalPropPage, RegionalRange, RegionalRevision, RegionalSupport, RegionalTarget,
    RegionalTextureArray, RegionalTileRecord, RegionalVoxelDirectory, RegionalWay, RoomEmitter,
    RoomOpeningRecord, RoomSurface, RoomWall, StructureRoomRecord, SurfaceFamily, TileKey,
    find_regional_way, read_regional_index,
};
pub use movement::{
    REGIONAL_WALK_RADIUS, RegionalFlightPose, RegionalPose, plan_regional_walk, regional_flight_at,
    regional_life_share, regional_pose_at,
};
pub use ray::{RayBrick, RaySection, read_ray_section};
pub use select::{RegionalRoots, regional_fine_slack, select_regional_tiles};
