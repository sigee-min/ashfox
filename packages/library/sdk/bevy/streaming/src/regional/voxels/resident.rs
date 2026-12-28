//! One verified product owns all borrows, including the mutable core transaction.
//! Retiring the product releases the world before its grids and backing bytes.
use super::{
    Catalogue, Generation, Layout,
    core::{Budget, CELLS, Error, GROUND_CORNERS, Placement, Revision, World},
};
use crate::regional::{
    source::{RegionalSections, RegionalSource},
    spatial::Cells,
    tile::read_list,
};
use ashfox_bevy_foundation::regional::{
    RegionalFileRef, RegionalIndex, RegionalPlacement, RegionalRevision, TileKey,
};
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task};
use std::{collections::BTreeMap, sync::Arc};

pub(crate) struct Input {
    ground: Vec<(TileKey, RegionalSections)>,
    structures: BTreeMap<usize, Arc<Vec<u8>>>,
    layers: [usize; 2],
    revision: RegionalRevision,
}
pub(crate) struct Linked<'a> {
    pub data: Generation<'a>,
    pub instances: Vec<(usize, Placement)>,
    pub owners: BTreeMap<u64, (TileKey, String, usize)>,
    pub ground: Vec<TileKey>,
}

impl Input {
    async fn read(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
    ) -> Result<Self, String> {
        let h = &index.header;
        let mut ground = Vec::new();
        let mut structures = BTreeMap::new();
        for (&key, record) in &index.tiles {
            if !record.sections.contains_key("bricks") {
                continue;
            }
            let sections = source.sections(record, &["bricks", "placements"]).await?;
            ground.push((key, sections));
        }
        ground.sort_by_key(|(key, _)| *key);
        for (at, a) in h.archetypes.iter().enumerate() {
            if let Some(f) = a.files.iter().find(|f| f.role == "bricks.bin") {
                let bytes = source
                    .file(&RegionalFileRef {
                        path: f.path.clone(),
                        sha256: f.sha256.clone(),
                        bytes: f.bytes,
                    })
                    .await?;
                structures.insert(at, bytes);
            }
        }
        Ok(Self {
            ground,
            structures,
            revision,
            layers: [
                h.arrays.terrain.layers.len(),
                h.arrays.archetype.as_ref().map_or(0, |a| a.layers.len()),
            ],
        })
    }
    fn link(
        &self,
        h: &ashfox_bevy_foundation::regional::RegionalHeader,
    ) -> Result<Linked<'_>, Error> {
        let mut data = Generation::default();
        let mut owners = BTreeMap::new();
        let mut instances = Vec::new();
        let mut ground = Vec::new();
        let mut sections = BTreeMap::new();
        for (&at, bytes) in &self.structures {
            let section = data.read(bytes, self.layers[1])?;
            let props = h.archetypes[at]
                .interior
                .as_ref()
                .map_or(0, |r| r.props.len());
            if data.sections[section]
                .anchors
                .iter()
                .any(|a| a.prop >= props)
            {
                return Err(Error::Invalid);
            }
            sections.insert(at, section);
        }
        for (key, pack) in &self.ground {
            let s = data.read(pack.get("bricks").ok_or(Error::Length)?, self.layers[0])?;
            ground.push(*key);
            instances.push((s, Placement::decode(&[0; 21])?));
            let placements = read_list::<RegionalPlacement>(pack.get("placements"))
                .map_err(|_| Error::Invalid)?;
            for (name, p) in &data.sections[s].placements {
                let row = placements
                    .iter()
                    .find(|row| row.id == *name)
                    .ok_or(Error::Invalid)?;
                let section = *sections.get(&row.archetype).ok_or(Error::Invalid)?;
                if p.id == 0 || owners.insert(p.id, (*key, name.clone(), section)).is_some() {
                    return Err(Error::Invalid);
                }
                instances.push((section, *p));
            }
        }
        Ok(Linked {
            data,
            instances,
            owners,
            ground,
        })
    }
}

pub(crate) const BUDGET: Budget = Budget {
    pages: 32,
    quads: 8192,
    edits: 65536,
    steps: 1 << 20,
};

// The generated Heads and BorrowedFields expose every owner, even those
// used only during construction. Keep the expectation local to the macro.
#[expect(dead_code, reason = "unused fields of generated ownership views")]
mod storage {
    use super::*;
    #[ouroboros::self_referencing(pub_extras)]
    pub(crate) struct Resident {
        pub(crate) input: Input,
        #[borrows(input)]
        #[covariant]
        pub(crate) linked: Linked<'this>,
        #[borrows(linked)]
        #[covariant]
        pub(crate) catalogue: Catalogue<'this>,
        #[borrows(catalogue, linked)]
        #[covariant]
        pub(crate) layout: Layout<'this>,
        #[borrows(input, catalogue, layout)]
        #[covariant]
        pub(crate) world: World<'this>,
    }
}
pub(crate) use storage::Resident;
impl Resident {
    pub(crate) fn load(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
    ) -> Task<Result<Cells, String>> {
        IoTaskPool::get().spawn(async move {
            let input = Input::read(source, index.clone(), revision).await?;
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    Self::try_new(
                        input,
                        |i| i.link(&index.header),
                        |l| l.data.link(),
                        |c, l| c.layout(&l.instances),
                        |i, c, l| {
                            let r = &i.revision;
                            World::new(
                                Revision {
                                    world: &r.world,
                                    digest: &r.base_digest,
                                    generation: r.generation,
                                    revision: r.revision,
                                },
                                &c.blocks,
                                &l.tiles,
                                BUDGET,
                            )
                        },
                    )
                    .and_then(|resident| Cells::new(resident, &index.header))
                    .map_err(|e| format!("regional brick product: {e:?}"))
                })
                .await
        })
    }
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
