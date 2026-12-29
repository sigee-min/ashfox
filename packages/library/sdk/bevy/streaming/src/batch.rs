//! Disjoint query lanes on the projection task pool.
use crate::regional::AshfoxRegionalState;
pub use ashfox_spatial::voxels::VoxelRead;
use ashfox_voxel_core::Error;
use bevy::tasks::AsyncComputeTaskPool;
use std::sync::atomic::{AtomicBool, Ordering};

impl AshfoxRegionalState {
    /// Capture without retaining an ECS borrow or the current publication slot.
    pub fn pin_voxels(&self) -> Option<VoxelRead> {
        let open = self.open.as_ref()?;
        let cover = open.voxels.as_ref()?.live.load_full();
        Some(VoxelRead::capture(cover, open.index.header.block_meters))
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
