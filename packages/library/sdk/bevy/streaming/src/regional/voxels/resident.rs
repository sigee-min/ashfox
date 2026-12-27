//! The stream already selects the first complete cover and subsequent refinements.
//! A job borrows the verified bytes until its entire revision is retired.
use super::{
    Generation, Layout,
    core::{Budget, CELLS, Error, GROUND_CORNERS, Placement, Revision, World},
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
    pub layout: &'a Layout<'a>,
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
        let layout = catalog.layout(&placements)?;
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
        let live = World::new(revision, &catalog.blocks, &layout.tiles, budget)?;
        run(Resident {
            world: live,
            layout: &layout,
            materials: &materials,
            generation: &data,
        })
        .await
    })
}

impl Layout<'_> {
    /// Cold lighting reads one shared linked world, including neighbouring
    /// sections. Each task owns one pair of scratch pages and writes only its
    /// section's exposed ranges. Return after all workers finish.
    pub fn illuminate(
        &self,
        world: &World,
        emit: impl Fn(usize, &[u8]) -> Result<(), Error> + Sync,
    ) -> Result<(), Error> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let pool = AsyncComputeTaskPool::get();
        let next = AtomicUsize::new(0);
        let jobs = pool.scope(|scope| {
            for _ in 0..pool.thread_num().min(self.sections.len()) {
                scope.spawn(async {
                    let mut shell = vec![[0; 2]; 6 * CELLS];
                    let mut terrain = vec![[0; 4]; GROUND_CORNERS];
                    while let Some(indices) =
                        self.sections.get(next.fetch_add(1, Ordering::Relaxed))
                    {
                        world.light_section(indices, &mut shell, &mut terrain, &emit)?;
                    }
                    Ok(())
                });
            }
        });
        jobs.into_iter().collect()
    }
}
