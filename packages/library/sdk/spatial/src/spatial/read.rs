//! A captured index is independent of subsequent load, edit and origin commands.
use super::*;
use core::sync::atomic::Ordering;

/// A read-only spatial generation. Share this guard between disjoint task lanes.
pub struct SpatialRead(SpatialWorld);

impl Drop for SpatialRead {
    fn drop(&mut self) {
        self.0.pins.fetch_sub(1, Ordering::Release);
    }
}
impl core::ops::Deref for SpatialRead {
    type Target = SpatialWorld;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
impl SpatialWorld {
    /// Pin immutable trees and cell data without retaining an ECS resource borrow.
    /// A failed reservation does not disturb the publisher or any existing readers.
    pub fn pin(&self) -> Result<SpatialRead, RegionalError> {
        if self
            .pins
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                (n < ashfox_voxel_core::Limits::DEFAULT.revisions).then(|| n + 1)
            })
            .is_err()
        {
            return fail("spatial pin capacity");
        }
        Ok(SpatialRead(Self {
            layers: self.layers.clone(),
            epoch: self.epoch,
            revision: self.revision.clone(),
            scale: self.scale,
            side: self.side,

            budget: self.budget,
            owner: self.owner.clone(),
            frame: self.frame,
            leaves: self.leaves.clone(),
            pending: BTreeMap::new(),
            voxels: self.voxels.clone(),
            moving: self.moving.clone(),
            rotations: self.rotations.clone(),
            overrides: self.overrides.clone(),
            seconds: self.seconds,
            pins: self.pins.clone(),
        }))
    }
}

/// Contact input columns in absolute metres. Each output row has its own frame credit.
pub struct Contacts<'a> {
    /// Starting centres.
    pub origins: &'a [Point],
    /// Probes in request order.
    pub probes: &'a [Probe],
    /// Explicit motion or overlap.
    pub paths: &'a [Path],
    /// Per-request hit cap.
    pub limit: usize,
}

impl Contacts<'_> {
    /// Borrow the answer until the next use of this lane. Split frame credit before dispatch.
    pub fn at<'a>(
        &self,
        world: &'a SpatialRead,
        i: usize,
        scratch: &'a mut SpatialScratch,
        allowance: &mut SpatialAllowance,
    ) -> Option<SpatialAnswer<'a>> {
        let query = SpatialQuery {
            origin: *self.origins.get(i)?,
            probe: *self.probes.get(i)?,
            path: *self.paths.get(i)?,
            limit: self.limit,
            layers: None,
            exclude: None,
        };
        Some(world.query(&query, scratch, allowance))
    }
}
