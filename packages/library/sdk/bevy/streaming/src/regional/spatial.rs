//! Logical streaming is driven by gameplay residency, independently of render LOD.
use super::{plugin::AshfoxRegionalState, source::RegionalSections, tile::read_list};
use super::{source::RegionalSource, world::OpenWorld};
use ashfox_bevy_foundation::regional::RegionalIndex;
use ashfox_bevy_foundation::regional::{
    RegionalEdits, RegionalFileRef, RegionalHeader, RegionalPlacement, TileKey,
    spatial::{
        SpatialAllowance, SpatialBody, SpatialLeaf, SpatialTicket, SpatialWorld, read_spatial,
        spatial_leaf, spatial_neighbours,
    },
};
use bevy::math::DVec3;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};

type Pins = Vec<Arc<SpatialBody>>;
type Read = Task<Result<(SpatialLeaf, Pins), String>>;

pub(super) fn ring(h: &RegionalHeader, at: DVec3) -> impl Iterator<Item = TileKey> {
    let cell = (at / f64::from(h.tile_blocks)).floor().as_ivec3();
    let b = h.bounds;
    let inside = (b.min_tx..b.max_tx).contains(&cell.x) && (b.min_tz..b.max_tz).contains(&cell.z);
    spatial_neighbours(TileKey::new(0, cell.x, cell.z), h).filter(move |_| inside)
}

#[derive(Default)]
pub(super) struct Collision {
    pub(super) staged: Option<(SpatialWorld, SpatialAllowance)>,
    resident: BTreeMap<TileKey, Pins>,
    committed: BTreeSet<TileKey>,
    pending: BTreeMap<TileKey, (SpatialTicket, Read)>,
    pub(super) ready: bool,
}

impl OpenWorld {
    pub(super) fn update_collision(
        &mut self,
        at: DVec3,
        current: Option<&mut SpatialWorld>,
    ) -> Result<(), String> {
        let mut collision = std::mem::take(&mut self.collision);
        let result = collision.advance(
            self,
            at,
            current,
            self.stream.edits.as_ref(),
            (&self.index, &self.source),
        );
        self.collision = collision;
        result
    }
}

impl Collision {
    pub(super) fn advance(
        &mut self,
        open: &OpenWorld,
        at: DVec3,
        current: Option<&mut SpatialWorld>,
        edits: Option<&RegionalEdits>,
        catalog: (&Arc<RegionalIndex>, &RegionalSource),
    ) -> Result<(), String> {
        let h = &open.index.header;
        let revision = edits.map_or(&open.base, RegionalEdits::revision);
        let wanted: BTreeSet<_> = ring(h, at).collect();
        self.ready = false;
        let current = current.filter(|w| w.revision() == revision);
        if current.is_none()
            && self
                .staged
                .as_ref()
                .is_none_or(|(w, _)| w.revision() != revision)
        {
            self.pending.clear();
            self.resident.clear();
            self.committed.clear();
            self.staged = Some(
                SpatialWorld::new(
                    revision.clone(),
                    h.block_meters,
                    h.tile_blocks,
                    Default::default(),
                )
                .map_err(|e| e.to_string())?,
            );
        }
        let world = current
            .or_else(|| self.staged.as_mut().map(|(w, _)| w))
            .unwrap();
        self.pending.retain(|k, (ticket, _)| {
            if wanted.contains(k) {
                return true;
            }
            world.cancel(ticket);
            false
        });
        // Keep the last safe ring through a teleport, but release incomplete
        // intermediate destinations as soon as their demand disappears.
        self.resident.retain(|key, _| {
            let keep = wanted.contains(key) || self.committed.contains(key);
            if !keep {
                world.evict(*key);
            }
            keep
        });
        if wanted.is_empty() {
            return Ok(());
        }
        for &key in &wanted {
            if self.resident.contains_key(&key) {
                continue;
            }
            if let std::collections::btree_map::Entry::Vacant(entry) = self.pending.entry(key) {
                let ticket = world.request(key);
                let task = open
                    .read_leaf(&ticket, edits, catalog)
                    .ok_or("invalid collision ticket")?;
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
                format!("collision {key:?}: {why}")
            })?;
            if world.publish(leaf) {
                self.resident.insert(key, pins);
            }
        }
        self.ready = wanted.iter().all(|k| self.resident.contains_key(k));
        if self.ready {
            self.committed = wanted;
        }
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
        let read = open.read_leaf(ticket, self.edits(), (&open.index, &open.source))?;
        Some(IoTaskPool::get().spawn(async move { read.await.map(|(leaf, _)| leaf) }))
    }
}
impl OpenWorld {
    fn read_leaf(
        &self,
        ticket: &SpatialTicket,
        edits: Option<&RegionalEdits>,
        (index, source): (&Arc<RegionalIndex>, &RegionalSource),
    ) -> Option<Read> {
        let open = self;

        let revision = ticket.revision();
        let h = &open.index.header;
        let tile = ticket.tile();
        if revision != edits.map_or(&open.base, RegionalEdits::revision)
            || ticket.side() != h.block_meters * f64::from(h.tile_blocks)
            || tile.level != 0
        {
            return None;
        }
        let source = source.clone();
        let index = index.clone();
        let ticket = ticket.clone();
        let mut owners = Vec::new();
        for key in spatial_neighbours(tile, &index.header) {
            let id = key.chunk_key(&revision.world);
            let names: &[&str] = if key == tile {
                &["placements", "spatial"]
            } else {
                &["placements"]
            };
            let changed = if let Some(pack) = edits.and_then(|e| e.payload(&id)) {
                let record = edits?.tile(&id)?;
                Some((
                    record.placements,
                    RegionalSections::committed(record, pack, names),
                ))
            } else {
                None
            };
            let record = edits
                .and_then(|e| e.tile(&id))
                .or_else(|| index.tiles.get(&key))?;
            let digest = record
                .sections
                .get("spatial")
                .map(|r| (r.sha256.clone(), r.length));
            owners.push((key, id, names, changed, digest));
        }
        Some(IoTaskPool::get().spawn(async move {
            let header = &index.header;
            let mut placements = BTreeMap::new();
            let mut needed = BTreeSet::new();
            let mut terrain = None;
            for (key, id, names, changed, digest) in owners {
                let (expected, sections) = if let Some(pair) = changed {
                    pair
                } else {
                    let record = index.tiles.get(&key).ok_or("missing placement owner")?;
                    (record.placements, source.sections(record, names).await?)
                };
                let list = AsyncComputeTaskPool::get()
                    .spawn(async move {
                        let list = read_list::<RegionalPlacement>(sections.get("placements"))?;
                        Ok::<_, String>((list, sections))
                    })
                    .await?;
                let (mut list, sections) = list;
                for placement in &mut list {
                    if let Some(&slot) = source.active.get(&placement.id) {
                        placement.archetype = slot;
                    }
                }
                if key == tile {
                    let (sha, size) = digest.ok_or("missing spatial range")?;
                    terrain = Some(
                        source
                            .acquire(sha, size, async move {
                                AsyncComputeTaskPool::get()
                                    .spawn(async move {
                                        read_spatial(
                                            sections
                                                .get("spatial")
                                                .ok_or("missing spatial range")?,
                                        )
                                        .map_err(|e| e.to_string())
                                    })
                                    .await
                            })
                            .await?,
                    );
                }
                if list.len() != expected as usize || list.iter().any(|p| p.turn >= 4) {
                    return Err("invalid spatial placements".into());
                }
                for p in &list {
                    needed.insert(p.archetype);
                    let a = header
                        .archetypes
                        .get(p.archetype)
                        .ok_or("unknown placement")?;
                    if let Some(inside) = &a.interior {
                        needed.extend(inside.props.iter().map(|p| p.archetype));
                    }
                }
                placements.insert(id, list);
            }
            let mut bodies = BTreeMap::new();
            for at in needed {
                let file = header
                    .archetypes
                    .get(at)
                    .and_then(|a| a.files.iter().find(|f| f.role == "spatial.json"))
                    .ok_or("missing spatial archetype")?;
                let file = RegionalFileRef {
                    path: file.path.clone(),
                    bytes: file.bytes,
                    sha256: file.sha256.clone(),
                };
                let data = source.file(&file).await?;
                let body = source
                    .acquire(file.sha256, file.bytes, async move {
                        AsyncComputeTaskPool::get()
                            .spawn(async move { read_spatial(&data).map_err(|e| e.to_string()) })
                            .await
                    })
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
                    let pins = bodies.into_values().chain([terrain]).collect();
                    Ok((leaf, pins))
                })
                .await
        }))
    }
}
