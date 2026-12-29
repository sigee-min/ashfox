//! Logical streaming is driven by gameplay residency, independently of render LOD.
use super::{plugin::AshfoxRegionalState, tile::read_list};
use super::{source::RegionalSource, world::OpenWorld};
use ashfox_bevy_foundation::regional::RegionalIndex;
use ashfox_bevy_foundation::regional::{
    RegionalFileRef, RegionalHeader, RegionalPlacement, TileKey,
    spatial::{
        SpatialAllowance, SpatialBody, SpatialLeaf, SpatialTicket, SpatialWorld, read_spatial,
        spatial_leaf, spatial_neighbours, spatial_owners,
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
        if self.voxels.is_none() && self.index.tiles.values().any(|t| t.voxels.is_some()) {
            return Ok(());
        }
        let mut collision = std::mem::take(&mut self.collision);
        let result = collision.advance(self, at, current, (&self.index, &self.source));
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

        catalog: (&Arc<RegionalIndex>, &RegionalSource),
    ) -> Result<(), String> {
        let h = &open.index.header;
        let revision = &open.base;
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
        if let Some(cells) = &open.voxels {
            world.bind_voxels(cells.pin());
        }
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
                    .read_leaf(&ticket, catalog)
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
        let read = open.read_leaf(ticket, (&open.index, &open.source))?;
        Some(IoTaskPool::get().spawn(async move { read.await.map(|(leaf, _)| leaf) }))
    }
}
impl OpenWorld {
    fn read_leaf(
        &self,
        ticket: &SpatialTicket,

        (index, source): (&Arc<RegionalIndex>, &RegionalSource),
    ) -> Option<Read> {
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
        let source = source.clone();
        let index = index.clone();
        let voxels = open.voxels.is_some();
        let water_count = open.water_count(true);
        let ticket = ticket.clone();
        let mut owners = Vec::new();
        for key in spatial_owners(tile, &index.header) {
            let id = key.chunk_key(&revision.world);
            let names: &[&str] = if key == tile {
                &["placements", "spatial"]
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
            for (key, id, names, digest) in owners {
                let record = &index.tiles[&key];
                let expected = record.placements;
                let sections = source.sections(record, names).await?;
                let list = AsyncComputeTaskPool::get()
                    .spawn(async move {
                        let list = read_list::<RegionalPlacement>(sections.get("placements"))?;
                        Ok::<_, String>((list, sections))
                    })
                    .await?;
                let (list, sections) = list;
                if key == tile {
                    let (sha, size) = digest.ok_or("missing spatial range")?;
                    terrain = Some(
                        source
                            .acquire(sha, size, async move {
                                AsyncComputeTaskPool::get()
                                    .spawn(async move {
                                        let mut body = read_spatial(
                                            sections
                                                .get("spatial")
                                                .ok_or("missing spatial range")?,
                                        )
                                        .map_err(|e| e.to_string())?;
                                        if body.media.as_ref().is_none_or(|rows| {
                                            rows.iter().any(|m| {
                                                water_count.is_some_and(|n| m.body as usize >= n)
                                            })
                                        }) {
                                            return Err("invalid terrain water profile".to_owned());
                                        }
                                        if voxels {
                                            body.boxes.retain(|b| b.0 != Layer::Terrain);
                                        }
                                        Ok(body)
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
                    parts: None,
                    path: file.path.clone(),
                    bytes: file.bytes,
                    sha256: file.sha256.clone(),
                };
                let editable = voxels && header.archetypes[at].voxels.is_some();
                let data = source.file(&file).await?;
                let body = source
                    .acquire(file.sha256, file.bytes, async move {
                        AsyncComputeTaskPool::get()
                            .spawn(async move {
                                let mut body = read_spatial(&data).map_err(|e| e.to_string())?;
                                if editable {
                                    body.boxes.retain(|b| {
                                        b.0 != Layer::Structure
                                            || b.8
                                                .as_ref()
                                                .is_some_and(|key| !key.starts_with("cell/"))
                                    });
                                }
                                Ok(body)
                            })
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

use super::voxels::{
    Resident,
    core::{Bounds, Cell, Error, Lighting, Placement, Traversal},
};
use arc_swap::ArcSwap;
use ashfox_bevy_foundation::regional::{
    RegionalRevision,
    spatial::{Layer, SpatialVoxels, VoxelBox},
};

pub(crate) struct Cells {
    pub live: ArcSwap<Resident>,
    meters: f64,
    frames: Vec<(Placement, Option<[i32; 3]>)>,
    ground: BTreeMap<[i32; 2], String>,
    side: i32,
}

impl Cells {
    pub(crate) fn new(resident: Resident, h: &RegionalHeader) -> Result<Self, Error> {
        let linked = resident.borrow_linked();
        let mut frames = Vec::new();
        if !linked.ground.is_empty() {
            frames.push((Placement::decode(&[0; 21])?, None));
        }
        for tile in &resident.borrow_layout().tiles {
            let p = tile.placement;
            if frames
                .last()
                .is_some_and(|(prev, _): &(Placement, _)| prev.id == p.id)
            {
                continue;
            }
            let size = match tile.lighting {
                Lighting::Structure { size, .. } => Some(size),
                _ => None,
            };
            frames.push((p, size));
        }
        let world = resident.snapshot().revision().world;
        let ground = linked
            .ground
            .iter()
            .map(|k| ([k.x, k.z], k.chunk_key(world)))
            .collect();
        Ok(Self {
            live: ArcSwap::from_pointee(resident),
            meters: h.block_meters,
            frames,
            ground,
            side: h.tile_blocks as i32,
        })
    }
}
struct CellRead {
    source: Arc<Cells>,
    data: crate::batch::VoxelRead,
}
impl Cells {
    pub(crate) fn pin(self: &Arc<Self>) -> Arc<dyn SpatialVoxels> {
        Arc::new(CellRead {
            source: self.clone(),
            data: crate::batch::VoxelRead::capture(self.live.load_full(), self.meters),
        })
    }
}
impl SpatialVoxels for CellRead {
    fn detached(&self) -> Arc<BTreeSet<String>> {
        self.data.published().lost.clone()
    }
    fn visit(
        &self,
        [min, max]: [DVec3; 2],
        displacement: DVec3,
        movement: bool,
        limit: usize,
        stop: f64,
        visit: &mut dyn FnMut(VoxelBox) -> Option<f64>,
    ) -> Option<(usize, f64)> {
        let live = self.data.cover();
        let catalogue = live.borrow_catalogue();
        let linked = live.borrow_linked();
        let world = self.data.published();
        let mut path = Traversal::new(stop, movement, limit);
        for &(p, size) in &self.source.frames {
            if p.id != 0 && world.lost.contains(&linked.owners[&p.id].1) {
                continue;
            }
            let [tx, ty, tz] = p.translation.map(f64::from);
            let origin = DVec3::new(tx, ty * 0.5, tz);
            let local = |mut a: DVec3| {
                for _ in 0..p.yaw() {
                    a = DVec3::new(a.z, a.y, -a.x)
                }
                a
            };
            let a = local(min / self.source.meters - origin);
            let b = local(max / self.source.meters - origin);
            let delta = local(displacement / self.source.meters);
            let bounds = Bounds {
                min: a.min(b).to_array(),
                max: a.max(b).to_array(),
            }
            .initial(delta.to_array());
            path.visit(
                world,
                p.id,
                bounds,
                delta.to_array(),
                size,
                |Cell(_, cell), id| {
                    let [x, y, z] = cell;
                    let mut stop = f64::INFINITY;
                    let shape = &catalogue.collision[usize::from(id) - 1];
                    let flags = shape.flags;
                    let surface = &shape.surface;
                    if flags & 16 == 0 {
                        return Ok(stop);
                    }
                    let (owner, layer) = if p.id == 0 {
                        (
                            self.source
                                .ground
                                .get(&[
                                    x.div_euclid(self.source.side),
                                    z.div_euclid(self.source.side),
                                ])
                                .ok_or(Error::Invalid)?,
                            Layer::Terrain,
                        )
                    } else {
                        (
                            &linked.owners.get(&p.id).ok_or(Error::Invalid)?.1,
                            Layer::Structure,
                        )
                    };
                    let corner = |r: [f64; 3]| {
                        let mut a = DVec3::from_array(cell.map(f64::from)) + DVec3::from_array(r);
                        for _ in 0..p.yaw() {
                            a = DVec3::new(-a.z, a.y, a.x)
                        }
                        (a + origin) * self.source.meters
                    };
                    for part in 0.. {
                        let Some(shape) = world.cell_box(Cell(p.id, cell), part)? else {
                            break;
                        };
                        let (lo, hi) = (corner(shape.min), corner(shape.max));
                        let mut top = lo.max(hi);
                        if movement && flags & 32 != 0 {
                            top.y = (origin.y + f64::from(y) + 1.5) * self.source.meters
                        }
                        let bottom = lo.min(hi);
                        if bottom.cmple(max).all() && top.cmpge(min).all() {
                            stop = visit(VoxelBox {
                                owner,
                                cell,
                                part,
                                surface,
                                layer,
                                min: bottom,
                                max: top,
                            })
                            .ok_or(Error::Capacity)?;
                        }
                    }
                    Ok(stop)
                },
            )
            .ok()?;
        }
        Some((limit - path.remaining(), path.unknown()))
    }
}
impl Collision {
    pub(crate) fn publish(
        &mut self,
        ecs: &mut bevy::prelude::World,
        r: &RegionalRevision,
        cells: Arc<dyn SpatialVoxels>,
    ) {
        self.pending.clear();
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
