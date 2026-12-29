//! Regional voxel asset scheduling and view selection.
#[cfg(feature = "render")]
use self::core::{CELLS, Error};
use super::{
    source::RegionalSource,
    world::{CoverFailure, Eye},
};
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype, RegionalHeader, RegionalIndex,
    RegionalPlacement, RegionalRevision, TileKey,
};
pub use ashfox_spatial::voxels::*;
use bevy::{
    math::DVec3,
    tasks::{AsyncComputeTaskPool, IoTaskPool, Task},
};
use std::{collections::BTreeSet, sync::Arc};
mod operations;
pub(crate) use operations::Scratch;
pub use operations::{RegionalVoxels, VoxelError, VoxelRevision};
pub(super) fn local_view(
    row: &RegionalPlacement,
    model: &RegionalArchetype,
    h: &RegionalHeader,
    keys: &BTreeSet<TileKey>,
    eyes: &[Eye],
    ahead: Option<Eye>,
) -> LocalView {
    let yaw = (4 - row.turn) % 4;
    let origin = grid_origin(row, model);
    let local = |view: Eye| {
        let mut p = view.at - origin;
        for _ in 0..yaw {
            p = DVec3::new(p.z, p.y, -p.x);
        }
        (p / 16.).floor().as_ivec3().to_array()
    };
    let world = |mut p: DVec3| {
        for _ in 0..yaw {
            p = DVec3::new(-p.z, p.y, p.x);
        }
        p + origin
    };
    let side = h.tile_blocks as f64;
    let views = eyes.iter().copied().chain(ahead);
    let list = model.fragments.as_ref().unwrap();
    let envelope = &list.distant[0];
    let a = world(DVec3::from_array(envelope.min.map(f64::from)));
    let b = world(DVec3::from_array(envelope.max.map(f64::from)));
    let near = views.clone().any(|v| {
        (v.at.clamp(a.min(b), a.max(b)) - v.at).length() * h.block_meters
            <= REGIONAL_INTERIOR_LOAD_METERS
    });
    let sees = |min: DVec3, max: DVec3, inside: bool| {
        if !near {
            return false;
        }
        let (a, b) = (world(min), world(max));
        let (lo, hi) = (a.min(b), a.max(b));
        if !views.clone().any(|v| {
            let distance = (v.at.clamp(lo, hi) - v.at).length();
            if inside && distance * h.block_meters > REGIONAL_INTERIOR_LOAD_METERS {
                return false;
            }
            distance <= 16.
                || (v.view.is_some() || (lo.y <= v.at.y + 16. && hi.y >= v.at.y - 16.))
                    && v.intersects(h, lo - v.at, hi - v.at)
        }) {
            return false;
        }
        keys.iter().any(|k| {
            let x = f64::from(k.x) * side;
            let z = f64::from(k.z) * side;
            x < hi.x && z < hi.z && x + side > lo.x && z + side > lo.z
        })
    };
    let mut visible = BTreeSet::new();
    for b in model.voxels.iter().flat_map(|d| &d.bricks) {
        let lo = DVec3::from_array(b.at.map(f64::from)) * 16.;
        if sees(lo, lo + DVec3::splat(16.), false) {
            visible.insert(b.at);
        }
    }
    let mut fragments = BTreeSet::new();
    for (inside, rows) in [(false, &list.exterior), (true, &list.interior)] {
        for f in rows {
            if sees(
                DVec3::from_array(f.min.map(f64::from)),
                DVec3::from_array(f.max.map(f64::from)),
                inside,
            ) {
                fragments.insert(f.id.clone());
            }
        }
    }
    LocalView {
        eyes: eyes.iter().copied().map(local).collect(),
        ahead: ahead.map(local),
        visible,
        fragments,
    }
}
pub(super) fn load(
    source: RegionalSource,
    index: Arc<RegionalIndex>,
    revision: RegionalRevision,
    cover: Cover,
    frames: Arc<Instances>,
    prior: Option<Arc<Cells>>,
) -> Task<Result<Cells, CoverFailure>> {
    IoTaskPool::get().spawn(async move {
        let input = Input::prepare(
            source,
            index.clone(),
            revision,
            cover,
            frames,
            prior.as_ref(),
        )
        .await?;
        AsyncComputeTaskPool::get()
            .spawn(async move {
                Resident::open(input, &index.header, prior.as_ref())
                    .map_err(|e| CoverFailure::voxel("regional brick product", e))
            })
            .await
    })
}

#[cfg(feature = "render")]
pub(crate) trait Illuminate {
    fn illuminate(
        &self,
        world: &core::Projection,
        emit: impl Fn(usize, &[u8]) -> Result<(), Error> + Sync,
    ) -> Result<(), Error>;
}
#[cfg(feature = "render")]
impl Illuminate for Layout<'_> {
    /// Cold lighting reads one shared linked world, including neighbouring
    /// sections. Each task owns one pair of scratch pages and writes only its
    /// section's exposed ranges. Return after all workers finish.
    fn illuminate(
        &self,
        world: &core::Projection,
        emit: impl Fn(usize, &[u8]) -> Result<(), Error> + Sync,
    ) -> Result<(), Error> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let pool = AsyncComputeTaskPool::get();
        let next = AtomicUsize::new(0);
        let inserted: Vec<_> = (self.tiles.len()..world.tile_count()).collect();
        let jobs = pool.scope(|scope| {
            for _ in 0..pool
                .thread_num()
                .min(self.sections.len() + usize::from(!inserted.is_empty()))
            {
                scope.spawn(async {
                    let mut shell = vec![[0; 2]; 6 * CELLS];
                    let mut terrain = vec![[0; 4]; 4 * world.quad_capacity()];
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(indices) = self
                            .sections
                            .get(i)
                            .or_else(|| (i == self.sections.len()).then_some(&inserted))
                        else {
                            break;
                        };
                        world.light_section(indices, &mut shell, &mut terrain, &emit)?;
                    }
                    Ok(())
                });
            }
        });
        jobs.into_iter().collect()
    }
}
