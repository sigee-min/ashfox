//! Private WebAssembly boundary. One instance owns one generation. Immutable
//! references live until the host releases the entire linear memory.
#![cfg(target_arch = "wasm32")]
use ashfox_voxel_core::*;
use std::{cell::RefCell, sync::Arc};

mod contact;
mod pose;
mod query;
mod records;

#[derive(Default)]
struct Runtime {
    spatial: contact::Lane,
    bake: SkyBake,
    input: Vec<u8>,
    section: Vec<([i32; 3], Brick)>,
    summary: Vec<u32>,
    palettes: Vec<&'static Arc<Palette>>,
    blocks: Vec<Block<'static>>,
    leaves: Vec<GroundLeaf>,
    decks: Vec<[i32; 6]>,
    lost: std::collections::BTreeSet<u64>,
    halo: std::collections::BTreeSet<[i32; 3]>,
    sky: SkyFootprint,
    masks: std::collections::BTreeMap<(i32, [i32; 3]), &'static SkyMask>,
    tiles: Vec<Tile<'static>>,
    anchors: Vec<Anchor>,
    visibility: Vec<(u64, bool)>,

    world: Option<Snapshot<'static>>,
    pins: std::collections::BTreeMap<usize, Snapshot<'static>>,
    serial: usize,
    projection: Option<Box<Projection<'static>>>,
    diff: Option<WorldDiff>,
    uploads: Vec<Dirty>,
    fields: std::collections::BTreeMap<Cell, Vec<u16>>,
    field_changes: Vec<usize>,
    field_data: Vec<u16>,
    feet: Vec<u32>,
    cues: Vec<CueRef>,
    budget: Option<Budget>,
    held: usize,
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
        Err(Error::MissingSky {
            owner,
            brick,
            sample,
        }) => {
            s.output[..3].copy_from_slice(&brick.map(f64::from));
            s.output[3..6].copy_from_slice(&sample.map(f64::from));
            s.output[8] = f64::from(owner as u32);
            s.output[9] = f64::from((owner >> 32) as u32);
            -12
        }
        Err(Error::Obstructed) => -9,
        Err(Error::Cancelled) => -10,
        Err(Error::BrickCapacity {
            tile,
            brick: Cell(id, at),
            stage,
            resource,
            required,
            available,
        }) => {
            s.output[..3].copy_from_slice(&at.map(f64::from));
            s.output[3..10].copy_from_slice(&[
                tile as f64,
                stage as u8 as f64,
                required as f64,
                available as f64,
                resource as u8 as f64,
                id as u32 as f64,
                (id >> 32) as f64,
            ]);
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
        self.world.as_deref().ok_or(Error::Unavailable)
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

/// Input: a finest tile's `side * side` fine tops, then the ground and the water triangles of the
/// shown tile, nine words each. The finest tile starts at column `(x, z)` of the shown one.
#[unsafe(no_mangle)]
pub extern "C" fn feet(side: usize, x: i32, z: i32, ground: usize) -> i32 {
    run(|s| {
        let (fine, rest) = s
            .input
            .split_at_checked(2 * side * side)
            .ok_or(Error::Length)?;
        let (fine, _) = fine.as_chunks::<2>();
        let fine: Vec<i16> = fine.iter().map(|&b| i16::from_le_bytes(b)).collect();
        let (rows, tail) = rest.as_chunks::<36>();
        if !tail.is_empty() || ground > rows.len() {
            return Err(Error::Length);
        }
        let triangle = |row: &[u8; 36]| {
            let word = |i: usize| i32::from_le_bytes(row[4 * i..4 * i + 4].try_into().unwrap());
            [0, 3, 6].map(|c| [word(c), word(c + 1), word(c + 2)])
        };
        let (ground, water) = rows.split_at(ground);
        s.feet = shown_feet(
            side,
            [x, z],
            &fine,
            ground.iter().map(triangle),
            water.iter().map(triangle),
        )?;
        Ok(if s.feet.is_empty() {
            0
        } else {
            s.feet.as_ptr() as usize
        })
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
pub extern "C" fn regions(leaves: usize, held: usize, bytes: u32, concurrency: usize) -> i32 {
    run(|s| {
        let (catalog, rest) = s
            .input
            .split_at_checked(leaves.checked_mul(20).ok_or(Error::Length)?)
            .ok_or(Error::Length)?;
        let (rows, tail) = rest.as_chunks::<8>();
        if !tail.is_empty() {
            return Err(Error::Length);
        }
        let (previous, interests) = rows.split_at_checked(held).ok_or(Error::Length)?;
        let id = |b: &[u8; 8]| [0, 4].map(|i| i32::from_le_bytes(b[i..i + 4].try_into().unwrap()));
        let costs = catalog
            .chunks_exact(20)
            .map(|b| {
                let [sections, bricks, packs] =
                    [8, 12, 16].map(|i| u32::from_le_bytes(b[i..i + 4].try_into().unwrap()));
                (
                    id(b[..8].try_into().unwrap()),
                    PinPlan::charge(sections.into(), bricks as usize, packs.into()),
                )
            })
            .collect();
        let plan = PinPlan::union(
            &costs,
            interests.iter().map(id),
            &previous.iter().map(id).collect(),
            bytes.into(),
            concurrency,
        )?;
        s.summary.clear();
        s.summary.extend([
            plan.retained.len() as u32,
            plan.concurrency as u32,
            plan.bytes as u32,
        ]);
        for [x, z] in plan.retained {
            s.summary.extend([x as u32, z as u32]);
        }
        Ok(s.summary.as_ptr() as usize)
    })
}

const DEMANDS: [Demand; 5] = [
    Demand::Absent,
    Demand::Simulation,
    Demand::Halo,
    Demand::Draw,
    Demand::Sky,
];

#[unsafe(no_mangle)]
pub extern "C" fn demand(count: usize) -> i32 {
    run(|s| {
        s.building()?;
        let (&kind, data) = s.input.split_first().ok_or(Error::Length)?;
        let (frame, data) = data
            .split_at_checked(33 * usize::from(kind))
            .ok_or(Error::Length)?;
        let (rows, tail) = data.as_chunks::<13>();
        if !tail.is_empty() {
            return Err(Error::Length);
        }
        let (views, rows) = rows.split_at_checked(count).ok_or(Error::Length)?;
        let eyes: Vec<_> = views
            .iter()
            .map(|b| {
                core::array::from_fn(|i| {
                    i32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap())
                })
            })
            .collect();
        let split = rows.partition_point(|b| b[12] & 16 != 0);
        for b in &rows[..split] {
            let [x, side, z] = core::array::from_fn(|i| {
                i32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap())
            });
            s.leaves.push(GroundLeaf {
                at: [x, z],
                side,
                demand: if b[12] & 1 != 0 {
                    Demand::Draw
                } else if b[12] & 2 != 0 {
                    Demand::Simulation
                } else {
                    Demand::Absent
                },
            });
        }
        let real = rows[split..].partition_point(|b| b[12] & 32 == 0);
        let rows: Vec<_> = rows[split..]
            .iter()
            .map(|b| Coverage {
                key: core::array::from_fn(|i| {
                    i32::from_le_bytes(b[i * 4..i * 4 + 4].try_into().unwrap())
                }),
                pinned: b[12] & 64 != 0,
                visible: b[12] & 1 != 0,
                reachable: b[12] & 2 != 0,
                solid: b[12] & 4 != 0,
                edited: b[12] & 8 != 0,
            })
            .collect();
        let plan = match kind {
            1 if split == 0 => {
                let placement = Placement::decode(&frame[..21])?;
                let size = core::array::from_fn(|i| {
                    i32::from_le_bytes(frame[21 + 4 * i..25 + 4 * i].try_into().unwrap())
                });
                structure_demand(&rows, &eyes, &s.sky, placement, size)?
            }
            0 => {
                let plan = terrain_demand(&rows, real, &eyes)?;
                s.halo = plan.replay;
                s.sky = plan.sky;
                plan.baked
            }
            _ => return Err(Error::Invalid),
        };
        s.input.clear();
        s.input.extend(
            plan.into_iter()
                .map(|d| DEMANDS.iter().position(|&v| v == d).unwrap() as u8),
        );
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
        let demand = *DEMANDS.get(demand as usize).ok_or(Error::Invalid)?;
        if (index < 0) != (demand == Demand::Absent)
            || demand <= Demand::Sky && length != 0
            || demand == Demand::Sky && w == 0
        {
            return Err(Error::Invalid);
        }
        let (transform, tail) = s.input.split_at_checked(21).ok_or(Error::Length)?;
        let placement = Placement::decode(transform)?;
        let (tail, page) = tail
            .split_at_checked(tail.len().checked_sub(length).ok_or(Error::Length)?)
            .ok_or(Error::Length)?;
        // A cold owner still bounds the terrain sky query, even with no resident sky page.
        let mut lighting = if length == 0 && w == 0 {
            Lighting::Unlit
        } else if w == 0 {
            Lighting::Ground(page.to_vec().leak())
        } else {
            Lighting::Structure {
                sky: page.to_vec().leak(),
                mask: None,
                size: [w, h, d],
            }
        };
        let base = if index < 0 {
            if !tail.is_empty() {
                return Err(Error::Length);
            }
            None
        } else {
            let decode = || {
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
                Ok::<_, Error>(base)
            };
            if demand == Demand::Sky {
                let Lighting::Structure { ref mut mask, .. } = lighting else {
                    return Err(Error::Invalid);
                };
                let entry = s.masks.entry((index, [x, y, z]));
                *mask = Some(match entry {
                    std::collections::btree_map::Entry::Occupied(e) => *e.get(),
                    std::collections::btree_map::Entry::Vacant(e) => *e.insert(Box::leak(
                        Box::new(SkyMask::new(&s.blocks, decode()?.as_ref())?),
                    )),
                });
                None
            } else {
                Some(&*Box::leak(decode()?))
            }
        };
        s.tiles.push(Tile {
            demand,
            key: [x, y, z],
            placement,
            base,
            lighting,
        });
        Ok(s.tiles.len() - 1)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn pin() -> i32 {
    run(|s| {
        if s.pins.len() >= Limits::default().revisions || s.serial >= i32::MAX as usize {
            return Err(Error::Capacity);
        }
        let w = s.world.as_ref().ok_or(Error::Unavailable)?;
        s.serial += 1;
        s.pins.insert(s.serial, w.clone());
        Ok(s.serial)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn release(pin: usize) -> i32 {
    run(|s| s.pins.remove(&pin).map(|_| 0).ok_or(Error::Stale))
}
#[unsafe(no_mangle)]
pub extern "C" fn pinned(pin: usize, tile: usize, x: i32, y: i32, z: i32) -> i32 {
    run(|s| {
        let w = s.pins.get(&pin).ok_or(Error::Stale)?;
        let value = w.cell(s.cell(tile, x, y, z)?)?;
        s.output[0] = w.revision().revision as f64;
        Ok(value as usize)
    })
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
        let resident = s.tiles.iter().filter(|t| t.base.is_some()).count();
        let terrain = !s.leaves.is_empty();
        let extra = if terrain { edits.min(65536) } else { 0 };
        let resident = resident.checked_add(extra).ok_or(Error::Capacity)?;
        let available = (Limits::default().bytes as u64)
            .saturating_sub(held as u64)
            .saturating_sub(core::arch::wasm32::memory_size(0) as u64 * 65536);

        let scratch = steps as u64 * size_of::<Visit>() as u64
            + edits as u64 * (size_of::<Edit>() * 4 + size_of::<DeltaCell>()) as u64
            + resident as u64 * 512;
        let limit = available.checked_sub(scratch).ok_or(Error::Capacity)?;
        let budget = Budget {
            resident,
            pages,
            records: 0,
            edits,
            steps,
        };
        s.budget = Some(budget);
        s.held = held;
        let w = World::limited(
            revision,
            std::mem::take(&mut s.blocks).leak(),
            &s.tiles,
            budget,
            Limits {
                bytes: limit as usize,
                ..Limits::default()
            },
        )?
        .with_ground(std::mem::take(&mut s.leaves))?
        .with_decks(&std::mem::take(&mut s.decks))?
        .resume(revision, cut as u64, &s.edits, &s.halo, &mut || false)?;
        s.output[15] = w.resident() as f64;
        s.seen.reserve_exact(resident * 64);
        s.seen.resize(w.resident() * 64, 0);
        s.visits.resize(steps, Visit::default());
        s.edits.reserve(edits);
        s.delta.reserve(edits);

        s.world = Some(Arc::new(w));
        Ok(s.output.as_mut_ptr() as usize)
    })
}

// The client pulls each page before requesting the next one. No graphics
// imports, staging buffers or meshes are needed to instantiate or edit.
#[unsafe(no_mangle)]
pub extern "C" fn project() -> i32 {
    run(|s| {
        let snapshot = s.world.as_deref().ok_or(Error::Unavailable)?;
        s.uploads.clear();
        s.field_changes.clear();
        s.visibility.clear();
        if let Some(view) = &mut s.projection {
            let diff = s.diff.as_ref().ok_or(Error::Stale)?;
            let draw = view.consume(snapshot, diff)?;
            s.field_changes.extend(draw.dirty().iter().map(|d| d.tile));
            s.uploads.extend(
                draw.dirty()
                    .iter()
                    .filter(|d| {
                        draw.current()
                            .tile(d.tile)
                            .is_some_and(|t| t.demand == Demand::Draw)
                    })
                    .copied(),
            );
            draw.publish();
            s.visibility.extend(diff.anchors(&s.anchors));
        } else {
            let Budget { pages, edits, .. } = s.budget.ok_or(Error::Unavailable)?;
            // The renderer has its own bounded lighting queue, independent
            // of route visits reserved by the simulation.
            let steps = 1 << 20;
            let terrain = s
                .tiles
                .iter()
                .any(|t| matches!(t.lighting, Lighting::Ground(_)));
            let extra = if terrain { pages.min(edits) } else { 0 };
            let resident = (0..snapshot.tile_count())
                .filter(|&i| snapshot.tile(i).is_some_and(|t| t.demand >= Demand::Halo))
                .count()
                .checked_add(extra)
                .ok_or(Error::Capacity)?;
            let held = s.held;
            let scratch = pages.min(resident) as u64;
            let grids = resident as u64 * (CELLS as u64 * 3 + 1024 + CELLS as u64 / 8)
                + scratch * (CELLS as u64 * 10 + 1024);
            let scratch_bytes = PAGE_RECORDS
                * (size_of::<Quad>() + if terrain { 4 * size_of::<[u8; 4]>() } else { 0 });
            let bytes = grids
                .saturating_add(scratch_bytes as u64)
                .saturating_add(extra as u64 * (CELLS as u64 * 6))
                .saturating_add(steps as u64 * size_of::<(Cell, u16)>() as u64);
            let available = (Limits::default().bytes as u64)
                .saturating_sub(held as u64)
                .saturating_sub(core::arch::wasm32::memory_size(0) as u64 * 65536);
            let budget = Budget {
                resident,
                pages,
                records: available.checked_sub(bytes).ok_or(Error::Capacity)? as usize
                    / size_of::<Quad>(),
                edits,
                steps,
            };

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
            let view = Projection::subscribe(snapshot, budget)?;
            s.field_changes.extend(0..view.tile_count());
            for tile in 0..view.tile_count() {
                if view.geometry(tile).is_some_and(|(_, q, _)| !q.is_empty()) {
                    s.uploads.push(Dirty {
                        tile,
                        geometry: true,
                    });
                }
            }
            for &a in &s.anchors {
                s.visibility.push((a.id, snapshot.anchored(a)?));
            }
            s.projection = Some(Box::new(view));
        }
        s.output[15] = s.projection.as_ref().unwrap().resident() as f64;
        Ok(s.uploads.len())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn page(slot: usize) -> i32 {
    run(|s| {
        let w = s.projection.as_ref().ok_or(Error::Unavailable)?;
        let &Dirty { tile: i, geometry } = s.uploads.get(slot).ok_or(Error::Coordinate)?;
        s.summary.clear();
        let Some((b, quads, ends)) = w.geometry(i) else {
            s.summary.resize(16, 0);
            s.summary[0] = i as u32;
            s.summary[13] = 1;
            return Ok(s.summary.as_ptr() as usize);
        };
        let tile = w.tile(i).ok_or(Error::Unavailable)?;
        let shade = match tile.lighting {
            Lighting::Ground(_) => {
                s.terrain.resize(4 * quads.len(), [0; 4]);
                let faces = b.palette().faces();
                ground_vertices(&mut s.terrain, quads, faces, |at, face| w.corner(i, at, face))?
                    .as_flattened()
            }
            Lighting::Structure { .. } => {
                w.shade(i, &mut s.shade)?;
                s.shade.as_flattened_mut()[12 * CELLS + 729] = s.floors[i];
                s.shade.as_flattened()
            }
            Lighting::Unlit => &[],
        };

        let p = b.palette();
        s.faces.clear();
        if geometry {
            s.faces
                .extend(p.faces().iter().map(|f| [f.material, f.uv, f.rule]));
        }
        let [x, y, z] = tile.key;
        s.summary.extend([
            i as u32,
            if geometry { quads.as_ptr() as u32 } else { 0 },
            if geometry { quads.len() as u32 } else { 0 },
            p.fractions().as_ptr() as u32,
            p.fractions().len() as u32,
            s.faces.as_ptr() as u32,
            s.faces.len() as u32,
            w.light_page(i).unwrap().as_ptr() as u32,
            shade.as_ptr() as u32,
            shade.len() as u32,
            x as u32,
            y as u32,
            z as u32,
            u32::from(geometry && b.occupancy().iter().all(|&v| v == 0)),
            ends.as_ptr() as u32,
            w.quad_capacity() as u32,
        ]);
        Ok(s.summary.as_ptr() as usize)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn anchor(index: usize) -> i32 {
    run(|s| {
        Ok(s.visibility
            .get(index)
            .map_or(0, |&(id, on)| ((id as usize + 1) << 1) | usize::from(on)))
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
        Ok(required as usize | (usize::from(!visible) << 16))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn begin() {
    STATE.with_borrow_mut(|s| {
        s.view = None;
        s.edits.clear();
        s.delta.clear();
        s.cues.clear();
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
pub extern "C" fn cue(index: usize) -> i32 {
    run(|s| {
        let cell = s.edits.get(index).ok_or(Error::Coordinate)?.cell;
        s.cues.push(CueRef {
            cell,
            index: s.cues.len(),
        });
        Ok(0)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn apply(revision: f64, cut: f64, cancelled: bool) -> i32 {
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
        let commit = if cut < 0. {
            w.commit(cmd, &s.edits, &s.cues, &s.bounds, &mut || cancelled)?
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
                &mut || cancelled,
            )?
        };

        let count = commit.diff.cells.len();
        *w = commit.snapshot;
        s.output[14] = commit.diff.cues.len() as f64;
        s.diff = Some(commit.diff);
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

#[unsafe(no_mangle)]
pub extern "C" fn coverage(w: usize, h: usize, d: usize) -> i32 {
    run(|s| {
        s.building()?;
        s.bake.coverage(&mut s.input, [w, h, d])
    })
}
