//! One verified product owns all borrows, including the published simulation root.
//! Retiring the product releases the world before its grids and backing bytes.
use super::Cells;
use super::{
    Catalogue, Generation, Instances, Layout, LocalView,
    core::{
        Budget, CELLS, Coverage, Demand, Error, GroundLeaf, Limits, Placement, Revision, Snapshot,
        World, structure_demand, terrain_demand,
    },
};
use crate::Delivery;
use crate::{RegionalIndex, RegionalRevision, RegionalVoxelDirectory, TileKey};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
    task::Poll,
};

pub(super) struct Payload {
    pub directory: RegionalVoxelDirectory,
    pub demand: Vec<Demand>,
    pub fragments: Vec<(String, usize)>,
    pub slices: Vec<Option<Arc<Vec<u8>>>>,
}
impl Payload {
    async fn read<S: Delivery>(
        source: &S,
        d: &RegionalVoxelDirectory,
        demand: Vec<Demand>,
        fragments: Vec<(String, usize)>,
        trim: Vec<Option<Arc<Vec<u8>>>>,
    ) -> Result<Self, S::Failure> {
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
        let mut slices = d.read_ranges(source, &needed).await?;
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
/// Runs all reads at once and asks for the earlier ones first. The host bounds how many
/// requests are open. The first failure ends the rest.
async fn together<T, E>(
    reads: impl Iterator<Item = impl Future<Output = Result<T, E>>>,
) -> Result<Vec<T>, E> {
    let mut reads: Vec<_> = reads.map(|read| (Box::pin(read), None)).collect();
    std::future::poll_fn(move |cx| {
        let mut waiting = false;
        for (read, out) in reads.iter_mut().filter(|(_, out)| out.is_none()) {
            match read.as_mut().poll(cx) {
                Poll::Ready(Ok(value)) => *out = Some(value),
                Poll::Ready(Err(why)) => return Poll::Ready(Err(why)),
                Poll::Pending => waiting = true,
            }
        }
        if waiting {
            return Poll::Pending;
        }
        Poll::Ready(Ok(reads
            .iter_mut()
            .filter_map(|(_, out)| out.take())
            .collect()))
    })
    .await
}
pub struct Input {
    blocks: crate::PackBlocks,
    leaves: Vec<GroundLeaf>,
    #[cfg(feature = "projection")]
    decks: Vec<[i32; 6]>,
    halo: BTreeSet<[i32; 3]>,
    ground: Vec<(TileKey, Payload)>,
    frames: Arc<Instances>,
    demands: BTreeMap<u64, Vec<Demand>>,
    structures: BTreeMap<usize, Payload>,
    layers: [Vec<bool>; 2],
    revision: RegionalRevision,
}
pub struct Linked<'a> {
    #[cfg(feature = "projection")]
    pub textures: BTreeSet<(usize, u32)>,
    #[cfg(feature = "projection")]
    pub block_materials: usize,
    pub data: Generation<'a>,
    pub demands: &'a BTreeMap<u64, Vec<Demand>>,
    pub instances: Vec<(usize, Placement)>,
    pub owners: BTreeMap<u64, (TileKey, String, usize)>,
    pub ground: Vec<TileKey>,
}

/// The bridge decks of one leaf, in blocks, half blocks and blocks.
#[cfg(feature = "projection")]
async fn read_decks<S: Delivery>(
    source: &S,
    key: TileKey,
    tile: &crate::RegionalTileRecord,
    side: i32,
) -> Result<Vec<[i32; 6]>, S::Failure> {
    use crate::spatial::{Layer, read_spatial};
    let data = source.sections(tile, &["spatial"]).await?;
    let spatial = read_spatial(data.get("spatial").ok_or("missing spatial terrain")?)
        .map_err(|e| e.to_string())?;
    spatial.media.as_ref().ok_or("missing terrain media")?;
    let (x, z) = (key.x * side, key.z * side);
    let decks = spatial.boxes.into_iter().filter(|b| b.0 == Layer::Bridge);
    Ok(decks
        .map(|b| {
            [
                x + (b.2 / 16.) as i32,
                (b.3 / 8.) as i32,
                z + (b.4 / 16.) as i32,
                x + (b.5 / 16.) as i32,
                (b.6 / 8.) as i32,
                z + (b.7 / 16.) as i32,
            ]
        })
        .collect())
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
            .map(|bytes| bytes.capacity())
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

    async fn read<S: Delivery>(
        source: S,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: &Cover,
        changes: &BTreeSet<(u64, [i32; 3])>,
        frames: Arc<Instances>,
    ) -> Result<Self, S::Failure> {
        let edited: BTreeSet<_> = changes
            .iter()
            .filter_map(|&(id, at)| (id == 0).then_some(at))
            .collect();
        let mut demands = BTreeMap::new();

        let h = &index.header;
        if source.generation() != revision.base_digest {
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
        let mut reads = Vec::new();
        for (key, tile, d) in leaves {
            let end = start + d.bricks.len();
            let bricks = d.bricks.iter().map(|b| b.at);
            let wanted =
                bricks.filter(|at| cover.visible.contains(at) || cover.shadow_only.contains(at));
            let first = wanted.map(|at| cover.rank(0, at)).min();
            reads.push((first.unwrap_or((u8::MAX, 0)), key, tile, d, start..end));
            start = end;
        }
        reads.sort_by_key(|r| (r.0, r.1));
        let (source, baked) = (&source, &plan.baked);
        let ground = reads
            .into_iter()
            .map(|(_, key, _tile, d, bricks)| async move {
                #[cfg(feature = "projection")]
                let decks = if cover.draw && _tile.deck_indices != 0 {
                    read_decks(source, key, _tile, h.tile_blocks as i32).await?
                } else {
                    Vec::new()
                };
                #[cfg(not(feature = "projection"))]
                let decks: Vec<[i32; 6]> = Vec::new();
                let demand = baked[bricks].to_vec();
                let payload = Payload::read(source, d, demand, Vec::new(), Vec::new()).await?;
                Ok::<_, S::Failure>((key, payload, decks))
            });
        let mut ground = together(ground).await?;
        ground.sort_by_key(|r| r.0);
        #[cfg(feature = "projection")]
        let decks = ground
            .iter_mut()
            .flat_map(|r| std::mem::take(&mut r.2))
            .collect();
        let ground = ground
            .into_iter()
            .map(|(key, payload, _)| (key, payload))
            .collect();
        let (frames_of, plan_of) = (&frames, &plan);
        let models = h.archetypes.iter().enumerate();
        let models = models.filter_map(|(at, a)| Some((at, a, a.voxels.as_ref()?)));
        let built = models.map(|(at, a, d)| async move {
            let (frames, plan) = (frames_of, plan_of);
            let mut demands = Vec::new();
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
            let trim = d.read_ranges(source, &needed).await?;
            let size = serde_json::from_value(d.tables["size"].clone())
                .map_err(|e| format!("invalid structure size: {e}"))?;
            let mut carriers = BTreeMap::new();
            for f in &fragments {
                let table = super::trim::Trim::read(std::slice::from_ref(f), Some(size), |i| {
                    trim[i].as_deref().map(Vec::as_slice).ok_or(Error::Length)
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
                demands.push((id, plan));
            }
            let payload = Payload::read(source, d, joined, fragments, trim).await?;
            Ok::<_, S::Failure>((at, payload, demands))
        });
        let mut structures = BTreeMap::new();
        for (at, payload, plans) in together(built).await? {
            structures.insert(at, payload);
            demands.extend(plans);
        }
        Ok(Self {
            blocks: source.blocks(),
            leaves: owners,
            #[cfg(feature = "projection")]
            decks,
            frames,
            demands,
            halo: plan.replay,
            ground,
            structures,
            revision,
            layers: [
                h.arrays
                    .terrain
                    .layers
                    .iter()
                    .map(|l| l.plant_bounds.is_some())
                    .collect(),
                vec![false; h.arrays.archetype.as_ref().map_or(0, |a| a.layers.len())],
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
            let section = data.read(bytes, &self.layers[1])?;
            sections.insert(at, section);
        }
        // Sections append their face materials in link order.
        #[cfg(feature = "projection")]
        let block_materials = data.materials.len();
        for (key, payload) in &self.ground {
            let s = data.read(payload, &self.layers[0])?;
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
        #[cfg(feature = "projection")]
        let mut textures = BTreeSet::new();
        #[cfg(feature = "projection")]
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
            #[cfg(feature = "projection")]
            textures,
            #[cfg(feature = "projection")]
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
pub const BUDGET: Budget = Budget {
    resident: Limits::DEFAULT.bytes / size_of::<[u16; CELLS]>(),
    pages: 32,
    records: 0,
    edits: 65536,
    steps: 1 << 20,
};

pub struct Published<'a> {
    world: Snapshot<'a>,
    pub detached: BTreeSet<u64>,
    pub lost: Arc<BTreeSet<String>>,
}
impl<'a> std::ops::Deref for Published<'a> {
    type Target = Snapshot<'a>;
    fn deref(&self) -> &Self::Target {
        &self.world
    }
}
impl<'a> Published<'a> {
    pub fn new(world: Snapshot<'a>, input: &Input) -> Self {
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
pub struct State<'a> {
    pub root: arc_swap::ArcSwap<Published<'a>>,
    #[cfg(feature = "projection")]
    pub projection: std::sync::Mutex<Option<Box<super::core::Projection<'a>>>>,
}

mod storage {
    use super::*;
    #[ouroboros::self_referencing(pub_extras)]
    pub struct Resident {
        pub input: Input,
        #[borrows(input)]
        #[covariant]
        pub linked: Linked<'this>,
        #[borrows(linked)]
        #[covariant]
        pub catalogue: Catalogue<'this>,
        #[borrows(catalogue, linked)]
        #[covariant]
        pub layout: Layout<'this>,
        #[borrows(input, catalogue, layout)]
        #[not_covariant]
        pub state: State<'this>,
    }
}
pub use storage::Resident;
#[derive(Clone, PartialEq, Eq, Default)]
pub struct Cover {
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
    /// The order of reading and staging one brick of the ground, or of a placement: the
    /// support under an eye, the way ahead, the ring about the eye, the rest as far as it
    /// stands, and what only casts shadows.
    pub fn rank(&self, placement: u64, at: [i32; 3]) -> (u8, u32) {
        let view = self.structures.get(&placement);
        let (eyes, ahead) = view.map_or((&self.eyes, &self.ahead), |v| (&v.eyes, &v.ahead));
        let gap = |to: &[i32; 3]| (0..3).map(|i| at[i].abs_diff(to[i])).max().unwrap_or(0);
        let away = eyes.iter().map(gap).min().unwrap_or(0);
        let under = |eye: &[i32; 3]| {
            at[1] <= eye[1] && at[0].abs_diff(eye[0]) <= 1 && at[2].abs_diff(eye[2]) <= 1
        };
        let class = if placement == 0 && self.shadow_only.contains(&at) {
            4
        } else if eyes.iter().any(under) {
            0
        } else if ahead.as_ref().is_some_and(|to| gap(to) <= 1) {
            1
        } else if away <= 1 {
            2
        } else {
            3
        };
        (class, away)
    }

    fn near(&self, key: [i32; 3]) -> bool {
        self.eyes
            .iter()
            .chain(&self.ahead)
            .any(|eye| (0..3).all(|i| key[i].abs_diff(eye[i]) <= 1))
    }
}
impl Resident {
    pub fn snapshot(&self) -> Arc<Published<'_>> {
        self.with(|r| r.state.root.load_full())
    }

    /// Takes the next commit of the cover this one replaces.
    pub fn follow(&self, diff: &super::core::WorldDiff) -> Result<(), Error> {
        self.with(|r| {
            let live = r.state.root.load();
            let expected = live.revision();
            let commit = live.commit(
                super::core::Command {
                    expected,
                    sequence: diff.result,
                },
                &diff.cells,
                &[],
                &[],
                &mut || false,
            )?;
            r.state
                .root
                .store(Arc::new(Published::new(commit.snapshot, r.input)));
            Ok(())
        })
    }

    /// Draws the newest root: all of it, or what `diff` changed since the last one.
    /// Returns the revision drawn with the lit pages.
    #[cfg(feature = "projection")]
    pub fn project(
        &self,
        diff: Option<&super::core::WorldDiff>,
    ) -> Result<(u64, Vec<(usize, Vec<u8>)>), Error> {
        use super::core::{Demand, PAGE_RECORDS, Projection, Quad};
        self.with(|r| {
            let pin = r.state.root.load_full();
            let scratch = BUDGET.pages * (10 * CELLS + 2 * CELLS / 8)
                + PAGE_RECORDS * (size_of::<Quad>() + 16)
                + 12 * CELLS;
            let available = Limits::DEFAULT
                .bytes
                .checked_sub(scratch + pin.page_bytes())
                .ok_or(Error::Capacity)?;
            let mut slot = r.state.projection.lock().map_err(|_| Error::Unavailable)?;
            let mut indices = Vec::new();
            if let Some(diff) = diff {
                let view = slot.as_mut().ok_or(Error::Stale)?;
                let draw = view.consume(&pin, diff)?;
                indices.extend(
                    draw.dirty()
                        .iter()
                        .filter(|d| {
                            draw.current()
                                .tile(d.tile)
                                .is_some_and(|t| t.demand == Demand::Draw)
                        })
                        .map(|d| d.tile),
                );
                draw.publish();
            } else {
                *slot = None;
                let budget = Budget {
                    records: available / size_of::<Quad>(),
                    ..BUDGET
                };
                let view = Projection::subscribe(&pin, budget)?;
                indices.extend(
                    (0..view.tile_count())
                        .filter(|&i| view.geometry(i).is_some_and(|(_, q, _)| !q.is_empty())),
                );
                *slot = Some(Box::new(view));
            }
            let view = slot.as_ref().unwrap();
            let mut left = available
                .checked_sub(view.page_bytes() + indices.len() * size_of::<(usize, Vec<u8>)>())
                .ok_or(Error::Capacity)?;
            let mut shell = vec![[0; 2]; 6 * CELLS];
            let mut terrain = vec![[0; 4]; 4 * view.quad_capacity()];
            let mut pages = Vec::with_capacity(indices.len());
            for i in indices {
                let mut light = Vec::new();
                view.light_section(&[i], &mut shell, &mut terrain, |_, bytes| {
                    left = left.checked_sub(bytes.len()).ok_or(Error::Capacity)?;
                    light.extend_from_slice(bytes);
                    Ok(())
                })?;
                pages.push((i, light));
            }
            Ok((pin.revision().revision, pages))
        })
    }

    pub fn open(
        input: Input,
        header: &crate::RegionalHeader,
        prior: Option<&Arc<Cells>>,
    ) -> Result<Cells, Error> {
        Self::try_new(
            input,
            Input::link,
            |l| l.data.link(),
            |c, l| c.layout(&l.instances, l.demands),
            |i, c, l| {
                let r = &i.revision;
                let prior = prior.map(|p| p.live.load());
                let old = prior.as_ref().map(|p| p.snapshot());
                // The prior cover may have committed past the read. Its cut is the one taken.
                let revision = Revision {
                    world: &r.world,
                    digest: &r.base_digest,
                    generation: r.generation,
                    revision: old.as_ref().map_or(r.revision, |w| w.revision().revision),
                };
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
                    .with_ground(i.leaves.clone())?;
                #[cfg(feature = "projection")]
                let world = world.with_decks(&i.decks)?;
                let world = world.resume(revision, cut, &changes, &i.halo, &mut || false)?;
                Ok(State {
                    root: arc_swap::ArcSwap::from_pointee(Published::new(Arc::new(world), i)),
                    #[cfg(feature = "projection")]
                    projection: std::sync::Mutex::default(),
                })
            },
        )
        .map(|resident| Cells::new(resident, header))
    }
}
impl Input {
    pub async fn prepare<S: Delivery>(
        source: S,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: Cover,
        frames: Arc<Instances>,
        prior: Option<&Arc<Cells>>,
    ) -> Result<Self, S::Failure> {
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
        Input::read(source, index.clone(), revision, &cover, &edited, frames).await
    }
}
