//! Regional voxel asset scheduling and view selection.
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
/// What stays drawn whatever way a camera looks: the ground about each eye and about the
/// support under it. A brick enters at half a finest tile and leaves at a whole one, so a
/// step or a turn back finds it drawn. Where memory is short it gives way from the outside:
/// first what is only kept, then all but the bricks touching the eye and the support.
pub(super) struct Near {
    focus: Vec<[i32; 3]>,
    ahead: Option<[i32; 3]>,
    admit: f64,
    keep: f64,
}
impl Near {
    pub fn new(
        index: &RegionalIndex,
        keys: &BTreeSet<TileKey>,
        eyes: &[Eye],
        ahead: Option<Eye>,
        short: u8,
    ) -> Self {
        let side = index.header.tile_blocks as i32 / 16;
        let brick = |eye: &Eye| (eye.at / 16.).floor().as_ivec3().to_array();
        let mut focus: Vec<_> = eyes.iter().map(brick).collect();
        for i in 0..focus.len() {
            let [x, y, z] = focus[i];
            let tile = TileKey::new(0, x.div_euclid(side), z.div_euclid(side));
            let rows = keys.get(&tile).and_then(|k| index.tiles[k].voxels.as_ref());
            let under = rows
                .into_iter()
                .flat_map(|d| &d.bricks)
                .filter(|b| b.at[0] == x && b.at[2] == z && b.at[1] <= y);
            focus.extend(under.map(|b| b.at).max());
        }
        let admit = f64::from(if short < 2 { (side / 2).max(1) } else { 1 });
        Self {
            focus,
            ahead: ahead.as_ref().map(brick),
            admit,
            keep: if short == 0 { 2. * admit } else { admit },
        }
    }

    /// Whether the box, in blocks, stays. `held` says that the last cover drew it.
    pub fn keeps(&self, low: DVec3, high: DVec3, held: impl FnOnce() -> bool) -> bool {
        let gap = |at: &[i32; 3]| {
            let at = DVec3::from_array(at.map(f64::from));
            (low / 16. - at - 1.).max(at - high / 16.).max_element()
        };
        let away = self.focus.iter().map(gap).fold(f64::INFINITY, f64::min);
        away < self.admit
            || self.ahead.as_ref().is_some_and(|at| gap(at) < 1.)
            || away < self.keep && held()
    }
}

pub(super) fn local_view(
    row: &RegionalPlacement,
    model: &RegionalArchetype,
    h: &RegionalHeader,
    keys: &BTreeSet<TileKey>,
    eyes: &[Eye],
    ahead: Option<Eye>,
    near_by: &Near,
    held: (&dyn Fn([i32; 3]) -> bool, &dyn Fn(&str) -> bool),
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
    let sees = |min: DVec3, max: DVec3, inside: bool, held: &dyn Fn() -> bool| {
        if !near {
            return false;
        }
        let (a, b) = (world(min), world(max));
        let (lo, hi) = (a.min(b), a.max(b));
        let kept = near_by.keeps(lo, hi, held);
        if !views.clone().any(|v| {
            let distance = (v.at.clamp(lo, hi) - v.at).length();
            if inside && distance * h.block_meters > REGIONAL_INTERIOR_LOAD_METERS {
                return false;
            }
            kept || (v.view.is_some() || (lo.y <= v.at.y + 16. && hi.y >= v.at.y - 16.))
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
        if sees(lo, lo + DVec3::splat(16.), false, &|| held.0(b.at)) {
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
                &|| held.1(&f.id),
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
