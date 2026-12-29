//! One verified product owns all borrows, including the published simulation root.
//! Retiring the product releases the world before its grids and backing bytes.
use super::{
    Catalogue, Generation, Instances, Layout, LocalView,
    core::{
        Budget, CELLS, Coverage, Demand, Error, GroundLeaf, Limits, Placement, Revision, Snapshot,
        World, structure_demand, terrain_demand,
    },
};
use crate::regional::{source::RegionalSource, spatial::Cells};
use ashfox_bevy_foundation::regional::{
    RegionalIndex, RegionalRevision, RegionalVoxelDirectory, TileKey,
};
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub(super) struct Payload {
    pub directory: RegionalVoxelDirectory,
    pub demand: Vec<Demand>,
    pub fragments: Vec<(String, usize)>,
    pub slices: Vec<Option<Vec<u8>>>,
}
impl Payload {
    async fn read(
        source: &RegionalSource,
        d: &RegionalVoxelDirectory,
        demand: Vec<Demand>,
        fragments: Vec<(String, usize)>,
        trim: Vec<Option<Vec<u8>>>,
        previous: Option<&Payload>,
    ) -> Result<Self, String> {
        let mut needed = vec![false; d.packs.iter().map(|p| p.ranges.len()).sum()];
        for (r, level) in d.bricks.iter().zip(&demand) {
            needed[r.palette] = true;
            if *level != Demand::Absent {
                needed[r.grid] = true;
                if *level != Demand::Sky {
                    needed[r.light] = true;
                }
            }
        }
        let mut reusable = Vec::new();
        if let Some(prior) = previous {
            for (i, required) in needed.iter_mut().enumerate() {
                if *required && let Some(bytes) = &prior.slices[i] {
                    reusable.push((i, bytes));
                    *required = false;
                }
            }
        }
        let mut slices = source.voxel_ranges(d, &needed).await?;
        for (i, bytes) in reusable {
            slices[i] = Some(bytes.clone());
        }
        for (slot, bytes) in slices.iter_mut().zip(trim) {
            if bytes.is_some() {
                *slot = bytes;
            }
        }
        Ok(Self {
            directory: d.clone(),
            fragments,
            demand,
            slices,
        })
    }
}
pub(crate) struct Input {
    blocks: ashfox_bevy_foundation::assets::game::PackBlocks,
    leaves: Vec<GroundLeaf>,
    #[cfg(feature = "render")]
    decks: Vec<[i32; 6]>,
    halo: BTreeSet<[i32; 3]>,
    ground: Vec<(TileKey, Payload)>,
    frames: Arc<Instances>,
    demands: BTreeMap<u64, Vec<Demand>>,
    structures: BTreeMap<usize, Payload>,
    layers: [usize; 2],
    revision: RegionalRevision,
}
pub(crate) struct Linked<'a> {
    #[cfg(feature = "render")]
    pub textures: BTreeSet<(usize, u32)>,
    #[cfg(feature = "render")]
    pub block_materials: usize,
    pub data: Generation<'a>,
    pub demands: &'a BTreeMap<u64, Vec<Demand>>,
    pub instances: Vec<(usize, Placement)>,
    pub owners: BTreeMap<u64, (TileKey, String, usize)>,
    pub ground: Vec<TileKey>,
}

impl Input {
    fn bytes(&self, layout: &Layout) -> usize {
        let sources = self
            .ground
            .iter()
            .map(|r| &r.1)
            .chain(self.structures.values());
        let payload = sources
            .clone()
            .flat_map(|p| p.slices.iter().flatten())
            .map(Vec::capacity)
            .sum::<usize>();
        let directory = layout.tiles.len() * (size_of::<super::core::Tile>() + size_of::<u32>());
        // Instances borrow one grid and mask per archetype source.
        let ids = sources
            .flat_map(|p| &p.demand)
            .filter(|&&level| level >= Demand::Simulation)
            .count();
        let masks = self
            .structures
            .values()
            .flat_map(|p| &p.demand)
            .filter(|&&level| level != Demand::Absent)
            .count();
        payload + directory + super::core::PinPlan::grid_bytes(ids, masks)
    }

    async fn read(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: &Cover,
        changes: &BTreeSet<(u64, [i32; 3])>,
        frames: Arc<Instances>,
        previous: Option<&Input>,
    ) -> Result<Self, String> {
        let edited: BTreeSet<_> = changes
            .iter()
            .filter_map(|&(id, at)| (id == 0).then_some(at))
            .collect();
        let mut demands = BTreeMap::new();

        let h = &index.header;
        let mut ground = Vec::new();
        let mut structures = BTreeMap::new();
        if source.generation != revision.base_digest {
            return Err("stale voxel generation".into());
        }
        let mut leaves: Vec<_> = index
            .tiles
            .iter()
            .filter_map(|(&key, t)| t.voxels.as_ref().map(|d| (key, t, d)))
            .collect();
        leaves.sort_by_key(|r| r.0);
        let owners = leaves
            .iter()
            .map(|(key, _, _)| GroundLeaf {
                at: [key.x, key.z],
                side: h.tile_blocks as i32,
                demand: if cover.keys.contains(key) {
                    Demand::Draw
                } else if cover.pins.contains(key) {
                    Demand::Simulation
                } else {
                    Demand::Absent
                },
            })
            .collect();
        let edited = &edited;
        let mut rows: Vec<_> = leaves
            .iter()
            .flat_map(|(key, _, d)| {
                d.bricks.iter().map(move |b| Coverage {
                    key: b.at,
                    pinned: cover.pins.contains(key),
                    solid: b.solid,
                    edited: edited.contains(&b.at),
                    visible: cover.visible.contains(&b.at) || cover.shadow_only.contains(&b.at),
                    reachable: cover.near(b.at)
                        || (cover.keys.contains(key) && edited.contains(&b.at)),
                })
            })
            .collect();
        let real = rows.len();
        let mut inserted = edited.clone();
        for r in &rows {
            inserted.remove(&r.key);
        }
        let side = h.tile_blocks as i32 / 16;
        rows.extend(inserted.into_iter().map(|key| Coverage {
            key,
            pinned: cover.pins.contains(&TileKey::new(
                0,
                key[0].div_euclid(side),
                key[2].div_euclid(side),
            )),
            edited: true,
            solid: false,
            visible: false,
            reachable: cover.keys.contains(&TileKey::new(
                0,
                key[0].div_euclid(side),
                key[2].div_euclid(side),
            )),
        }));
        let plan = terrain_demand(&rows, real, &cover.eyes)
            .map_err(|e| format!("invalid voxel cover: {e:?}"))?;
        let mut start = 0;
        #[cfg(feature = "render")]
        let mut decks = Vec::new();
        for (key, _tile, d) in leaves {
            #[cfg(feature = "render")]
            if cover.draw && _tile.deck_indices != 0 {
                use ashfox_bevy_foundation::regional::spatial::{Layer, read_spatial};
                let data = source.sections(_tile, &["spatial"]).await?;
                let spatial = read_spatial(data.get("spatial").ok_or("missing spatial terrain")?)
                    .map_err(|e| e.to_string())?;
                spatial.media.as_ref().ok_or("missing terrain media")?;
                let x = key.x * h.tile_blocks as i32;
                let z = key.z * h.tile_blocks as i32;
                for b in spatial.boxes {
                    if b.0 == Layer::Bridge {
                        decks.push([
                            x + (b.2 / 16.) as i32,
                            (b.3 / 8.) as i32,
                            z + (b.4 / 16.) as i32,
                            x + (b.5 / 16.) as i32,
                            (b.6 / 8.) as i32,
                            z + (b.7 / 16.) as i32,
                        ]);
                    }
                }
            }
            let end = start + d.bricks.len();
            let payload = Payload::read(
                &source,
                d,
                plan.baked[start..end].to_vec(),
                Vec::new(),
                Vec::new(),
                previous.map(|p| &p.ground[ground.len()].1),
            )
            .await?;
            start = end;
            ground.push((key, payload));
        }
        for (at, a) in h.archetypes.iter().enumerate() {
            let Some(d) = &a.voxels else { continue };
            let mut joined = vec![Demand::Absent; d.bricks.len()];
            let list = a.fragments.as_ref().ok_or("missing structure fragments")?;
            let selected: BTreeSet<_> = frames
                .0
                .iter()
                .filter(|(_, (_, p, _))| p.archetype == at)
                .flat_map(|(id, _)| &cover.structures[id].fragments)
                .collect();
            let mut fragments = Vec::new();
            let mut needed = vec![false; d.packs.iter().map(|p| p.ranges.len()).sum()];
            for f in list
                .exterior
                .iter()
                .chain(&list.interior)
                .filter(|f| selected.contains(&f.id))
            {
                let i = f.trim.ok_or("missing trim")?;
                *needed.get_mut(i).ok_or("invalid trim range")? = true;
                fragments.push((f.id.clone(), i));
            }
            let trim = source.voxel_ranges(d, &needed).await?;
            let size = serde_json::from_value(d.tables["size"].clone())
                .map_err(|e| format!("invalid structure size: {e}"))?;
            let mut carriers = BTreeMap::new();
            for f in &fragments {
                let table = super::trim::Trim::read(std::slice::from_ref(f), Some(size), |i| {
                    trim[i].as_deref().ok_or(Error::Length)
                })
                .map_err(|e| format!("invalid carriers: {e:?}"))?;
                carriers.insert(
                    &f.0,
                    table
                        .cells
                        .iter()
                        .map(|(cell, _)| cell.map(|c| c.div_euclid(16)))
                        .collect::<BTreeSet<_>>(),
                );
            }
            for (&id, _) in frames.0.iter().filter(|(_, (_, p, _))| p.archetype == at) {
                let view = &cover.structures[&id];
                let supports: BTreeSet<_> = view
                    .fragments
                    .iter()
                    .flat_map(|f| &carriers[f])
                    .copied()
                    .collect();
                let rows: Vec<_> = d
                    .bricks
                    .iter()
                    .map(|b| Coverage {
                        key: b.at,
                        pinned: cover.pins.contains(&frames.0[&id].0),
                        solid: b.solid,
                        edited: changes.contains(&(id, b.at)),
                        visible: view.visible.contains(&b.at),
                        reachable: supports.contains(&b.at)
                            || view
                                .eyes
                                .iter()
                                .chain(&view.ahead)
                                .any(|eye| (0..3).all(|i| b.at[i].abs_diff(eye[i]) <= 1)),
                    })
                    .collect();
                let mut plan =
                    structure_demand(&rows, &view.eyes, &plan.sky, frames.0[&id].2, size)
                        .map_err(|e| format!("invalid structure cover: {e:?}"))?;
                if view.fragments.is_empty() {
                    for demand in &mut plan {
                        *demand = (*demand).min(Demand::Halo);
                    }
                }
                for (required, &level) in joined.iter_mut().zip(&plan) {
                    *required = (*required).max(level);
                }
                demands.insert(id, plan);
            }
            structures.insert(
                at,
                Payload::read(
                    &source,
                    d,
                    joined,
                    fragments,
                    trim,
                    previous.and_then(|p| p.structures.get(&at)),
                )
                .await?,
            );
        }
        Ok(Self {
            blocks: source.blocks,
            leaves: owners,
            #[cfg(feature = "render")]
            decks,
            frames,
            demands,
            halo: plan.replay,
            ground,
            structures,
            revision,
            layers: [
                h.arrays.terrain.layers.len(),
                h.arrays.archetype.as_ref().map_or(0, |a| a.layers.len()),
            ],
        })
    }
    fn link(&self) -> Result<Linked<'_>, Error> {
        let mut data = Generation {
            blocks: &self.blocks,
            ..Default::default()
        };
        let mut owners = BTreeMap::new();
        let mut instances = Vec::new();
        let mut ground = Vec::new();
        let mut sections = BTreeMap::new();
        for (&at, bytes) in &self.structures {
            let section = data.read(bytes, self.layers[1])?;
            sections.insert(at, section);
        }
        // Sections append their face materials in link order.
        #[cfg(feature = "render")]
        let block_materials = data.materials.len();
        for (key, payload) in &self.ground {
            let s = data.read(payload, self.layers[0])?;
            ground.push(*key);
            if !payload.directory.bricks.is_empty() {
                instances.push((s, Placement::decode(&[0; 21])?));
            }
        }
        for (&id, (key, row, p)) in &self.frames.0 {
            let section = *sections.get(&row.archetype).ok_or(Error::Invalid)?;
            owners.insert(id, (*key, row.id.clone(), section));
            instances.push((section, *p));
        }
        // A synchronous edit can introduce any linked palette into a draw brick.
        #[cfg(feature = "render")]
        let mut textures = BTreeSet::new();
        #[cfg(feature = "render")]
        if data
            .sections
            .iter()
            .any(|s| s.bricks.iter().any(|b| b.demand == Demand::Draw))
        {
            for brick in data.sections.iter().flat_map(|s| &s.bricks) {
                for face in brick.palette.faces().iter().filter(|f| f.rule <= 1) {
                    let index = face.material as usize;
                    let id = data.materials[index].layer.ok_or(Error::Palette)?;
                    textures.insert((usize::from(index < block_materials), u32::from(id)));
                }
            }
        }
        Ok(Linked {
            #[cfg(feature = "render")]
            textures,
            #[cfg(feature = "render")]
            block_materials,
            data,
            demands: &self.demands,
            instances,
            owners,
            ground,
        })
    }
}

// Resident slots are bounded by cell storage. Draw pages belong to the subscriber.
pub(crate) const BUDGET: Budget = Budget {
    resident: Limits::DEFAULT.bytes / size_of::<[u16; CELLS]>(),
    pages: 32,
    records: 0,
    edits: 65536,
    steps: 1 << 20,
};

pub(crate) struct Published<'a> {
    world: Snapshot<'a>,
    pub(crate) detached: BTreeSet<u64>,
    pub(crate) lost: Arc<BTreeSet<String>>,
}
impl<'a> std::ops::Deref for Published<'a> {
    type Target = Snapshot<'a>;
    fn deref(&self) -> &Self::Target {
        &self.world
    }
}
impl<'a> Published<'a> {
    pub(super) fn new(world: Snapshot<'a>, input: &Input) -> Self {
        let absent = world
            .changes()
            .filter(|e| e.after == 0)
            .map(|e| e.cell)
            .collect::<BTreeSet<_>>();
        let mut lost = BTreeSet::new();
        if !absent.is_empty() {
            let frames = &input.frames;
            for (id, cells) in &frames.2 {
                if cells.iter().all(|cell| {
                    absent.contains(cell)
                        || frames
                            .0
                            .get(&cell.0)
                            .is_some_and(|(_, p, _)| lost.contains(&p.id))
                }) {
                    lost.insert(id.clone());
                }
            }
        }
        let detached = input
            .frames
            .0
            .iter()
            .filter_map(|(&id, (_, p, _))| lost.contains(&p.id).then_some(id))
            .collect();
        Self {
            world,
            detached,
            lost: Arc::new(lost),
        }
    }
}
pub(crate) struct State<'a> {
    pub(crate) root: arc_swap::ArcSwap<Published<'a>>,
    #[cfg(feature = "render")]
    pub(crate) projection: std::sync::Mutex<Option<Box<super::core::Projection<'a>>>>,
}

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
        #[not_covariant]
        pub(crate) state: State<'this>,
    }
}
pub(crate) use storage::Resident;
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Cover {
    pub draw: bool,
    pub eyes: Vec<[i32; 3]>,
    pub epoch: u64,
    pub pins: BTreeSet<TileKey>,
    pub structures: BTreeMap<u64, LocalView>,
    pub parts: BTreeMap<String, (usize, BTreeSet<String>)>,
    pub keys: BTreeSet<TileKey>,
    pub visible: BTreeSet<[i32; 3]>,
    pub shadow_only: Arc<BTreeSet<[i32; 3]>>,
    pub ahead: Option<[i32; 3]>,
}
impl Cover {
    fn near(&self, key: [i32; 3]) -> bool {
        self.eyes
            .iter()
            .chain(&self.ahead)
            .any(|eye| (0..3).all(|i| key[i].abs_diff(eye[i]) <= 1))
    }
}
impl Resident {
    pub(crate) fn snapshot(&self) -> Arc<Published<'_>> {
        self.with(|r| r.state.root.load_full())
    }

    #[cfg(feature = "render")]
    pub(crate) fn subscribe<T>(
        &self,
        upload: impl FnOnce(&super::core::Projection) -> Result<T, Error>,
    ) -> Result<T, Error> {
        self.with(|r| {
            let pin = r.state.root.load();
            let scratch = BUDGET.pages * (10 * CELLS + 2 * CELLS / 8)
                + super::core::PAGE_RECORDS * size_of::<super::core::Quad>();
            let available = Limits::DEFAULT.bytes.saturating_sub(scratch);
            let budget = Budget {
                records: available / size_of::<super::core::Quad>(),
                ..BUDGET
            };
            let view = super::core::Projection::subscribe(&pin, &r.input.decks, budget)?;
            if view.page_bytes() > available {
                return Err(Error::Capacity);
            }
            let mut projection = r.state.projection.lock().map_err(|_| Error::Unavailable)?;
            let out = upload(&view)?;
            *projection = Some(Box::new(view));
            Ok(out)
        })
    }

    pub(crate) fn load(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: Cover,
        frames: Arc<Instances>,
        prior: Option<Arc<Cells>>,
    ) -> Task<Result<Cells, String>> {
        IoTaskPool::get().spawn(async move {
            let edited = prior
                .as_ref()
                .map(|cells| {
                    cells
                        .live
                        .load()
                        .snapshot()
                        .changes()
                        .map(|e| (e.cell.0, super::core::address(e.cell.1).0))
                        .collect()
                })
                .unwrap_or_default();
            let previous = prior.as_ref().map(|p| p.live.load_full());
            let input = Input::read(
                source,
                index.clone(),
                revision,
                &cover,
                &edited,
                frames,
                previous.as_ref().map(|p| p.borrow_input()),
            )
            .await?;
            drop(previous);
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    Self::try_new(
                        input,
                        Input::link,
                        |l| l.data.link(),
                        |c, l| c.layout(&l.instances, l.demands),
                        |i, c, l| {
                            let r = &i.revision;
                            let revision = Revision {
                                world: &r.world,
                                digest: &r.base_digest,
                                generation: r.generation,
                                revision: r.revision,
                            };
                            let prior = prior.as_ref().map(|p| p.live.load());
                            let old = prior.as_ref().map(|p| p.snapshot());
                            let (world, cut, changes) = if let Some(w) = old {
                                (
                                    w.reopen(revision, &c.blocks, &l.tiles, BUDGET)?,
                                    w.cut(),
                                    w.changes().copied().collect::<Vec<_>>(),
                                )
                            } else {
                                (
                                    World::open(revision, &c.blocks, &l.tiles, BUDGET)?,
                                    0,
                                    Vec::new(),
                                )
                            };
                            let world = world
                                .with_input(i.bytes(l))?
                                .with_ground(i.leaves.clone())?
                                .resume(revision, cut, &changes, &i.halo, &mut || false)?;
                            Ok(State {
                                root: arc_swap::ArcSwap::from_pointee(Published::new(
                                    Arc::new(world),
                                    i,
                                )),
                                #[cfg(feature = "render")]
                                projection: std::sync::Mutex::default(),
                            })
                        },
                    )
                    .and_then(|resident| Cells::new(resident, &index.header))
                    .map_err(|e| format!("regional brick product: {e:?}"))
                })
                .await
        })
    }
}

#[cfg(feature = "render")]
impl Layout<'_> {
    /// Cold lighting reads one shared linked world, including neighbouring
    /// sections. Each task owns one pair of scratch pages and writes only its
    /// section's exposed ranges. Return after all workers finish.
    pub fn illuminate(
        &self,
        world: &super::core::Projection,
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
