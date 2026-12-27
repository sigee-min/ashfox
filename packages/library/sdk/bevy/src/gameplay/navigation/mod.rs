//! Changed spatial bounds.
use bevy::math::DVec3 as V;
/// World bounds covering previous and new geometry or residency.
pub struct NavigationChange {
    /// Inclusive lower corner.
    pub min: V,
    /// Inclusive upper corner.
    pub max: V,
}
