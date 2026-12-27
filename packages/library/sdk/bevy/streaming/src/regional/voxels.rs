//! Link verified regional sections once. The core borrows the resulting catalogue and grids.
//! No renderer, asset server or compiler is needed to query a resident generation.
use ashfox_voxel_core::{Block, Brick, CELLS, Error, Light, Palette, Placement, Tile};
use serde::Deserialize;
use std::sync::Arc;

#[derive(Deserialize)]
struct Directory {
    lengths: Vec<usize>,
    bricks: Vec<Record>,
    materials: Vec<Material>,
    uv: Vec<[f32; 4]>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,
    #[serde(default)]
    placements: Vec<Instance>,
    #[serde(default)]
    anchors: Vec<Support>,
}
#[derive(Deserialize)]
struct Record {
    at: [i32; 3],
    palette: usize,
    grid: usize,
}
#[derive(Deserialize)]
struct Instance {
    id: String,
    transform: usize,
}
#[derive(Deserialize)]
pub struct Support {
    pub prop: usize,
    pub cell: [i32; 3],
}
#[derive(Deserialize)]
pub struct Material {
    pub block: String,
    pub layer: Option<u8>,
    pub tint: Option<String>,
    pub emission: Option<Emission>,
}
#[derive(Deserialize)]
pub struct Emission {
    pub joint: String,
    pub source: Option<Source>,
}
#[derive(Deserialize)]
pub struct Source {
    pub color: [f32; 3],
    pub intensity: f32,
    pub radius: f32,
}
#[derive(Deserialize)]
pub struct Collision {
    pub material: String,
    pub boxes: Vec<Bounds>,
    #[serde(default)]
    pub climbable: bool,
    #[serde(default)]
    pub standable: bool,
}
#[derive(Deserialize)]
pub struct Bounds {
    pub from: [f32; 3],
    pub to: [f32; 3],
}

pub struct Section {
    pub placements: Vec<(String, Placement)>,
    pub anchors: Vec<Support>,
    pub materials: Vec<Material>,
    pub uv: Vec<[f32; 4]>,
    bricks: Vec<([i32; 3], Brick)>,
    collisions: Vec<Collision>,
    transmissions: Vec<f32>,
}

impl Section {
    pub fn read(bytes: &[u8], layers: usize) -> Result<Self, Error> {
        let (n, tail) = bytes.split_first_chunk().ok_or(Error::Length)?;
        let (header, mut data) = tail
            .split_at_checked(u32::from_le_bytes(*n) as usize)
            .ok_or(Error::Length)?;
        let d: Directory = serde_json::from_slice(header).map_err(|_| Error::Invalid)?;
        let mut slices = Vec::with_capacity(d.lengths.len());
        for len in d.lengths {
            let (part, rest) = data.split_at_checked(len).ok_or(Error::Length)?;
            slices.push(part);
            data = rest;
        }
        if !data.is_empty() {
            return Err(Error::Length);
        }
        let slice = |id: usize| slices.get(id).copied().ok_or(Error::Length);
        let mut placements = Vec::with_capacity(d.placements.len());
        for p in d.placements {
            placements.push((p.id, Placement::decode(slice(p.transform)?)?));
        }
        let mut bricks = Vec::with_capacity(d.bricks.len());
        let mut palettes = vec![None; slices.len()];
        for record in d.bricks {
            let bytes = slice(record.palette)?;
            let entry = &mut palettes[record.palette];
            if entry.is_none() {
                let palette = Palette::decode(bytes)?;
                for face in palette.faces() {
                    let m = d
                        .materials
                        .get(face.material as usize)
                        .ok_or(Error::Palette)?;
                    if face.uv as usize >= d.uv.len()
                        || m.block.is_empty()
                        || match m.layer {
                            Some(layer) => {
                                layer as usize >= layers || m.tint.is_some() || face.rule > 1
                            }
                            None => {
                                m.tint
                                    .as_deref()
                                    .and_then(|s| s.strip_prefix('#'))
                                    .filter(|s| s.len() == 6)
                                    .and_then(|s| u32::from_str_radix(s, 16).ok())
                                    .map(|v| v + 2)
                                    != Some(face.rule)
                            }
                        }
                    {
                        return Err(Error::Palette);
                    }
                }
                *entry = Some(Arc::new(palette));
            }
            let brick = Brick::decode(entry.as_ref().unwrap().clone(), slice(record.grid)?)?;
            bricks.push((record.at, brick));
        }
        Ok(Self {
            placements,
            anchors: d.anchors,
            materials: d.materials,
            uv: d.uv,
            bricks,
            collisions: d.collisions,
            transmissions: d.transmissions,
        })
    }
}

/// One resolved physics/light policy per immutable state. Logical names are
/// owned by the generation, never by the compact palette of an edited page.
pub struct Policy<'a> {
    pub name: &'a str,
    pub mask: u32,
    pub light: Light,
    pub ports: [u8; 2],
}

pub struct Catalogue<'a> {
    pub blocks: Vec<Block<'a>>,
    grids: Vec<([i32; 3], Box<[u16; CELLS]>)>,
}

impl Section {
    pub fn link<'a>(
        &'a self,
        mut policy: impl FnMut(
            &'a Material,
            &'a Collision,
            f32,
            &Palette,
            u16,
        ) -> Result<Policy<'a>, Error>,
    ) -> Result<Catalogue<'a>, Error> {
        let mut rows = std::collections::BTreeMap::new();
        let mut masks = vec![0; self.collisions.len()];
        let mut lights = vec![
            Light {
                emission: 0,
                loss: 255
            };
            self.transmissions.len()
        ];
        let mut maps = Vec::with_capacity(self.bricks.len());
        for (_, brick) in &self.bricks {
            let pal = brick.palette();
            let mut names = Vec::new();
            for id in 1..=u16::MAX {
                let Some(state) = pal.state(id) else { break };
                let c = state.collision as usize;
                let t = state.transmission as usize;
                let collision = self.collisions.get(c).ok_or(Error::Palette)?;
                let transmission = *self.transmissions.get(t).ok_or(Error::Palette)?;
                let face = pal.faces()[state.boxes()[0].faces[3] as usize];
                let m = &self.materials[face.material as usize];
                let p = policy(m, collision, transmission, pal, id)?;
                *masks.get_mut(c).ok_or(Error::Palette)? = p.mask;
                lights[t] = p.light;
                let block = Block::link(p.name, pal, id, &masks, &lights, p.ports)?;
                rows.entry(p.name).or_insert((block, 0u16));
                names.push(p.name);
            }
            maps.push(names);
        }
        let mut blocks = Vec::with_capacity(rows.len());
        for (block, id) in rows.values_mut() {
            blocks.push(*block);
            *id = blocks.len().try_into().map_err(|_| Error::Capacity)?;
        }
        let mut grids = Vec::with_capacity(self.bricks.len());
        for ((key, b), names) in self.bricks.iter().zip(maps) {
            let mut grid = Box::new([0; CELLS]);
            for (i, &local) in b.cells().iter().enumerate() {
                if local != 0 {
                    grid[i] = rows[names[local as usize - 1]].1
                }
            }
            grids.push((*key, grid));
        }
        grids.sort_unstable_by_key(|g| g.0);
        Ok(Catalogue { blocks, grids })
    }
}
impl Catalogue<'_> {
    pub fn tiles(&self, placements: &[Placement]) -> Vec<Tile<'_>> {
        let mut tiles: Vec<_> = placements
            .iter()
            .flat_map(|&placement| {
                self.grids.iter().map(move |(key, ids)| Tile {
                    key: *key,
                    placement,
                    base: Some(ids.as_ref()),
                })
            })
            .collect();
        tiles.sort_unstable_by_key(|t| (t.placement.id, t.key));
        tiles
    }
}
