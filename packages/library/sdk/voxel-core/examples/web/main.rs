//! Private WebAssembly boundary. One instance owns one generation. Immutable
//! references live until the host releases the entire linear memory.
#![cfg(target_arch = "wasm32")]
use ashfox_voxel_core::*;
use std::{cell::RefCell, sync::Arc};

mod pose;
mod query;
mod records;

#[link(wasm_import_module = "arena")]
unsafe extern "C" {
    fn page(
        tile: usize,
        words: *const Quad,
        count: usize,
        fractions: *const f32,
        ranks: usize,
        faces: *const [u32; 3],
        rows: usize,
        light: *const u8,
        shade: *const u8,
        bytes: usize,
        x: i32,
        y: i32,
        z: i32,
        empty: bool,
        ends: *const u32,
        capacity: usize,
    ) -> bool;
    fn anchor(id: u32, visible: bool);
    fn ready() -> bool;
}

#[derive(Default)]
struct Runtime {
    input: Vec<u8>,
    summary: Vec<u32>,
    palettes: Vec<&'static Arc<Palette>>,
    blocks: Vec<Block<'static>>,
    leaves: Vec<GroundLeaf>,
    decks: Vec<[i32; 6]>,
    halo: std::collections::BTreeSet<[i32; 3]>,
    tiles: Vec<Tile<'static>>,
    anchors: Vec<Anchor>,
    world: Option<World<'static>>,
    edits: Vec<Edit>,
    delta: Vec<DeltaCell>,
    bounds: Vec<Bounds>,
    faces: Vec<[u32; 3]>,
    shade: Vec<[u8; 2]>,
    floors: Vec<u8>,
    terrain: Vec<[u8; 4]>,
    seen: Vec<u64>,
    visits: Vec<Visit>,
    view: Option<RoomView>,
    output: [f64; 16],
}

thread_local! {
    static STATE: RefCell<Runtime> = RefCell::default();
}

fn run(f: impl FnOnce(&mut Runtime) -> Result<usize, Error>) -> i32 {
    STATE.with_borrow_mut(|s| match f(s) {
        Ok(v) => v as i32,
        Err(Error::Length) => -1,
        Err(Error::Palette) => -2,
        Err(Error::Occupancy) => -3,
        Err(Error::Coordinate) => -4,
        Err(Error::Capacity) => -5,
        Err(Error::Stale) => -6,
        Err(Error::Invalid) => -7,
        Err(Error::Unavailable) => -8,
        Err(Error::Obstructed) => -9,
        Err(Error::Cancelled) => -10,
        Err(Error::BrickCapacity(at)) => {
            s.output[..3].copy_from_slice(&at.map(f64::from));
            -11
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn refused() -> usize {
    STATE.with_borrow(|s| s.output.as_ptr() as usize)
}

impl Runtime {
    fn world(&self) -> Result<&World<'static>, Error> {
        self.world.as_ref().ok_or(Error::Unavailable)
    }
    fn building(&self) -> Result<(), Error> {
        if self.world.is_some() {
            return Err(Error::Stale);
        }
        Ok(())
    }
    fn text(&self) -> Result<&'static str, Error> {
        Ok(std::str::from_utf8(&self.input)
            .map_err(|_| Error::Invalid)?
            .to_owned()
            .leak())
    }
    fn cell(&self, tile: usize, x: i32, y: i32, z: i32) -> Result<Cell, Error> {
        Ok(Cell(
            self.tiles
                .get(tile)
                .or_else(|| self.world.as_ref()?.tile(tile))
                .ok_or(Error::Coordinate)?
                .placement
                .id,
            [x, y, z],
        ))
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve(bytes: usize) -> i32 {
    run(|s| {
        s.building()?;
        if bytes > 1 << 24 {
            return Err(Error::Capacity);
        }
        s.input.resize(bytes, 0);
        Ok(s.input.as_mut_ptr() as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn block(
    index: usize,
    state: u16,
    mask: u32,
    emission: u8,
    loss: u8,
    openings: u8,
    navigation: u8,
    flags: u8,
    r: f32,
    g: f32,
    b: f32,
    name_length: usize,
) -> i32 {
    run(|s| {
        s.building()?;
        let (text, data) = s.input.split_at_checked(name_length).ok_or(Error::Length)?;
        let name = std::str::from_utf8(text)
            .map_err(|_| Error::Invalid)?
            .to_owned()
            .leak();
        let (chunks, rest) = data.as_chunks::<48>();
        if !rest.is_empty() {
            return Err(Error::Length);
        }
        let boxes = chunks
            .iter()
            .map(|b| {
                b.as_chunks::<8>()
                    .0
                    .first_chunk::<6>()
                    .unwrap()
                    .map(f64::from_le_bytes)
            })
            .collect::<Vec<_>>()
            .leak();
        if state == 0 {
            s.blocks.extend(Block::custom(
                name,
                mask.try_into().map_err(|_| Error::Palette)?,
                boxes,
            )?);
        } else {
            s.blocks.push(
                Block::resolved(
                    name,
                    *s.palettes.get(index).ok_or(Error::Palette)?,
                    state,
                    mask,
                    Light { emission, loss },
                    [openings, navigation],
                    Surface {
                        flags,
                        albedo: [r, g, b],
                    },
                )?
                .with_boxes(boxes)?,
            );
        }
        Ok(s.blocks.len())
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn deck(x: i32, y: i32, z: i32, u: i32, v: i32, w: i32) -> i32 {
    run(|s| {
        s.building()?;
        s.decks.push([x, y, z, u, v, w]);
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn demand(x: i32, y: i32, z: i32) -> i32 {
    run(|s| {
        s.building()?;
        let (rows, tail) = s.input.as_chunks::<13>();
        if !tail.is_empty() {
            return Err(Error::Length);
        }
        let split = rows.partition_point(|b| b[12] & 16 != 0);
        for b in &rows[..split] {
            let [x, side, z] = core::array::from_fn(|i| {
                i32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap())
            });
            s.leaves.push(GroundLeaf {
                at: [x, z],
                side,
                active: b[12] & 1 != 0,
            });
        }
        let real = rows[split..].partition_point(|b| b[12] & 32 == 0);
        let rows: Vec<_> = rows[split..]
            .iter()
            .map(|b| Coverage {
                key: core::array::from_fn(|i| {
                    i32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap())
                }),
                visible: b[12] & 1 != 0,
                reachable: b[12] & 2 != 0,
                solid: b[12] & 4 != 0,
                edited: b[12] & 8 != 0,
            })
            .collect();
        let plan = if split == 0 {
            structure_demand(&rows, [x, y, z])?
        } else {
            terrain_demand(&rows, real, [x, y, z])?
        };
        s.halo = plan.replay;
        s.input.clear();
        s.input.extend(plan.baked.into_iter().map(|d| d as u8));
        Ok(s.input.as_ptr() as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn tile(
    x: i32,
    y: i32,
    z: i32,
    index: i32,
    demand: u8,
    length: usize,
    w: i32,
    h: i32,
    d: i32,
) -> i32 {
    run(|s| {
        s.building()?;
        if demand > 2 || (index < 0) != (demand == 0) || demand == 0 && length != 0 {
            return Err(Error::Invalid);
        }
        let (transform, tail) = s.input.split_at_checked(21).ok_or(Error::Length)?;
        let placement = Placement::decode(transform)?;
        let (tail, page) = tail
            .split_at_checked(tail.len().checked_sub(length).ok_or(Error::Length)?)
            .ok_or(Error::Length)?;
        let lighting = if length == 0 {
            Lighting::Unlit
        } else if w == 0 {
            Lighting::Ground(page.to_vec().leak())
        } else {
            Lighting::Structure {
                sky: page.to_vec().leak(),
                size: [w, h, d],
            }
        };
        let base = if index < 0 {
            if !tail.is_empty() {
                return Err(Error::Length);
            }
            None
        } else {
            let (bytes, ids) = tail.split_at_checked(BRICK_BYTES).ok_or(Error::Length)?;
            let &p = s.palettes.get(index as usize).ok_or(Error::Palette)?;
            let grid = Brick::decode(p.clone(), bytes)?;
            let mut base = Box::new([0; CELLS]);
            for (dst, &id) in base.iter_mut().zip(grid.cells()) {
                if id != 0 {
                    let start = (id as usize - 1) * 2;
                    let pair = ids.get(start..start + 2).ok_or(Error::Palette)?;
                    *dst = u16::from_le_bytes([pair[0], pair[1]]);
                    if *dst == 0 {
                        return Err(Error::Palette);
                    }
                }
            }
            Some(&*Box::leak(base))
        };
        s.tiles.push(Tile {
            draw: demand == Demand::Draw as u8,
            key: [x, y, z],
            placement,
            base,
            lighting,
        });
        Ok(s.tiles.len() - 1)
    })
}

const ORDINARY: usize = 4096;

fn upload(
    capacity: usize,
    tile: usize,
    [x, y, z]: [i32; 3],
    geometry: Option<Geometry<'_>>,
    light: &[u8],
    shade: &[u8],
    faces: &mut Vec<[u32; 3]>,
) -> Result<(), Error> {
    let (quads, ranks): (&[Quad], &[f32]) = if let Some((b, q, _)) = geometry {
        let p = b.palette();
        faces.clear();
        faces.extend(p.faces().iter().map(|f| [f.material, f.uv, f.rule]));
        (q, p.fractions())
    } else {
        faces.clear();
        (&[], &[])
    };
    // The synchronous host only reads these borrowed slices during the call.
    if unsafe {
        page(
            tile,
            if geometry.is_some() {
                quads.as_ptr()
            } else {
                std::ptr::null()
            },
            quads.len(),
            ranks.as_ptr(),
            ranks.len(),
            faces.as_ptr(),
            faces.len(),
            light.as_ptr(),
            if shade.is_empty() {
                std::ptr::null()
            } else {
                shade.as_ptr()
            },
            shade.len(),
            x,
            y,
            z,
            geometry.is_some_and(|(b, _, _)| b.occupancy().iter().all(|&word| word == 0)),
            geometry.map_or(std::ptr::null(), |(_, _, ends)| ends.as_ptr()),
            capacity,
        )
    } {
        Ok(())
    } else {
        Err(Error::Cancelled)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn open(
    split: usize,
    generation: f64,
    pages: usize,
    edits: usize,
    steps: usize,
    sequence: f64,
    cut: f64,
    held: usize,
) -> i32 {
    run(|s| {
        s.building()?;
        let (world, digest) = s.text()?.split_at_checked(split).ok_or(Error::Length)?;
        let revision = Revision {
            world,
            digest,
            generation: generation as u64,
            revision: sequence as u64,
        };
        // Refuse oversized caller budgets before the core reserves its pages.
        // The linker caps memory, including the existing immutable tables.
        let resident = s.tiles.iter().filter(|t| t.base.is_some()).count();
        // Immutable IDs and baked light are borrowed. Charge the compact grid,
        // navigation and mutable storage for the bounded edit transaction.
        let terrain = !s.leaves.is_empty();
        let extra = if terrain { pages.min(edits) } else { 0 };
        let resident = resident.checked_add(extra).ok_or(Error::Capacity)?;
        let scratch = pages.min(resident) as u64;
        let grids = resident as u64 * (CELLS as u64 * 3 + 1024 + CELLS as u64 / 8)
            + scratch * (CELLS as u64 * 10 + 1024);
        let slot = (ORDINARY * size_of::<Quad>()) as u64;
        let bytes = (extra as u64 + scratch + 1)
            .saturating_mul(slot)
            .saturating_add(grids)
            .saturating_add(extra as u64 * (CELLS as u64 * 6))
            .saturating_add(steps as u64 * (size_of::<Visit>() + size_of::<(Cell, u16)>()) as u64)
            .saturating_add(edits as u64 * (size_of::<Edit>() * 4 + size_of::<DeltaCell>()) as u64);
        let available = (1u64 << 29)
            .saturating_sub(held as u64)
            .saturating_sub(core::arch::wasm32::memory_size(0) as u64 * 65536);
        let mut slots = available.saturating_sub(bytes) / slot;
        for tile in s.tiles.iter().filter(|t| t.draw) {
            slots = slots.checked_sub(1).ok_or(Error::BrickCapacity(tile.key))?;
        }
        if bytes > available {
            return Err(Error::Capacity);
        }
        // Dense draws share a larger mesher and, on terrain, one upload
        // of four RGBA vertices per quad. Neither grows until needed.
        let terrain_bytes = if terrain {
            2 * ORDINARY * 4 * size_of::<[u8; 4]>()
        } else {
            0
        };
        let budget = Budget {
            resident,
            pages,
            quads: ORDINARY,
            dense: slots.saturating_sub(1 + terrain_bytes as u64 / slot) as usize,
            edits,
            steps,
        };
        let w = World::open(
            revision,
            std::mem::take(&mut s.blocks).leak(),
            &s.tiles,
            budget,
        )?
        .with_ground(std::mem::take(&mut s.leaves))?
        .with_decks(&s.decks)?
        .resume(revision, cut as u64, &s.edits, &s.halo, &mut || false)?;
        s.faces.reserve(2048);
        // Three extra RGBA8 rows hold the halo and the authored foundation layer.
        s.shade.resize(6 * CELLS + 384, [0; 2]);
        for group in s.tiles.chunk_by(|a, b| a.placement.id == b.placement.id) {
            let floor = group
                .iter()
                .filter(|t| matches!(t.lighting, Lighting::Structure { .. }))
                .filter_map(|t| {
                    let j = t.base?.iter().position(|&id| id != 0)?;
                    Some(t.key[1] * 16 + (j / 256) as i32)
                })
                .min()
                .unwrap_or(0);
            s.floors.extend(group.iter().map(|t| {
                let y = floor.saturating_sub(t.key[1] * 16);
                if (0..16).contains(&y) { y as u8 } else { 255 }
            }));
        }
        s.output[15] = w.resident() as f64;
        s.seen.resize(w.resident() * 64, 0);
        s.visits.resize(steps, Visit::default());
        s.edits.reserve(edits);
        s.delta.reserve(edits);
        for i in 0..w.tile_count() {
            let Some(page @ (_, quads, _)) = w.geometry(i) else {
                continue;
            };
            if quads.is_empty() {
                continue;
            }
            let tile = w.tile(i).ok_or(Error::Unavailable)?;
            let shade = match tile.lighting {
                Lighting::Ground(_) => {
                    s.terrain.resize(4 * quads.len(), [0; 4]);
                    ground_vertices(&mut s.terrain, quads, |at, face| w.corner(i, at, face))?
                        .as_flattened()
                }
                Lighting::Structure { .. } => {
                    w.shade(i, &mut s.shade)?;
                    s.shade.as_flattened_mut()[12 * CELLS + 729] = s.floors[i];
                    s.shade.as_flattened()
                }
                Lighting::Unlit => &[],
            };
            upload(
                w.quad_capacity(),
                i,
                tile.key,
                Some(page),
                w.light_page(i).unwrap(),
                shade,
                &mut s.faces,
            )?;
        }
        s.world = Some(w);
        Ok(s.output.as_mut_ptr() as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn support(tile: usize, x: i32, y: i32, z: i32) -> i32 {
    run(|s| {
        let support = s.cell(tile, x, y, z)?;
        let required = s.world()?.base(support)?;
        let visible = s.world()?.cell(support)? == required;
        let id = s.anchors.len() as u64;
        s.anchors.push(Anchor {
            id,
            support,
            required,
        });
        if !visible {
            unsafe { anchor(id as u32, false) }
        }
        Ok(required as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn begin() {
    STATE.with_borrow_mut(|s| {
        s.view = None;
        s.edits.clear();
        s.delta.clear();
        s.bounds.clear();
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn occupant(x: f64, y: f64, z: f64, a: f64, b: f64, c: f64) {
    STATE.with_borrow_mut(|s| {
        s.bounds.push(Bounds {
            min: [x, y, z],
            max: [a, b, c],
        })
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn model_page(tile: usize) -> i32 {
    run(|s| {
        let w = s.world()?;
        if tile >= w.tile_count() {
            return Err(Error::Unavailable);
        }
        let Some(ids) = w.model_page(tile) else {
            return Ok(0);
        };
        let address = ids.as_ptr() as usize;
        let key = w.tile(tile).ok_or(Error::Unavailable)?.key;
        s.output[10..13].copy_from_slice(&key.map(f64::from));
        Ok(address)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn resolve(block_id: u16, facing: u8, state: u8) -> i32 {
    run(|s| {
        Ok(s.world()?.resolve(
            CellValue {
                block_id,
                facing,
                state,
            },
            0,
        )? as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn change(
    tile: usize,
    x: i32,
    y: i32,
    z: i32,
    before: u16,
    after: u16,
    restore: bool,
) -> i32 {
    run(|s| {
        let cell = s.cell(tile, x, y, z)?;
        if restore {
            s.delta.push(DeltaCell {
                cell,
                value: CellValue {
                    block_id: before,
                    facing: (after & 3) as u8,
                    state: (after >> 2).try_into().map_err(|_| Error::Invalid)?,
                },
            });
        } else {
            s.edits.push(Edit {
                cell,
                before,
                after,
            });
        }
        Ok(0)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn apply(revision: f64, cut: f64) -> i32 {
    run(|s| {
        let w = s.world.as_mut().ok_or(Error::Unavailable)?;
        let expected = Revision {
            revision: revision as u64,
            ..w.revision()
        };
        let cmd = Command {
            expected,
            sequence: expected.revision + 1,
        };
        let pending = if cut < 0. {
            w.stage(cmd, &s.edits, &s.bounds, &mut || false)?
        } else {
            w.restore(
                cmd,
                Delta {
                    world: expected.world,
                    digest: expected.digest,
                    revision: cut as u64,
                    cells: &s.delta,
                },
                &s.bounds,
                &mut || false,
            )?
        };
        let count = pending.dirty().len();
        for (slot, d) in pending.dirty().iter().enumerate() {
            let tile = pending.current().tile(d.tile).ok_or(Error::Unavailable)?;
            if !tile.draw {
                continue;
            }
            let shade = if matches!(tile.lighting, Lighting::Structure { .. }) {
                pending.shade(slot, &mut s.shade)?;
                s.shade.as_flattened_mut()[12 * CELLS + 729] = s.floors[d.tile];
                s.shade.as_flattened()
            } else if matches!(tile.lighting, Lighting::Ground(_)) {
                let quads = pending.geometry(slot).unwrap().1;
                s.terrain.resize(4 * quads.len(), [0; 4]);
                ground_vertices(&mut s.terrain, quads, |at, face| {
                    pending.corner(slot, at, face)
                })?
                .as_flattened()
            } else {
                &[]
            };
            upload(
                pending.current().quad_capacity(),
                d.tile,
                tile.key,
                if d.geometry {
                    pending.geometry(slot)
                } else {
                    None
                },
                pending.light(slot).unwrap(),
                shade,
                &mut s.faces,
            )?;
        }
        for (id, visible) in pending.anchors(&s.anchors) {
            unsafe { anchor(id as u32, visible) }
        }
        if !unsafe { ready() } {
            return Err(Error::Cancelled);
        }
        pending.commit(count, &s.bounds)?;
        s.output[15] = w.resident() as f64;
        s.seen.resize(w.resident() * 64, 0);
        Ok(count)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn diffuse(side: usize, height: usize) -> i32 {
    run(|s| {
        s.building()?;
        diffuse_sky(&mut s.input, side, height)?;
        Ok(0)
    })
}
