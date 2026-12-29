//! Link verified regional sections once. The core borrows the resulting catalogue and grids.
//! No renderer, asset server or compiler is needed to query a resident generation.
pub use ashfox_voxel_core as core;

use crate::regional::{source::RegionalSource, tile::read_list};
use ashfox_bevy_foundation::regional::{RegionalIndex, RegionalPlacement, TileKey};
use std::collections::BTreeMap;

use super::world::Eye;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype, RegionalHeader,
};
use bevy::math::DVec3;
use std::collections::BTreeSet;

use ashfox_bevy_foundation::regional::spatial::Surface as ContactSurface;
use ashfox_voxel_core::{
    Block, Brick, CELLS, Error, Light, Lighting, Palette, Placement, Surface, Tile,
};
use serde::Deserialize;
use std::sync::Arc;

mod operations;
pub(crate) use operations::Scratch;
pub use operations::{RegionalVoxels, VoxelError, VoxelRevision};
mod resident;
mod trim;
pub(crate) use resident::{BUDGET, Cover, Published, Resident};

#[derive(Deserialize)]
struct Directory {
    size: Option<[i32; 3]>,

    materials: Vec<Material>,
    uv: Vec<[f32; 6]>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,

    #[serde(default)]
    blocks: Vec<String>,
}
#[derive(Deserialize)]
struct Instance {
    id: String,
    transform: usize,
}
#[derive(Deserialize)]
/// One entry in the regional face material table.
pub struct Material {
    /// Logical block identifier used in saves.
    pub block: String,
    /// Ground reflectance used by the light lattice.
    pub albedo: Option<[f32; 3]>,
    /// Index in the texture array for this section.
    pub layer: Option<u8>,
    /// Solid colour when the face has no texture layer.
    pub tint: Option<String>,
    /// Optional light emitted by this face.
    pub emission: Option<Emission>,
}
#[derive(Deserialize)]
/// Light attached to a named joint.
pub struct Emission {
    /// Joint in the authored model.
    pub joint: String,
    /// Photometric data for a local light.
    pub source: Option<Source>,
}
#[derive(Deserialize)]
/// Light colour and extent in the section.
pub struct Source {
    /// RGB components.
    pub color: [f32; 3],
    /// Strength of the light.
    pub intensity: f32,
    /// Radius in blocks.
    pub radius: f32,
}
#[derive(Deserialize)]
/// Contact properties of one palette state.
pub struct Collision {
    /// Surface material identifier.
    pub material: String,
    /// Explicit local bounds in cell sixteenths.
    #[serde(default)]
    pub boxes: Vec<[f64; 6]>,
    /// Packed collision flags.
    pub flags: u8,
    #[serde(default)]
    /// Whether the surface permits climbing.
    pub climbable: bool,
    #[serde(default)]
    /// Whether the surface supports standing.
    pub standable: bool,
}
#[derive(Default)]
/// Verified brick sections of one immutable delivery.
pub struct Generation<'a> {
    /// Pack definitions are independent of the resident section selection.
    pub blocks: &'a [ashfox_bevy_foundation::assets::game::PackBlock],
    /// Sections in decode order.
    pub sections: Vec<Section<'a>>,
    /// Face materials addressed by linked palettes.
    pub materials: Vec<Material>,
}
/// Borrowed brick data for ground or a shared structure.
pub struct Section<'a> {
    pub(crate) trim: trim::Trim<'a>,

    blocks: Vec<String>,
    bricks: Vec<GridSource<'a>>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,
}

struct GridSource<'a> {
    key: [i32; 3],
    palette: Arc<Palette>,
    bytes: Option<&'a [u8]>,
    lighting: Lighting<'a>,
    demand: core::Demand,
}
impl Directory {
    fn validate(&self, layers: usize) -> Result<(), Error> {
        // The packed face uses one orientation bit. The producer always
        // emits identity followed by a quarter turn in this exact order.
        if self.uv != [[1., 0., 0., 1., 0., 0.], [0., 1., -1., 0., 0., 0.]] {
            return Err(Error::Palette);
        }
        if self.blocks.len() > u16::MAX as usize
            || (self.size.is_none() && !self.blocks.is_empty())
            || self.blocks.iter().any(String::is_empty)
            || self.blocks.iter().collect::<BTreeSet<_>>().len() != self.blocks.len()
        {
            return Err(Error::Palette);
        }
        for m in &self.materials {
            if m.block.is_empty() || (self.size.is_none() && m.albedo.is_none()) {
                return Err(Error::Palette);
            }
            match (m.layer, m.tint.as_deref()) {
                (Some(layer), None) if (layer as usize) < layers => {}
                (None, Some(tint))
                    if tint.len() == 7
                        && tint.starts_with('#')
                        && tint[1..]
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) => {}
                _ => return Err(Error::Palette),
            }
        }
        if self
            .collisions
            .iter()
            .any(|c| c.material.is_empty() || c.flags >= 128)
            || self.transmissions.iter().any(|v| !(0.0..=1.0).contains(v))
        {
            return Err(Error::Invalid);
        }
        Ok(())
    }
}

impl<'a> Generation<'a> {
    /// Decode a verified section once. A material index stays valid when a state
    /// crosses into a different brick or its generation-local palette changes.
    fn read(&mut self, input: &'a resident::Payload, layers: usize) -> Result<usize, Error> {
        let base = self
            .materials
            .len()
            .try_into()
            .map_err(|_| Error::Capacity)?;
        let d: Directory =
            serde_json::from_value(input.directory.tables.clone()).map_err(|_| Error::Invalid)?;
        d.validate(layers)?;
        let slices = &input.slices;
        let mut slice = |id: usize| -> Result<&'a [u8], Error> {
            slices
                .get(id)
                .and_then(|s| s.as_deref())
                .ok_or(Error::Length)
        };
        let trim = trim::Trim::read(&input.fragments, d.size, &mut slice)?;
        let mut bricks = Vec::with_capacity(input.directory.bricks.len());
        let mut palettes = vec![None; slices.len()];
        let mut ranks = d.size.is_none().then(|| vec![0.5]);
        for (record, &demand) in input.directory.bricks.iter().zip(&input.demand) {
            let bytes = slice(record.palette)?;
            let entry = &mut palettes[record.palette];
            if entry.is_none() {
                let mut palette = Palette::decode(bytes)?;
                if ranks.get_or_insert_with(|| palette.fractions().to_vec()) != palette.fractions()
                {
                    return Err(Error::Palette);
                }
                for face in palette.faces() {
                    let m = d
                        .materials
                        .get(face.material as usize)
                        .ok_or(Error::Palette)?;
                    let covered = d.size.is_some() && face.rule == u32::MAX;
                    if face.uv as usize >= d.uv.len()
                        || !covered
                            && match &m.tint {
                                Some(tint) => {
                                    u32::from_str_radix(&tint[1..], 16).map(|v| v + 2)
                                        != Ok(face.rule)
                                }
                                None => face.rule > 1,
                            }
                    {
                        return Err(Error::Palette);
                    }
                }
                palette.offset_materials(base)?;
                *entry = Some(Arc::new(palette));
            }
            let active = demand != core::Demand::Absent;
            let page = if demand >= core::Demand::Simulation {
                slice(record.light)?
            } else {
                &[]
            };
            let lighting = match d.size {
                Some(size) => Lighting::Structure {
                    sky: page,
                    size,
                    mask: None,
                },
                None => Lighting::Ground(page),
            };
            bricks.push(GridSource {
                key: record.at,
                palette: entry.as_ref().unwrap().clone(),
                bytes: if active {
                    Some(slice(record.grid)?)
                } else {
                    None
                },
                lighting,
                demand,
            });
        }
        let index = self.sections.len();
        self.materials.extend(d.materials);
        self.sections.push(Section {
            trim,

            blocks: d.blocks,
            bricks,
            collisions: d.collisions,
            transmissions: d.transmissions,
        });
        Ok(index)
    }
}

struct Grid<'a> {
    section: usize,
    key: [i32; 3],
    ids: Option<Box<[u16; CELLS]>>,
    #[cfg(feature = "render")]
    mask: Option<Box<core::SkyMask>>,
    demand: core::Demand,
    lighting: Lighting<'a>,
}

pub(crate) struct Collider {
    pub flags: u8,
    pub surface: Arc<ContactSurface>,
}

/// Block states shared by all instances of a generation.
pub struct Catalogue<'a> {
    pub(crate) collision: Vec<Collider>,
    /// Canonical block table passed to the transaction core.
    pub blocks: Vec<Block<'a>>,
    grids: Vec<Grid<'a>>,
}

impl Generation<'_> {
    /// Stable name order preserves the first authored variant for placement.
    /// Each occupied cell retains its physical variant for exact restoration.
    pub fn link(&self) -> Result<Catalogue<'_>, Error> {
        // Model ordinal then terrain (x,z) is the same stable order as the web linker.
        let mut rows = Vec::new();
        let mut offsets = std::collections::HashMap::new();
        let mut remap = Vec::new();
        let mut installed = Vec::new();
        let mut grids = Vec::new();
        for (index, section) in self.sections.iter().enumerate() {
            for source in &section.bricks {
                let pal = source.palette.as_ref();
                let lighting = &source.lighting;
                let offset = match offsets.entry(std::ptr::from_ref(pal)) {
                    std::collections::hash_map::Entry::Occupied(e) => *e.get(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        let offset = remap.len();
                        for id in 1..=u16::MAX {
                            let Some(state) = pal.state(id) else { break };
                            let slot = remap.len();
                            remap.push(0);
                            if state.boxes().is_empty() {
                                if !matches!(lighting, Lighting::Structure { .. }) {
                                    return Err(Error::Palette);
                                }
                                let name = section
                                    .blocks
                                    .get(state.collision as usize)
                                    .ok_or(Error::Palette)?;
                                installed.push((slot, name.as_str(), state.transmission as u8));
                                continue;
                            }
                            let collision = section
                                .collisions
                                .get(state.collision as usize)
                                .ok_or(Error::Palette)?;
                            let transmission = *section
                                .transmissions
                                .get(state.transmission as usize)
                                .ok_or(Error::Palette)?;
                            let top = state
                                .boxes()
                                .iter()
                                .max_by_key(|b| b.high[1])
                                .ok_or(Error::Palette)?;
                            let face = pal.faces()[top.faces[3] as usize];
                            let m = &self.materials[face.material as usize];
                            let solid = collision.flags & 16 != 0;
                            let light = Light {
                                emission: m
                                    .emission
                                    .as_ref()
                                    .and_then(|e| e.source.as_ref())
                                    .map_or(0, |s| s.radius.ceil() as u8),
                                loss: ((255. * (1. - transmission)).round() as u8).max(1),
                            };
                            let surface = Surface {
                                flags: collision.flags,
                                albedo: match lighting {
                                    Lighting::Ground(_) => m.albedo.ok_or(Error::Palette)?,
                                    _ => [0.; 3],
                                },
                            };
                            let ports = [
                                if light.loss == 255 { 0 } else { 63 },
                                if solid { 0 } else { 63 },
                            ];
                            let block = Block::resolved(
                                &m.block,
                                pal,
                                id,
                                u32::from(solid),
                                light,
                                ports,
                                surface,
                            )?
                            .with_boxes(&collision.boxes)?;
                            rows.push((
                                (m.block.as_str(), index),
                                Some(slot),
                                block,
                                Collider {
                                    flags: collision.flags,
                                    surface: Arc::new(if matches!(lighting, Lighting::Ground(_)) {
                                        ContactSurface::Index(u32::from(
                                            m.layer.ok_or(Error::Palette)?,
                                        ))
                                    } else {
                                        ContactSurface::Name(collision.material.clone())
                                    }),
                                },
                            ));
                        }
                        *e.insert(offset)
                    }
                };
                grids.push((index, offset, source));
            }
        }
        for item in self.blocks {
            if !item.ready() {
                return Err(Error::Invalid);
            }
            let d = &item.definition;
            let surface = Arc::new(ContactSurface::Name(item.name.clone()));
            for block in Block::custom(&item.name, d.mask, &d.boxes)? {
                rows.push((
                    (item.name.as_str(), usize::MAX),
                    None,
                    block,
                    Collider {
                        flags: 16,
                        surface: surface.clone(),
                    },
                ));
            }
        }
        rows.sort_by_key(|r| r.0);
        let mut variants = BTreeMap::new();
        let mut blocks = Vec::with_capacity(rows.len());
        let mut collision = Vec::with_capacity(rows.len());
        for ((name, _), old, block, shape) in rows {
            collision.push(shape);
            blocks.push(block);
            let id = blocks.len().try_into().map_err(|_| Error::Capacity)?;
            if let Some(slot) = old {
                remap[slot] = id;
            } else if variants.insert((name, block.pose().unwrap()), id).is_some() {
                return Err(Error::Palette);
            }
        }
        for (slot, name, bits) in installed {
            remap[slot] = *variants.get(&(name, bits)).ok_or(Error::Palette)?;
        }
        let grids = grids
            .into_iter()
            .map(|(section, offset, source)| {
                let ids = if let Some(bytes) = source.bytes {
                    let b = Brick::decode(source.palette.clone(), bytes)?;
                    let mut ids = Box::new([0; CELLS]);
                    for (i, &local) in b.cells().iter().enumerate() {
                        if local != 0 {
                            ids[i] = remap[offset + local as usize - 1];
                        }
                    }
                    Some(ids)
                } else {
                    None
                };
                #[cfg(feature = "render")]
                let mask = if matches!(source.lighting, Lighting::Structure { .. }) {
                    ids.as_deref()
                        .map(|cells| core::SkyMask::new(&blocks, cells).map(Box::new))
                        .transpose()?
                } else {
                    None
                };
                Ok(Grid {
                    section,
                    key: source.key,
                    #[cfg(feature = "render")]
                    mask,
                    ids: ids.filter(|_| source.demand != core::Demand::Sky),
                    lighting: source.lighting,
                    demand: source.demand,
                })
            })
            .collect::<Result<_, Error>>()?;
        Ok(Catalogue {
            blocks,
            grids,
            collision,
        })
    }
}
/// Placed bricks in the order required by the transaction core.
pub struct Layout<'a> {
    /// Bricks sorted by placement and brick key.
    pub tiles: Vec<Tile<'a>>,
    #[cfg(feature = "render")]
    pub(crate) sections: Vec<Vec<usize>>,
}

impl Catalogue<'_> {
    /// Place a list of decoded sections at the supplied transforms.
    fn layout(
        &self,
        placements: &[(usize, Placement)],
        demands: &std::collections::BTreeMap<u64, Vec<core::Demand>>,
    ) -> Result<Layout<'_>, Error> {
        let mut tiles = Vec::new();
        for &(section, placement) in placements {
            let start = self.grids.partition_point(|g| g.section < section);
            let end = self.grids.partition_point(|g| g.section <= section);
            if start == end {
                return Err(Error::Unavailable);
            }
            if matches!(self.grids[start].lighting, Lighting::Ground(_)) != (placement.id == 0) {
                return Err(Error::Coordinate);
            }
            let plan = demands.get(&placement.id);
            for (index, g) in self.grids[start..end].iter().enumerate() {
                let demand = plan.map_or(g.demand, |d| d[index]);
                let lighting = g.lighting;
                #[cfg(feature = "render")]
                let lighting = match lighting {
                    Lighting::Structure { sky, size, .. } if demand != core::Demand::Absent => {
                        Lighting::Structure {
                            sky,
                            size,
                            mask: Some(g.mask.as_deref().ok_or(Error::Unavailable)?),
                        }
                    }
                    value => value,
                };
                tiles.push((
                    section,
                    Tile {
                        key: g.key,
                        placement,
                        base: g
                            .ids
                            .as_deref()
                            .filter(|_| demand >= core::Demand::Simulation),
                        demand,
                        lighting,
                    },
                ));
            }
        }
        tiles.sort_unstable_by_key(|(_, t)| (t.placement.id, t.key));
        #[cfg(feature = "render")]
        let sections = {
            let mut groups = vec![Vec::new(); self.grids.last().map_or(0, |g| g.section + 1)];
            for (i, (section, _)) in tiles.iter().enumerate() {
                groups[*section].push(i);
            }
            groups
        };
        let tiles = tiles.into_iter().map(|(_, tile)| tile).collect();
        Ok(Layout {
            tiles,
            #[cfg(feature = "render")]
            sections,
        })
    }
}

fn grid_origin(row: &RegionalPlacement, model: &RegionalArchetype) -> DVec3 {
    let mut origin = DVec3::from_array(model.interior.as_ref().unwrap().origin);
    for _ in 0..row.turn {
        origin = DVec3::new(origin.z, origin.y, -origin.x);
    }
    origin + DVec3::new(row.x, f64::from(row.y) * 0.5, row.z)
}

/// Placement frames are immutable for the generation. A view never has to read
/// a remote owner tile again to find the piece under the camera.
pub(crate) struct Instances(
    pub BTreeMap<u64, (TileKey, RegionalPlacement, Placement)>,
    pub Vec<RegionalPlacement>,
    Vec<(String, Vec<core::Cell>)>,
);
impl Instances {
    pub async fn read(
        source: RegionalSource,
        index: Arc<RegionalIndex>,
    ) -> Result<Arc<Self>, String> {
        let mut frames = BTreeMap::new();
        let mut decor = Vec::new();
        let mut owned = Vec::new();
        for (&key, tile) in &index.tiles {
            let Some(d) = &tile.voxels else { continue };
            let transforms: Vec<Instance> = serde_json::from_value(d.tables["placements"].clone())
                .map_err(|e| e.to_string())?;
            if tile.placements == 0 && transforms.is_empty() {
                continue;
            }
            let mut needed = vec![false; d.packs.iter().map(|p| p.ranges.len()).sum()];
            for row in &transforms {
                *needed
                    .get_mut(row.transform)
                    .ok_or("invalid placement range")? = true;
            }
            let sections = source.sections(tile, &["placements"]).await?;
            let rows = read_list::<RegionalPlacement>(sections.get("placements"))?;
            if rows.len() != tile.placements as usize
                || rows
                    .iter()
                    .any(|p| p.turn > 3 || p.archetype >= index.header.archetypes.len())
            {
                return Err("invalid structure placement".into());
            }
            owned.extend(rows.iter().cloned());
            decor.extend(
                rows.iter()
                    .filter(|p| {
                        index.header.archetypes.get(p.archetype).is_some_and(|a| {
                            a.fragments.is_some() && a.voxels.is_none() && a.batch.is_none()
                        })
                    })
                    .cloned(),
            );
            let data = source.voxel_ranges(d, &needed).await?;
            for row in transforms {
                let placement = rows
                    .iter()
                    .find(|p| p.id == row.id)
                    .ok_or("unknown voxel placement")?;
                let transform =
                    Placement::decode(data[row.transform].as_deref().ok_or("missing transform")?)
                        .map_err(|_| "invalid transform")?;
                let design = index
                    .header
                    .archetypes
                    .get(placement.archetype)
                    .ok_or("unknown voxel archetype")?;
                let [x, y, z] = transform.translation.map(f64::from);
                if design.voxels.is_none()
                    || grid_origin(placement, design) != DVec3::new(x, y * 0.5, z)
                    || transform.yaw() != (4 - placement.turn) % 4
                    || transform.id == 0
                    || frames
                        .insert(transform.id, (key, placement.clone(), transform))
                        .is_some()
                {
                    return Err("invalid voxel instance".into());
                }
            }
        }
        let order = index
            .header
            .order_placements(owned)
            .map_err(|e| e.to_string())?;
        let ids: BTreeMap<_, _> = frames
            .iter()
            .map(|(&id, (_, p, _))| (p.id.as_str(), id))
            .chain([("", 0)])
            .collect();
        let mut graph = Vec::new();
        for row in order {
            if let ashfox_bevy_foundation::regional::RegionalSupport::Contact { cells } =
                row.support
            {
                let cells = cells
                    .into_iter()
                    .map(|(owner, x, y, z)| {
                        Ok(core::Cell(
                            *ids.get(owner.as_str()).ok_or("unknown contact owner")?,
                            [x, y, z],
                        ))
                    })
                    .collect::<Result<Vec<_>, String>>()?;
                graph.push((row.id, cells));
            }
        }
        Ok(Arc::new(Self(frames, decor, graph)))
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) struct LocalView {
    eyes: Vec<[i32; 3]>,
    ahead: Option<[i32; 3]>,
    visible: BTreeSet<[i32; 3]>,
    pub fragments: BTreeSet<String>,
}
impl LocalView {
    pub fn new(
        row: &RegionalPlacement,
        model: &RegionalArchetype,
        h: &RegionalHeader,
        keys: &BTreeSet<TileKey>,
        eyes: &[Eye],
        ahead: Option<Eye>,
    ) -> Self {
        let yaw = (4 - row.turn) % 4;
        let origin = grid_origin(row, model);
        let local = |view: Eye| {
            let mut p = view.at - origin;
            for _ in 0..yaw {
                p = DVec3::new(p.z, p.y, -p.x);
            }
            (p / 16.).floor().as_ivec3().to_array()
        };
        let world = |mut p: DVec3| {
            for _ in 0..yaw {
                p = DVec3::new(-p.z, p.y, p.x);
            }
            p + origin
        };
        let side = h.tile_blocks as f64;
        let views = eyes.iter().copied().chain(ahead);
        let list = model.fragments.as_ref().unwrap();
        let envelope = &list.distant[0];
        let a = world(DVec3::from_array(envelope.min.map(f64::from)));
        let b = world(DVec3::from_array(envelope.max.map(f64::from)));
        let near = views.clone().any(|v| {
            (v.at.clamp(a.min(b), a.max(b)) - v.at).length() * h.block_meters
                <= REGIONAL_INTERIOR_LOAD_METERS
        });
        let sees = |min: DVec3, max: DVec3, inside: bool| {
            if !near {
                return false;
            }
            let (a, b) = (world(min), world(max));
            let (lo, hi) = (a.min(b), a.max(b));
            if !views.clone().any(|v| {
                let distance = (v.at.clamp(lo, hi) - v.at).length();
                if inside && distance * h.block_meters > REGIONAL_INTERIOR_LOAD_METERS {
                    return false;
                }
                distance <= 16.
                    || (v.view.is_some() || (lo.y <= v.at.y + 16. && hi.y >= v.at.y - 16.))
                        && v.intersects(h, lo - v.at, hi - v.at)
            }) {
                return false;
            }
            keys.iter().any(|k| {
                let x = f64::from(k.x) * side;
                let z = f64::from(k.z) * side;
                x < hi.x && z < hi.z && x + side > lo.x && z + side > lo.z
            })
        };
        let mut visible = BTreeSet::new();
        for b in model.voxels.iter().flat_map(|d| &d.bricks) {
            let lo = DVec3::from_array(b.at.map(f64::from)) * 16.;
            if sees(lo, lo + DVec3::splat(16.), false) {
                visible.insert(b.at);
            }
        }
        let mut fragments = BTreeSet::new();
        for (inside, rows) in [(false, &list.exterior), (true, &list.interior)] {
            for f in rows {
                if sees(
                    DVec3::from_array(f.min.map(f64::from)),
                    DVec3::from_array(f.max.map(f64::from)),
                    inside,
                ) {
                    fragments.insert(f.id.clone());
                }
            }
        }
        Self {
            eyes: eyes.iter().copied().map(local).collect(),
            ahead: ahead.map(local),
            visible,
            fragments,
        }
    }
}
