//! Link verified regional sections once. The core borrows the resulting catalogue and grids.
//! No renderer, asset server or compiler is needed to query a resident generation.
pub use ashfox_voxel_core as core;

use ashfox_bevy_foundation::regional::spatial::Surface as ContactSurface;
use ashfox_voxel_core::{
    Block, Brick, CELLS, Error, Light, Lighting, Palette, Placement, Surface, Tile,
};
use serde::Deserialize;
use std::sync::Arc;

mod operations;
pub(crate) use operations::Scratch;
pub use operations::{RegionalVoxels, VoxelAction, VoxelEdit, VoxelError, VoxelRevision};
mod resident;
mod trim;
pub(crate) use resident::{BUDGET, Cover, Resident};
pub use trim::Role;

#[derive(Deserialize)]
struct Directory {
    size: Option<[i32; 3]>,
    trim: Option<trim::Slices>,

    materials: Vec<Material>,
    uv: Vec<[f32; 6]>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,
    #[serde(default)]
    placements: Vec<Instance>,
    #[serde(default)]
    anchors: Vec<Support>,
}
#[derive(Deserialize)]
struct Instance {
    id: String,
    transform: usize,
}
#[derive(Deserialize)]
/// An authored prop and the block supporting it.
pub struct Support {
    /// Index in the interior prop list.
    pub prop: usize,
    /// Support in placement-local blocks.
    pub cell: [i32; 3],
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
    /// Sections in decode order.
    pub sections: Vec<Section<'a>>,
    /// Face materials addressed by linked palettes.
    pub materials: Vec<Material>,
}
/// Borrowed brick data for ground or a shared structure.
pub struct Section<'a> {
    pub(crate) trim: trim::Trim<'a>,
    /// Stable placement identities and block transforms.
    pub placements: Vec<(String, Placement)>,
    /// Prop supports in this section.
    pub anchors: Vec<Support>,
    bricks: Vec<GridSource<'a>>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,
}

struct GridSource<'a> {
    key: [i32; 3],
    palette: Arc<Palette>,
    bytes: Option<&'a [u8]>,
    lighting: Lighting<'a>,
    draw: bool,
}
impl Directory {
    fn validate(&self, layers: usize) -> Result<(), Error> {
        // The packed face uses one orientation bit. The producer always
        // emits identity followed by a quarter turn in this exact order.
        if self.uv != [[1., 0., 0., 1., 0., 0.], [0., 1., -1., 0., 0., 0.]] {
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
        let trim = trim::Trim::read(d.trim, d.size, &mut slice)?;
        let mut placements = Vec::with_capacity(d.placements.len());
        for p in d.placements {
            placements.push((p.id, Placement::decode(slice(p.transform)?)?));
        }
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
            let page = if active { slice(record.light)? } else { &[] };
            let lighting = match d.size {
                Some(size) => Lighting::Structure { sky: page, size },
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
                draw: demand == core::Demand::Draw,
            });
        }
        let index = self.sections.len();
        self.materials.extend(d.materials);
        self.sections.push(Section {
            trim,
            placements,
            anchors: d.anchors,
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
    draw: bool,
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
        let mut grids = Vec::new();
        for (index, section) in self.sections.iter().enumerate() {
            for source in &section.bricks {
                let pal = source.palette.as_ref();
                let lighting = &source.lighting;
                let offset = match offsets.entry(std::ptr::from_ref(pal)) {
                    std::collections::hash_map::Entry::Occupied(e) => *e.get(),
                    std::collections::hash_map::Entry::Vacant(e) => {
                        let offset = rows.len();
                        for id in 1..=u16::MAX {
                            let Some(state) = pal.state(id) else { break };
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
                                (&m.block, index),
                                rows.len(),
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
        rows.sort_by_key(|r| r.0);
        let mut remap = vec![0; rows.len()];
        let mut blocks = Vec::with_capacity(rows.len());
        let mut collision = Vec::with_capacity(rows.len());
        for (_, old, block, shape) in rows {
            collision.push(shape);
            blocks.push(block);
            remap[old] = blocks.len().try_into().map_err(|_| Error::Capacity)?;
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
                Ok(Grid {
                    section,
                    key: source.key,
                    ids,
                    lighting: source.lighting,
                    draw: source.draw,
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
    pub(crate) sections: Vec<Vec<usize>>,
}

impl Catalogue<'_> {
    /// Place a list of decoded sections at the supplied transforms.
    pub fn layout(&self, placements: &[(usize, Placement)]) -> Result<Layout<'_>, Error> {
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
            for g in &self.grids[start..end] {
                tiles.push((
                    section,
                    Tile {
                        key: g.key,
                        placement,
                        base: g.ids.as_deref(),
                        draw: g.draw,
                        lighting: g.lighting,
                    },
                ));
            }
        }
        tiles.sort_unstable_by_key(|(_, t)| (t.placement.id, t.key));
        let mut sections = vec![Vec::new(); self.grids.last().map_or(0, |g| g.section + 1)];
        let tiles = tiles
            .into_iter()
            .enumerate()
            .map(|(i, (section, t))| {
                sections[section].push(i);
                t
            })
            .collect();
        Ok(Layout { tiles, sections })
    }
}
