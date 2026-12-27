//! Opening geometry and collision sweeps.
use super::SpatialReader;
use crate::foundation::regional::{
    LeafMotion, RegionalLeaf,
    spatial::{Instance, Layer, Path, Probe, SpatialQuery},
};
use bevy::math::DVec3 as V;
mod sweep;
pub use sweep::interaction_blocked;
/// How an obstructed motion ends.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Obstruction {
    /// Remain at the last safe pose until another use.
    Stop,
    /// Return towards the previous endpoint.
    Reverse,
}
/// An authored placement binding in absolute metres.
pub struct InteractionLeaf {
    /// Stable placement id.
    pub placement: String,
    /// Local frame id.
    pub id: String,
    /// Rest pivot in world metres.
    pub pivot: V,
    /// Signed world unit axis for rotation or world displacement per grid sixteenth.
    pub axis: V,
    /// Scalar convention.
    pub motion: LeafMotion,
    /// Last committed scalar on registration.
    pub initial: f64,
    /// Inactive endpoint.
    pub closed: f64,
    /// Active endpoint.
    pub open: f64,
    /// Positive scalar travel per fixed tick.
    pub step: f64,
    /// Response to a blocked sweep.
    pub obstruction: Obstruction,
}
impl InteractionLeaf {
    /// Bind the sweep to a decoded placement. Set initial on restoration.
    pub fn bind(
        instance: &Instance<'_>,
        spec: &RegionalLeaf,
        block_meters: f64,
        closed: f64,
        open: f64,
        step: f64,
        obstruction: Obstruction,
    ) -> Option<Self> {
        let pivot = instance
            .root
            .point(instance.body.frames.get(&spec.id)?.pos.into());
        let mut axis =
            bevy::math::DMat3::from_cols_array_2d(&instance.root.basis) * V::from(spec.axis);
        if spec.motion == LeafMotion::Slide {
            axis *= block_meters / 16.;
        }
        Some(Self {
            placement: instance.id.clone(),
            id: spec.id.clone(),
            pivot,
            axis,
            motion: spec.motion,
            initial: spec.rest,
            closed,
            open,
            step,
            obstruction,
        })
    }
}
/// A resolved moving capsule.
pub struct InteractionBody {
    /// Previous centre.
    pub from: V,
    /// Current centre.
    pub to: V,
    /// Centre to one cap.
    pub axis: V,
    /// Radius in metres.
    pub radius: f64,
}
