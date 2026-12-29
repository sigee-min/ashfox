use super::{Published, Resident};
use crate::{
    RegionalHeader,
    spatial::{Layer, SpatialVoxels, VoxelBox},
};
use arc_swap::ArcSwap;
use ashfox_voxel_core::{Bounds, Cell, Error, Lighting, Placement, Traversal, World};
use glam::DVec3;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
#[ouroboros::self_referencing]
struct Pinned {
    cover: Arc<Resident>,
    #[borrows(cover)]
    #[covariant]
    root: Arc<Published<'this>>,
}

/// Owns both the borrowed input tables and the exact root sampled from their cover.
/// Dropping the last reader releases both reservations.
pub struct VoxelRead {
    pin: Pinned,
    /// Absolute metres per block in this generation.
    block_meters: f64,
}

impl VoxelRead {
    pub fn capture(cover: Arc<Resident>, block_meters: f64) -> Self {
        Self {
            pin: Pinned::new(cover, |cover| cover.snapshot()),
            block_meters,
        }
    }
    fn cover(&self) -> &Resident {
        self.pin.borrow_cover()
    }
    fn published(&self) -> &Published<'_> {
        self.pin.borrow_root()
    }
    /// Cast only against placements attached to this revision.
    pub fn cast(
        &self,
        requests: &ashfox_voxel_core::Casts<'_>,
        i: usize,
    ) -> Result<Option<ashfox_voxel_core::Hit>, Error> {
        let root = self.published();
        requests.at_attached(root, i, |id| !root.detached.contains(&id))
    }
    /// Scale at the time of publication.
    pub fn block_meters(&self) -> f64 {
        self.block_meters
    }

    /// Coordinates in block units. Placements and edit identity are frozen together.
    pub fn world(&self) -> &World<'_> {
        self.pin.borrow_root()
    }
}
pub struct Cells {
    pub live: ArcSwap<Resident>,
    meters: f64,
    frames: Vec<(Placement, Option<[i32; 3]>)>,
    ground: BTreeMap<[i32; 2], String>,
    side: i32,
}

impl Cells {
    pub fn new(resident: Resident, h: &RegionalHeader) -> Result<Self, Error> {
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
    data: VoxelRead,
}
impl Cells {
    pub fn pin(self: &Arc<Self>) -> Arc<dyn SpatialVoxels> {
        Arc::new(CellRead {
            source: self.clone(),
            data: VoxelRead::capture(self.live.load_full(), self.meters),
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
                                layer: layer.clone(),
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
