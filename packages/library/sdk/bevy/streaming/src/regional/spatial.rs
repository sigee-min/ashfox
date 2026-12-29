//! Logical streaming is driven by gameplay residency, independently of render LOD.
use super::plugin::AshfoxRegionalState;
use super::world::{CoverFailure, OpenWorld};
use ashfox_bevy_foundation::regional::RegionalIndex;
use ashfox_bevy_foundation::regional::{
    RegionalFileRef, RegionalHeader, TileKey,
    spatial::{
        SpatialAllowance, SpatialBody, SpatialLayers, SpatialLeaf, SpatialTicket, SpatialWorld,
        spatial_leaf, spatial_neighbours, spatial_owners,
    },
};
use ashfox_spatial::Delivery;
use bevy::math::DVec3;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

use ashfox_voxel_core::{PinPlan, RegionId};
use std::sync::{Mutex, Weak};

/// Result of replacing a host's regional interest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PinStatus {
    /// Accepted and awaiting publication.
    Requested,
    /// Collision, navigation and cells are available.
    Ready,
    /// Outside the authenticated directory, failed or retired.
    Unavailable,
    /// The old and candidate covers cannot coexist within the configured limits.
    OverBudget,
}

/// A handle belongs to one open generation. Release it explicitly or drop it.
pub struct PinSet {
    book: Weak<Mutex<Interests>>,
    id: u64,
}

impl PinSet {
    /// Replace this interest in absolute level-zero tile coordinates.
    pub fn keep_loaded(&self, ids: &[RegionId]) -> PinStatus {
        let Some(book) = self.book.upgrade() else {
            return PinStatus::Unavailable;
        };
        let mut book = book.lock().unwrap();
        book.refused.remove(&self.id);
        let ids: BTreeSet<_> = ids.iter().copied().collect();
        if book.sets.get(&self.id) == Some(&ids) {
            return book.status(self.id);
        }
        let old = book.sets.insert(self.id, ids);
        if let Err(status) = book.plan() {
            if let Some(old) = old {
                book.sets.insert(self.id, old);
            } else {
                book.sets.remove(&self.id);
            }
            book.refused.insert(self.id, status);
            return status;
        }
        book.status(self.id)
    }
    /// Poll the current generation without extending its lifetime.
    pub fn status(&self) -> PinStatus {
        self.book.upgrade().map_or(PinStatus::Unavailable, |book| {
            book.lock().unwrap().status(self.id)
        })
    }
    /// Withdraw this interest. Shared leaves remain resident.
    pub fn release(self) {}
}
impl Drop for PinSet {
    fn drop(&mut self) {
        if let Some(book) = self.book.upgrade() {
            let mut book = book.lock().unwrap();
            book.refused.remove(&self.id);
            book.accepted.remove(&self.id);
            if book.sets.remove(&self.id).is_some() {
                let _ = book.plan();
            }
        }
    }
}

pub(super) struct Interests {
    catalog: BTreeMap<RegionId, u64>,
    budget: super::RegionalBudget,
    sets: BTreeMap<u64, BTreeSet<RegionId>>,
    accepted: BTreeMap<u64, BTreeSet<RegionId>>,
    refused: BTreeMap<u64, PinStatus>,
    views: BTreeSet<RegionId>,
    serial: u64,
    pub epoch: u64,
    pub plan: PinPlan,
    committed: BTreeSet<RegionId>,
    status: PinStatus,
}

impl Interests {
    pub fn new(index: &RegionalIndex, budget: super::RegionalBudget) -> Self {
        let catalog = index
            .tiles
            .values()
            .filter(|t| t.level == 0 && t.sections.contains_key("spatial"))
            .map(|t| {
                let sections = ["spatial", "placements", "height", "nav", "sub"]
                    .iter()
                    .filter_map(|k| t.sections.get(*k))
                    .map(|s| s.length)
                    .sum::<u64>();
                let (bricks, packs) = t.voxels.as_ref().map_or((0, 0), |d| {
                    (d.bricks.len(), d.packs.iter().map(|p| p.file.bytes).sum())
                });
                ([t.x, t.z], PinPlan::charge(sections, bricks, packs))
            })
            .collect();
        Self {
            catalog,
            budget,
            sets: BTreeMap::new(),
            accepted: BTreeMap::new(),
            refused: BTreeMap::new(),
            views: BTreeSet::new(),
            serial: 0,
            epoch: 0,
            plan: PinPlan::default(),
            committed: BTreeSet::new(),
            status: PinStatus::Ready,
        }
    }
    fn status(&self, id: u64) -> PinStatus {
        self.refused.get(&id).copied().unwrap_or_else(|| {
            if self.accepted.get(&id) == self.sets.get(&id) {
                PinStatus::Ready
            } else {
                self.status
            }
        })
    }
    pub fn reject(&mut self, epoch: u64, status: PinStatus) -> bool {
        if self.epoch != epoch || self.sets == self.accepted {
            return false;
        }
        for (&id, set) in &self.sets {
            if self.accepted.get(&id) != Some(set) {
                self.refused.insert(id, status);
            }
        }
        self.sets.clone_from(&self.accepted);
        self.plan().is_ok()
    }
    fn plan(&mut self) -> Result<(), PinStatus> {
        let ids = self.sets.values().flatten().chain(&self.views).copied();
        let next = PinPlan::union(
            &self.catalog,
            ids,
            &self.committed,
            self.budget.resident_bytes,
            self.budget.requests,
        )
        .map_err(|e| {
            if e == ashfox_voxel_core::Error::Capacity {
                PinStatus::OverBudget
            } else {
                PinStatus::Unavailable
            }
        })?;
        if self.plan.retained != next.retained {
            self.epoch += 1;
            self.status = PinStatus::Requested;
        }
        if self.status == PinStatus::Ready {
            self.accepted.clone_from(&self.sets);
        }
        self.plan = next;
        Ok(())
    }
    pub fn observe(&mut self, views: BTreeSet<RegionId>) -> Result<(), PinStatus> {
        if self.views == views {
            return Ok(());
        }
        let old = std::mem::replace(&mut self.views, views);
        self.plan().inspect_err(|_| self.views = old)
    }
    pub fn publish(&mut self, epoch: u64) {
        if self.epoch == epoch && self.status != PinStatus::Ready {
            self.accepted.clone_from(&self.sets);
            self.committed.clone_from(&self.plan.retained);
            self.status = PinStatus::Ready;
        }
    }
}

impl AshfoxRegionalState {
    /// Create an independent interest after the directory opens, even without a camera.
    pub fn pin_set(&self) -> Option<PinSet> {
        let book = &self.open.as_ref()?.interests;
        let mut state = book.lock().unwrap();
        state.serial = state.serial.checked_add(1)?;
        Some(PinSet {
            book: Arc::downgrade(book),
            id: state.serial,
        })
    }
}

struct Pins {
    _bodies: Vec<Arc<SpatialBody>>,
    ground: Option<Arc<super::RegionalGroundData>>,
}
type Read = Task<Result<(SpatialLeaf, Pins), CoverFailure>>;

pub(super) fn ring(h: &RegionalHeader, at: DVec3) -> impl Iterator<Item = TileKey> {
    let cell = (at / f64::from(h.tile_blocks)).floor().as_ivec3();
    let tile = TileKey::new(0, cell.x, cell.z);
    let inside = h.bounds.contains(tile);
    spatial_neighbours(tile, h).filter(move |_| inside)
}

#[derive(Default)]
pub(super) struct Collision {
    admission: Option<Task<Result<SpatialLayers, String>>>,
    pub(super) staged: Option<(SpatialWorld, SpatialAllowance)>,
    resident: BTreeMap<TileKey, Pins>,
    epoch: u64,
    prepared: BTreeMap<TileKey, (SpatialTicket, SpatialLeaf, Pins)>,
    pub(super) removed: Vec<TileKey>,
    pending: BTreeMap<TileKey, (SpatialTicket, Read)>,
    pub(super) ready: bool,
}

impl OpenWorld {
    pub(super) fn update_collision(
        &mut self,
        current: Option<&mut SpatialWorld>,
    ) -> Result<(), CoverFailure> {
        if self.voxels.is_none() && self.index.tiles.values().any(|t| t.voxels.is_some()) {
            return Ok(());
        }
        let mut collision = std::mem::take(&mut self.collision);
        let result = collision.advance(self, current);
        self.collision = collision;
        result
    }
}

impl Collision {
    pub(super) fn prepared(&self, wanted: &BTreeSet<TileKey>) -> bool {
        wanted
            .iter()
            .all(|key| self.resident.contains_key(key) || self.prepared.contains_key(key))
    }
    pub(super) fn ground(
        &mut self,
        ground: &mut super::AshfoxRegionalGround,
        stream: &super::RegionalStream,
    ) {
        for key in self.removed.drain(..) {
            if !stream.is_shown(key) {
                ground.hide(key);
            }
        }
        for (&key, pins) in &self.resident {
            if let Some(data) = &pins.ground {
                ground.show(key, data.clone());
            }
        }
    }
    pub(super) fn advance(
        &mut self,
        open: &OpenWorld,
        current: Option<&mut SpatialWorld>,
    ) -> Result<(), CoverFailure> {
        let h = &open.index.header;
        let revision = &open.base;
        let wanted = &open.retained;
        let current = current.filter(|w| w.revision() == revision);
        if self.ready && self.epoch == open.epoch && current.is_some() {
            return Ok(());
        }
        self.ready = false;
        if current.is_none()
            && self
                .staged
                .as_ref()
                .is_none_or(|(w, _)| w.revision() != revision)
        {
            let task = self.admission.get_or_insert_with(|| {
                let source = open.source.clone();
                let index = open.index.clone();
                IoTaskPool::get().spawn(async move {
                    let mut layers = SpatialLayers::default();
                    for kind in &index.header.archetypes {
                        let body = source.spatial_body(kind, kind.voxels.is_some()).await?;
                        layers.include(&body);
                    }
                    Ok(layers)
                })
            });
            let Some(layers) = block_on(poll_once(task)) else {
                return Ok(());
            };
            self.admission = None;
            self.pending.clear();
            self.resident.clear();
            self.prepared.clear();
            self.staged = Some(
                SpatialWorld::new(
                    revision.clone(),
                    h.block_meters,
                    h.tile_blocks,
                    Default::default(),
                    layers?,
                )
                .map_err(|e| e.to_string())?,
            );
        }
        let world = current
            .or_else(|| self.staged.as_mut().map(|(w, _)| w))
            .unwrap();
        if let Some(cells) = &open.voxels {
            world.bind_voxels(cells.pin());
        }
        if self.epoch != open.epoch {
            for (_, (ticket, _)) in std::mem::take(&mut self.pending) {
                world.cancel(&ticket);
            }
            for (_, (ticket, _, _)) in std::mem::take(&mut self.prepared) {
                world.cancel(&ticket);
            }
            self.epoch = open.epoch;
        }
        for &key in wanted {
            if self.pending.len() >= open.concurrency {
                break;
            }
            if self.resident.contains_key(&key) || self.prepared.contains_key(&key) {
                continue;
            }
            if let std::collections::btree_map::Entry::Vacant(entry) = self.pending.entry(key) {
                let ticket = world.request(key);
                let task = open.read_leaf(&ticket).ok_or("invalid collision ticket")?;
                entry.insert((ticket, task));
            }
        }
        let done: Vec<_> = self
            .pending
            .iter_mut()
            .filter_map(|(&k, (_, task))| block_on(poll_once(task)).map(|result| (k, result)))
            .collect();
        for (key, result) in done {
            let (ticket, _) = self.pending.remove(&key).unwrap();
            let (leaf, pins) = result.map_err(|why| {
                world.cancel(&ticket);
                why.context(format_args!("collision {key:?}"))
            })?;
            self.prepared.insert(key, (ticket, leaf, pins));
        }
        if self.resident.keys().filter(|k| wanted.contains(k)).count() + self.prepared.len()
            != wanted.len()
            || open.cover.as_ref().is_some_and(|c| c.epoch != open.epoch)
        {
            return Ok(());
        }
        let mut book = open.interests.lock().unwrap();
        if book.epoch != open.epoch {
            return Ok(());
        }
        for (key, (_, leaf, pins)) in std::mem::take(&mut self.prepared) {
            if !world.publish(leaf) {
                return Ok(());
            }
            self.resident.insert(key, pins);
        }
        self.resident.retain(|key, _| {
            if wanted.contains(key) {
                return true;
            }
            self.removed.push(*key);
            world.evict(*key);
            false
        });
        book.publish(open.epoch);
        self.ready = !wanted.is_empty() || open.stream.no_views();
        Ok(())
    }
}

impl AshfoxRegionalState {
    /// Read one collision leaf using the open world's verified source.
    /// Start with `SpatialWorld::request`, retain the ticket for cancellation, and queue
    /// `SpatialWorld::publish` on success. Drop the task and cancel the ticket on unload.
    /// Only tickets for the currently published revision can load.
    pub fn read_spatial_leaf(
        &self,
        ticket: &SpatialTicket,
    ) -> Option<Task<Result<SpatialLeaf, String>>> {
        let open = self.open.as_ref()?;
        let read = open.read_leaf(ticket)?;
        Some(
            IoTaskPool::get()
                .spawn(async move { read.await.map(|(leaf, _)| leaf).map_err(Into::into) }),
        )
    }
}
impl super::source::RegionalSource {
    async fn spatial_body(
        &self,
        kind: &ashfox_spatial::RegionalArchetype,
        editable: bool,
    ) -> Result<Arc<SpatialBody>, String> {
        let file = kind.spatial_file()?;
        let file = RegionalFileRef {
            parts: None,
            path: file.path.clone(),
            bytes: file.bytes,
            sha256: file.sha256.clone(),
        };
        let data = self.file(&file).await?;
        self.acquire(file.sha256, file.bytes, async move {
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    ashfox_spatial::read_structure(&data, editable).map_err(|e| e.to_string())
                })
                .await
        })
        .await
    }
}

impl OpenWorld {
    fn read_leaf(&self, ticket: &SpatialTicket) -> Option<Read> {
        let open = self;

        let revision = ticket.revision();
        let h = &open.index.header;
        let tile = ticket.tile();
        if revision != &open.base
            || ticket.side() != h.block_meters * f64::from(h.tile_blocks)
            || tile.level != 0
        {
            return None;
        }
        let source = self.source.clone();
        let index = self.index.clone();
        let voxels = open.voxels.is_some();
        let water_count = open.water_count(true);
        let ticket = ticket.clone();
        let mut owners = Vec::new();
        for key in spatial_owners(tile, &index.header) {
            let id = key.chunk_key(&revision.world);
            let names: &[&str] = if key == tile {
                &["placements", "spatial", "height", "nav", "sub"]
            } else {
                &["placements"]
            };
            let record = index.tiles.get(&key)?;
            let digest = record
                .sections
                .get("spatial")
                .map(|r| (r.sha256.clone(), r.length));
            owners.push((key, id, names, digest));
        }
        Some(IoTaskPool::get().spawn(async move {
            let header = &index.header;
            let mut placements = BTreeMap::new();
            let mut needed = BTreeSet::new();
            let mut terrain = None;
            let mut ground = None;
            for (key, id, names, digest) in owners {
                let record = &index.tiles[&key];
                let catalogue = index.clone();
                let sections = source.sections(record, names).await?;
                let list = AsyncComputeTaskPool::get()
                    .spawn(async move {
                        let list =
                            catalogue.tiles[&key].read_placements(&sections, &catalogue.header)?;
                        Ok::<_, String>((list, sections))
                    })
                    .await?;
                let (list, sections) = list;
                if key == tile {
                    if record.sections.contains_key("height") || record.sections.contains_key("nav")
                    {
                        ground = Some(super::tile::read_tile(header, record, &sections)?.ground);
                    }
                    let (sha, size) = digest.ok_or("missing spatial range")?;
                    terrain = Some(
                        source
                            .acquire(sha, size, async move {
                                AsyncComputeTaskPool::get()
                                    .spawn(async move {
                                        ashfox_spatial::read_terrain(&sections, voxels, water_count)
                                            .map_err(|e| e.to_string())
                                    })
                                    .await
                            })
                            .await?,
                    );
                }
                for p in &list {
                    needed.insert(p.archetype);
                }
                placements.insert(id, list);
            }
            let mut bodies = BTreeMap::new();
            for at in needed {
                let kind = &header.archetypes[at];
                let body = source
                    .spatial_body(kind, voxels && kind.voxels.is_some())
                    .await?;
                bodies.insert(at, body);
            }
            let terrain = terrain.ok_or("missing terrain")?;
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    let header = &index.header;
                    let items = spatial_leaf(
                        ticket.revision(),
                        tile,
                        header,
                        &terrain,
                        |k| placements.get(k).map(Vec::as_slice),
                        |i| bodies.get(&i).map(AsRef::as_ref),
                    )
                    .ok_or("incomplete spatial leaf")?;
                    let leaf = ticket.prepare(&items);
                    let pins = Pins {
                        _bodies: bodies.into_values().chain([terrain]).collect(),
                        ground,
                    };
                    Ok((leaf, pins))
                })
                .await
        }))
    }
}

pub(crate) use super::voxels::Cells;
use ashfox_bevy_foundation::regional::{RegionalRevision, spatial::SpatialVoxels};
impl Collision {
    pub(crate) fn publish(
        &mut self,
        ecs: &mut bevy::prelude::World,
        r: &RegionalRevision,
        cells: Arc<dyn SpatialVoxels>,
    ) {
        self.pending.clear();
        self.prepared.clear();
        if let Some((s, _)) = &mut self.staged {
            s.bind_voxels(cells.clone());
            s.publish_voxels(r);
        }
        if let Some(mut s) = ecs.get_resource_mut::<SpatialWorld>()
            && s.revision().generation == r.generation
        {
            s.bind_voxels(cells.clone());
            s.publish_voxels(r);
        }
    }
}
