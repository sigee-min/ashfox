//! Read handles and disjoint query lanes on the projection task pool.
use crate::regional::{
    AshfoxRegionalState,
    voxels::{Published, Resident},
};
use ashfox_voxel_core::{Error, World};
use bevy::tasks::AsyncComputeTaskPool;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

#[ouroboros::self_referencing]
struct Pinned {
    cover: Arc<Resident>,
    #[borrows(cover)]
    #[covariant]
    root: Arc<Published<'this>>,
}

/// Owns both the borrowed input tables and the exact root sampled from their cover.
/// Dropping the last reader releases both reservations.
pub struct VoxelRead {
    pin: Pinned,
    /// Absolute metres per block in this generation.
    block_meters: f64,
}

impl AshfoxRegionalState {
    /// Capture without retaining an ECS borrow or the current publication slot.
    pub fn pin_voxels(&self) -> Option<VoxelRead> {
        let open = self.open.as_ref()?;
        let cover = open.voxels.as_ref()?.live.load_full();
        Some(VoxelRead::capture(cover, open.index.header.block_meters))
    }
}

impl VoxelRead {
    pub(crate) fn capture(cover: Arc<Resident>, block_meters: f64) -> Self {
        Self {
            pin: Pinned::new(cover, |cover| cover.snapshot()),
            block_meters,
        }
    }
    pub(crate) fn cover(&self) -> &Resident {
        self.pin.borrow_cover()
    }
    pub(crate) fn published(&self) -> &Published<'_> {
        self.pin.borrow_root()
    }
    /// Cast only against placements attached to this revision.
    pub fn cast(
        &self,
        requests: &ashfox_voxel_core::Casts<'_>,
        i: usize,
    ) -> Result<Option<ashfox_voxel_core::Hit>, Error> {
        let root = self.published();
        requests.at_attached(root, i, |id| !root.detached.contains(&id))
    }
    /// Scale at the time of publication.
    pub fn block_meters(&self) -> f64 {
        self.block_meters
    }

    /// Coordinates in block units. Placements and edit identity are frozen together.
    pub fn world(&self) -> &World<'_> {
        self.pin.borrow_root()
    }
}

/// Reserve one scratch per available lane. Call once from the submitting thread.
/// Discard output on cancellation. Completed rows are always in input order.
pub fn run_batch<T: Send, S: Send>(
    output: &mut [T],
    scratch: &mut [S],
    cancelled: &AtomicBool,
    sample: impl Fn(usize, &mut S, &mut T) + Sync,
) -> Result<(), Error> {
    if output.is_empty() {
        return Ok(());
    }
    let pool = AsyncComputeTaskPool::get();
    let lanes = scratch.len().min(pool.thread_num()).min(output.len());
    if lanes == 0 {
        return Err(Error::Capacity);
    }
    let stride = output.len().div_ceil(lanes);
    let run = |start: usize, lane: &mut S, rows: &mut [T]| {
        for (offset, row) in rows.iter_mut().enumerate() {
            if cancelled.load(Ordering::Acquire) {
                return Err(Error::Cancelled);
            }
            sample(start + offset, lane, row);
        }
        Ok(())
    };
    if lanes == 1 {
        return run(0, &mut scratch[0], output);
    }
    pool.scope(|scope| {
        let run = &run;
        for (i, (lane, rows)) in scratch
            .iter_mut()
            .zip(output.chunks_mut(stride))
            .enumerate()
        {
            scope.spawn(async move { run(i * stride, lane, rows) });
        }
    })
    .into_iter()
    .collect()
}
