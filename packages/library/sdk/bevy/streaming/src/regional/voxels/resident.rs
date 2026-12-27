//! The stream already selects the first complete cover and subsequent refinements.
//! A job borrows the verified bytes until its entire revision is retired.
use super::{
    Generation,
    core::{Budget, Error, Placement, Revision, Tile, World},
};
use bevy::tasks::{AsyncComputeTaskPool, Task};
use std::{future::Future, pin::Pin, sync::Arc};

/// One loaded brick range and its instances in the requested cover.
pub struct Input {
    pub bytes: Arc<[u8]>,
    pub layers: usize,
    pub placements: Vec<Placement>,
    pub distance_squared: u64,
}

/// The active query world and its immutable render inputs have the same lifetime.
pub struct Resident<'a> {
    pub world: World<'a>,
    pub tiles: &'a [Tile<'a>],
    pub materials: &'a [u32],
    pub generation: &'a Generation<'a>,
}

pub type Work<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + Send + 'a>>;

/// Submit just the selected cover. The callback runs off the main thread after
/// every range has linked; its future retains the live world and borrowed pages.
/// Dropping the task retires the job, including any uncommitted revision.
pub fn prepare<T: Send + 'static>(
    mut cover: Vec<Input>,
    revision: Revision<'_>,
    budget: Budget,
    run: impl for<'a> FnOnce(Resident<'a>) -> Work<'a, T> + Send + 'static,
) -> Task<Result<T, Error>> {
    let world = revision.world.to_owned();
    let digest = revision.digest.to_owned();
    let (generation, serial) = (revision.generation, revision.revision);
    AsyncComputeTaskPool::get().spawn(async move {
        let mut data = Generation::default();
        let mut placements = Vec::new();
        cover.sort_by_key(|s| s.distance_squared);
        for source in &cover {
            let id = data.read(&source.bytes, source.layers)?;
            placements.extend(source.placements.iter().map(|p| (id, *p)));
        }
        let catalog = data.link()?;
        let tiles = catalog.tiles(&placements)?;
        let materials = data
            .materials
            .iter()
            .map(|m| u32::from(m.layer.unwrap_or_default()))
            .collect::<Vec<_>>();
        let revision = Revision {
            world: &world,
            digest: &digest,
            generation,
            revision: serial,
        };
        let live = World::new(revision, &catalog.blocks, &tiles, budget)?;
        run(Resident {
            world: live,
            tiles: &tiles,
            materials: &materials,
            generation: &data,
        })
        .await
    })
}
