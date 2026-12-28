//! One verified product owns all borrows, including the mutable core transaction.
//! Retiring the product releases the world before its grids and backing bytes.
use super::{
    Catalogue, Generation, Layout,
    core::{
        Budget, CELLS, Coverage, Demand, Error, GroundLeaf, Placement, Revision, World,
        terrain_demand,
    },
};
use crate::regional::{
    source::{RegionalSections, RegionalSource},
    spatial::Cells,
    tile::read_list,
};
use ashfox_bevy_foundation::regional::{
    RegionalIndex, RegionalPlacement, RegionalRevision, RegionalVoxelDirectory, TileKey,
};
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

pub(super) struct Payload {
    pub directory: RegionalVoxelDirectory,
    pub demand: Vec<Demand>,
    pub slices: Vec<Option<Vec<u8>>>,
}
impl Payload {
    async fn read(
        source: &RegionalSource,
        d: &RegionalVoxelDirectory,
        demand: Vec<Demand>,
    ) -> Result<Self, String> {
        let mut needed = vec![false; d.packs.iter().map(|p| p.ranges.len()).sum()];
        for (r, level) in d.bricks.iter().zip(&demand) {
            needed[r.palette] = true;
            if *level != Demand::Absent {
                needed[r.grid] = true;
                needed[r.light] = true;
            }
        }
        for row in d.tables["placements"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.get("transform"))
            .chain(
                ["exterior", "interior"]
                    .into_iter()
                    .filter_map(|k| d.tables["trim"].get(k)),
            )
        {
            let i = row.as_u64().ok_or("invalid voxel reference")?;
            *needed
                .get_mut(i as usize)
                .ok_or("voxel reference past end")? = true;
        }
        let slices = source.voxel_ranges(d, &needed).await?;
        Ok(Self {
            directory: d.clone(),
            demand,
            slices,
        })
    }
}
pub(crate) struct Input {
    leaves: Vec<GroundLeaf>,
    halo: BTreeSet<[i32; 3]>,
    ground: Vec<(TileKey, Option<RegionalSections>, Payload)>,
    structures: BTreeMap<usize, Payload>,
    layers: [usize; 2],
    revision: RegionalRevision,
}
pub(crate) struct Linked<'a> {
    #[cfg(feature = "render")]
    pub textures: BTreeSet<(usize, u32)>,
    pub data: Generation<'a>,
    pub instances: Vec<(usize, Placement)>,
    pub owners: BTreeMap<u64, (TileKey, String, usize)>,
    pub ground: Vec<TileKey>,
}

impl Input {
    fn bytes(&self, layout: &Layout) -> usize {
        let payload = self
            .ground
            .iter()
            .map(|r| &r.2)
            .chain(self.structures.values())
            .flat_map(|p| p.slices.iter().flatten())
            .map(Vec::capacity)
            .sum::<usize>();
        let directory = layout.tiles.len() * (size_of::<super::core::Tile>() + size_of::<u32>());
        let ids =
            layout.tiles.iter().filter(|t| t.base.is_some()).count() * size_of::<[u16; CELLS]>();
        let scratch = BUDGET.pages * (PAGE_BYTES + BUDGET.quads * size_of::<super::core::Quad>());
        payload + directory + ids + scratch
    }

    async fn read(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: &Cover,
        edited: &BTreeSet<[i32; 3]>,
    ) -> Result<Self, String> {
        let eye = cover.eye;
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
                active: cover.keys.contains(key),
            })
            .collect();
        let mut rows: Vec<_> = leaves
            .iter()
            .flat_map(|(key, _, d)| {
                d.bricks.iter().map(move |b| Coverage {
                    key: b.at,
                    solid: b.solid,
                    edited: edited.contains(&b.at),
                    visible: cover.visible.contains(&b.at),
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
            edited: true,
            solid: false,
            visible: false,
            reachable: cover.keys.contains(&TileKey::new(
                0,
                key[0].div_euclid(side),
                key[2].div_euclid(side),
            )),
        }));
        let plan =
            terrain_demand(&rows, real, eye).map_err(|e| format!("invalid voxel cover: {e:?}"))?;
        let mut start = 0;
        for (key, record, d) in leaves {
            let end = start + d.bricks.len();
            let payload = Payload::read(&source, d, plan.baked[start..end].to_vec()).await?;
            start = end;
            let sections = if record.placements == 0 {
                None
            } else {
                Some(source.sections(record, &["placements"]).await?)
            };
            ground.push((key, sections, payload));
        }
        for (at, a) in h.archetypes.iter().enumerate() {
            if let Some(d) = &a.voxels {
                structures.insert(
                    at,
                    Payload::read(&source, d, vec![Demand::Draw; d.bricks.len()]).await?,
                );
            }
        }
        Ok(Self {
            leaves: owners,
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
        for (key, pack, payload) in &self.ground {
            let s = data.read(payload, self.layers[0])?;
            ground.push(*key);
            if !payload.directory.bricks.is_empty() {
                instances.push((s, Placement::decode(&[0; 21])?));
            }
            let placements =
                read_list::<RegionalPlacement>(pack.as_ref().and_then(|p| p.get("placements")))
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
        // A draw brick can expose any palette face after an edit. Halo-only
        // bricks and unplaced structure definitions own no texture slices.
        #[cfg(feature = "render")]
        let mut textures = BTreeSet::new();
        #[cfg(feature = "render")]
        for section in instances.iter().map(|(s, _)| *s).collect::<BTreeSet<_>>() {
            for brick in data.sections[section].bricks.iter().filter(|b| b.draw) {
                let page = usize::from(matches!(
                    brick.lighting,
                    super::core::Lighting::Structure { .. }
                ));
                for face in brick.palette.faces().iter().filter(|f| f.rule <= 1) {
                    if let Some(id) = data.materials[face.material as usize].layer {
                        textures.insert((page, u32::from(id)));
                    }
                }
            }
        }
        Ok(Linked {
            #[cfg(feature = "render")]
            textures,
            data,
            instances,
            owners,
            ground,
        })
    }
}

// Use the same CPU working-set ceiling as the web linker. Reserve a fully
// writable grid, masks, ids, sky, block light and ground lattice per slot.
const PAGE_BYTES: usize = 10 * CELLS + 2 * CELLS / 8;
const WORKING_BYTES: usize = 1 << 29;
pub(crate) const BUDGET: Budget = Budget {
    resident: WORKING_BYTES / PAGE_BYTES,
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
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct Cover {
    pub eye: [i32; 3],
    pub keys: BTreeSet<TileKey>,
    pub visible: BTreeSet<[i32; 3]>,
    pub ahead: Option<[i32; 3]>,
}
impl Cover {
    fn near(&self, key: [i32; 3]) -> bool {
        std::iter::once(self.eye)
            .chain(self.ahead)
            .any(|eye| (0..3).all(|i| key[i].abs_diff(eye[i]) <= 1))
    }
}
impl Resident {
    fn bytes(&self) -> usize {
        let layout = self.borrow_layout();
        self.borrow_input().bytes(layout) + self.borrow_world().page_bytes()
    }

    pub(crate) fn load(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
        revision: RegionalRevision,
        cover: Cover,
        prior: Option<Arc<Cells>>,
    ) -> Task<Result<Cells, String>> {
        IoTaskPool::get().spawn(async move {
            let edited = prior
                .as_ref()
                .map(|cells| {
                    cells
                        .live
                        .read()
                        .unwrap()
                        .borrow_world()
                        .changes()
                        .iter()
                        .filter(|e| e.cell.0 == 0)
                        .map(|e| super::core::address(e.cell.1).0)
                        .collect()
                })
                .unwrap_or_default();
            let input = Input::read(source, index.clone(), revision, &cover, &edited).await?;
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    Self::try_new(
                        input,
                        |i| i.link(&index.header),
                        |l| l.data.link(),
                        |c, l| c.layout(&l.instances),
                        |i, c, l| {
                            let r = &i.revision;
                            let revision = Revision {
                                world: &r.world,
                                digest: &r.base_digest,
                                generation: r.generation,
                                revision: r.revision,
                            };
                            let prior = prior
                                .as_ref()
                                .map(|p| p.live.read().map_err(|_| Error::Unavailable))
                                .transpose()?;
                            let old = prior.as_ref().map(|p| p.borrow_world());
                            let held = prior.as_ref().map_or(0, |p| p.bytes());
                            // Each published cover must fit even after edits. Only charge
                            // actual backing during overlap, with scratch for both transactions.
                            let single = WORKING_BYTES
                                .checked_sub(i.bytes(l))
                                .ok_or(Error::Capacity)?;
                            let remaining = single.checked_sub(held).ok_or(Error::Capacity)?;
                            let budget = Budget {
                                resident: (single / PAGE_BYTES)
                                    .min(remaining / (2 * CELLS + 2 * CELLS / 8)),
                                ..BUDGET
                            };
                            let (cut, changes) = if let Some(w) = old {
                                if w.revision() != revision {
                                    return Err(Error::Stale);
                                }
                                (w.cut(), w.changes().to_vec())
                            } else {
                                (0, Vec::new())
                            };
                            drop(prior);
                            let world = World::open(revision, &c.blocks, &l.tiles, budget)?
                                .with_ground(i.leaves.clone())?
                                .resume(revision, cut, &changes, &i.halo, &mut || false)?;
                            if world.page_bytes() > remaining {
                                return Err(Error::Capacity);
                            }
                            Ok(world)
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
        let inserted: Vec<_> = (self.tiles.len()..world.tile_count()).collect();
        let jobs = pool.scope(|scope| {
            for _ in 0..pool
                .thread_num()
                .min(self.sections.len() + usize::from(!inserted.is_empty()))
            {
                scope.spawn(async {
                    let mut shell = vec![[0; 2]; 6 * CELLS];
                    let mut terrain = vec![[0; 4]; 4 * BUDGET.quads];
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
