//! A mesh tag selects a packed range with geometry and its light samples.
//! Never overwrite a range referenced by the current picture.
//! Bevy owns view, shadow and depth draws.
use super::{ready::Bank, trim::DetailSet};
use ashfox_voxel_core::{Budget, CELLS, Error, Geometry, Lighting, Projection, Tile, WorldDiff};
use bevy::{
    camera::primitives::Aabb,
    mesh::MeshTag,
    render::{
        render_resource::PollType,
        renderer::{RenderDevice, RenderQueue},
    },
};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
pub(super) const GLASS: usize = 18;
const CASTERS: usize = GLASS + 1;
/// The crossed records alone, for a tile whose ground a coarser one shows.
const PLANTS: usize = CASTERS + 3;
const GROUPS: usize = PLANTS + 1;

fn material(group: usize) -> usize {
    if group == PLANTS {
        0
    } else if group >= CASTERS {
        group - CASTERS
    } else {
        group / 6
    }
}
const SHORE: usize = 17 * 17;
// Brick key and shore offset follow the group rows.
const HEADER: usize = GROUPS * 4 + 5;
/// A brick's sixteen by sixteen words of the ground shown under its plants.
const FEET: usize = 256;
const FACES: usize = HEADER + 64;
const SHELL_WORDS: usize = 6 * CELLS / 2;

#[derive(Clone, Copy, Default)]
/// Committed GPU ranges for one placed brick.
pub(super) struct Draw {
    /// Index into the arena banks, fixed for the lifetime of this tile.
    pub bank: usize,
    pub crossed: bool,
    /// Where a terrain page with plants holds its `FEET`, or zero.
    feet: u32,
    shore: u32,
    end: usize,
    address: u32,
    /// Six spans each for terrain, opaque and masked blocks, glass, then solid casters.
    pub counts: [u32; GROUPS],
    shell: Option<[Aabb; 2]>,
}
impl Draw {
    pub(super) fn bounds(&self, group: usize) -> Option<Aabb> {
        self.shell
            .as_ref()?
            .get(material(group).checked_sub(1)?)
            .copied()
    }

    pub(super) fn tag(&self, group: usize) -> MeshTag {
        MeshTag::new(self.address + 4 * group as u32)
    }
}

fn words(faces: usize, count: usize, ground: bool, crossed: bool) -> usize {
    if count == 0 {
        return 0;
    }
    let feet = if ground && crossed { FEET } else { 0 };
    FACES + faces + 2 * count + feet + if ground { 4 * count } else { SHELL_WORDS }
}

fn grows(brick: &ashfox_voxel_core::Brick) -> bool {
    let faces = brick.palette().faces();
    faces
        .iter()
        .any(|f| f.uv & 255 == ashfox_voxel_core::Face::CROSSED)
}

const TERRAIN: u32 = 1 << 16;
/// A terrain layer whose colour a plant takes at its root.
const SUPPORT: u32 = 1 << 17;

// Only opaque faces can mix arrays within a signed span. Keep a permutation
// just for that prefix so the very same order addresses the four light samples.
fn ranges((brick, quads, ends): Geometry<'_>, rows: &[u32]) -> ([u32; GLASS + 1], Vec<usize>) {
    let faces = brick.palette().faces();
    let ground = |i: usize| {
        rows[faces[(ashfox_voxel_core::quad_owner(quads, i).expect("validated voxel page")[1] >> 21)
            as usize]
            .material as usize]
            & TERRAIN
            != 0
    };
    let opaque = ends[5] as usize;
    let mut out = [0; GLASS + 1];
    out[6..].copy_from_slice(ends);
    let soil = if faces
        .iter()
        .all(|f| rows[f.material as usize] & TERRAIN == 0)
    {
        0
    } else if faces
        .iter()
        .all(|f| rows[f.material as usize] & TERRAIN != 0)
    {
        opaque
    } else {
        (0..opaque).filter(|&i| ground(i)).count()
    };
    if soil == 0 {
        return (out, Vec::new());
    }
    if soil == opaque {
        out[..6].copy_from_slice(&ends[..6]);
        out[6..12].fill(ends[5]);
        return (out, Vec::new());
    }
    let mut order = vec![0; opaque];
    let (mut a, mut b, mut start) = (0, soil, 0);
    for (dir, &end) in ends[..6].iter().enumerate() {
        for i in start..end as usize {
            let slot = if ground(i) { &mut a } else { &mut b };
            order[*slot] = i;
            *slot += 1;
        }
        start = end as usize;
        out[dir] = a as u32;
        out[dir + 6] = b as u32;
    }
    (out, order)
}

/// Variable-length native draw ranges with bounded edit staging.
struct Arena {
    writes: AtomicU64,
    upload_peak: AtomicU64,
    banks: Vec<Bank>,
    scratch: Vec<u8>,
    active: Vec<Draw>,
    initial: usize,
    next: Vec<(usize, Draw)>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<(u64, u64)>,
    resident: usize,
}

impl Arena {
    /// Pack the current meshes and reserve one edit transaction per binding.
    fn new(
        device: &RenderDevice,
        queue: &RenderQueue,
        world: &Projection,
        budget: Budget,
    ) -> Result<Self, Error> {
        let tiles = world.tile_count();
        let limits = device.limits();
        let capacity = limits
            .max_buffer_size
            .min(limits.max_storage_buffer_binding_size)
            .min(u32::MAX as u64) as usize
            / 4;
        // Pool the existing edit allowance per bank. Admission of a live
        // page depends on its actual packed length, including edge records.
        let edit = words(2048, 2 * CELLS, true, true);
        let mut active = vec![Draw::default(); tiles];
        let mut banks = Vec::new();
        let mut drawable = (0..tiles)
            .filter_map(|i| {
                let tile = world.tile(i)?;
                (tile.demand == ashfox_voxel_core::Demand::Draw).then_some((i, tile))
            })
            .peekable();
        let mut total = 0;
        while drawable.peek().is_some() || banks.is_empty() {
            let mut size = 0;
            let mut prefix = 0;
            let mut count = 0;
            while let Some(&(i, tile)) = drawable.peek() {
                let (brick, quads, _) = world.geometry(i).ok_or(Error::Unavailable)?;
                let ground = matches!(tile.lighting, Lighting::Ground(_));
                let record = words(
                    brick.palette().faces().len(),
                    quads.len(),
                    ground,
                    grows(brick),
                );
                let extra = record
                    + if ground { SHORE } else { 0 }
                    + if count < budget.pages { edit } else { 0 };
                if size + extra > capacity {
                    break;
                }
                active[i].bank = banks.len();
                if ground {
                    active[i].shore = prefix as u32;
                    prefix += SHORE;
                }
                drawable.next();
                count += 1;
                size += extra;
            }
            if count == 0 {
                if drawable.peek().is_some() {
                    return Err(Error::Capacity);
                }
                size = capacity.min(edit + SHORE);
            }
            total += count;
            banks.push(Bank::new(device, prefix..size));
        }
        Ok(Self {
            writes: AtomicU64::new(0),
            upload_peak: AtomicU64::new(0),
            banks,
            scratch: Vec::new(),
            initial: tiles,
            active,
            next: Vec::with_capacity(total),
            device: device.clone(),
            queue: queue.clone(),
            revision: None,
            resident: 0,
        })
    }

    fn write(&self, bank: usize, word: usize, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.writes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            self.queue
                .write_buffer(&self.banks[bank].buffer, word as u64 * 4, bytes);
        }
    }

    // write_buffer copies into wgpu-owned staging. The queue serializes
    // copies after earlier draws of the retired bank and before any draw
    // of the replacement. A CPU wait here also blocks on unrelated frames.
    fn flush(&self) -> Result<(), Error> {
        self.upload_peak
            .fetch_max(self.writes.swap(0, Ordering::Relaxed), Ordering::Relaxed);
        self.queue.submit([]);
        self.device
            .poll(PollType::Poll)
            .map_err(|_| Error::Unavailable)?;
        Ok(())
    }

    fn geometry(
        &mut self,
        mut draw: Draw,
        (brick, quads, ends): Geometry<'_>,
        rows: &[u32],
        record: &Tile,
        bytes: &[u8],
    ) -> Result<Draw, Error> {
        let yaw = record.placement.yaw();
        let ground = matches!(record.lighting, Lighting::Ground(_));
        let palette = brick.palette();
        let first = FACES + palette.faces().len();
        let at = draw.address as usize;
        let data = first + 2 * quads.len();
        let light = at + data;
        self.scratch.resize(4 * data, 0);
        draw.shell =
            (!ground).then(|| super::voxel_material::shell_bounds((brick, quads, ends), yaw));
        let mut put =
            |i: usize, n: u32| self.scratch[4 * i..4 * i + 4].copy_from_slice(&n.to_le_bytes());
        for (i, k) in record.key.iter().enumerate() {
            put(HEADER - 4 + i, *k as u32);
        }
        put(HEADER - 1, draw.shore);
        draw.feet = 0;
        if ground && grows(brick) {
            // After the light words, and zero until the tile is shown or hidden.
            draw.feet = (at + FACES + palette.faces().len() + 6 * quads.len()) as u32;
        }
        put(HEADER - 5, draw.feet);
        put(HEADER, 0);
        for (i, f) in palette.fractions().iter().enumerate() {
            put(HEADER + 1 + i, f.to_bits())
        }
        draw.crossed = false;
        let crossed = |uv: u32| uv & 255 == ashfox_voxel_core::Face::CROSSED;
        for (i, f) in palette.faces().iter().enumerate() {
            let material = *rows.get(f.material as usize).ok_or(Error::Palette)?;
            if crossed(f.uv) {
                draw.crossed = true;
            } else if !matches!(f.uv, 0 | 1 | 128) {
                return Err(Error::Palette);
            }
            let surface = if f.rule > 1 {
                (f.rule - 2) | (1 << 30)
            } else {
                material & 255
            };
            let support = (f.uv >> 8)
                .checked_sub(1)
                .and_then(|m| rows.get(m as usize))
                .filter(|&&row| row & SUPPORT != 0)
                .map_or(0, |&row| (row & 255) + 1);
            put(
                FACES + i,
                surface | f.uv << 31 | (f.uv & 192) << 8 | support << 16,
            );
        }
        // Crossed records end the terrain span. Shadows leave them out.
        let plants = quads[..ends[5] as usize]
            .iter()
            .position(|q| q[0] >> 30 != 3 && crossed(palette.faces()[(q[1] >> 21) as usize].uv))
            .map_or(0, |first| ends[5] - first as u32);
        let (mut ends, order) = ranges((brick, quads, ends), rows);
        if draw.crossed {
            // The two diagonals have no rejecting axis. Submit the contiguous terrain once.
            let count = ends[5];
            ends[..6].fill(count);
        }
        draw.counts = std::array::from_fn(|g| {
            // Shadow cascades use the entire contiguous material, never a camera subset.
            let (first_span, last_span) = if g == PLANTS {
                (5, 5)
            } else if g >= CASTERS {
                let base = material(g) * 6;
                (base, base + 5)
            } else {
                (g, g)
            };
            let start = if g == PLANTS {
                ends[5] - plants
            } else if first_span == 0 {
                0
            } else {
                ends[first_span - 1]
            };
            let shaded = if g == CASTERS { plants } else { 0 };
            let count = ends[last_span] - start - shaded;
            let samples = light as u32 + if ground { 4 * start } else { 0 };
            put(4 * g, count);
            put(4 * g + 1, (at + first) as u32 + 2 * start);
            put(4 * g + 2, (at + HEADER) as u32);
            put(4 * g + 3, samples | u32::from(yaw) << 30);
            count
        });
        for (i, q) in quads.iter().enumerate() {
            let [lo, hi] = order.get(i).map_or(*q, |&source| quads[source]);
            put(first + i * 2, lo);
            put(first + i * 2 + 1, hi);
        }
        self.write(draw.bank, at, &self.scratch);
        if draw.feet != 0 {
            self.write(draw.bank, draw.feet as usize, &[0; 4 * FEET]);
        }
        if ground && !order.is_empty() {
            self.scratch.clear();
            for q in order {
                self.scratch.extend_from_slice(&bytes[q * 16..q * 16 + 16]);
            }
            self.write(draw.bank, light, &self.scratch);
            self.write(
                draw.bank,
                light + self.scratch.len() / 4,
                &bytes[self.scratch.len()..],
            );
        } else {
            self.write(draw.bank, light, bytes);
        }
        Ok(draw)
    }

    fn exchange(&mut self) {
        let mut fence = None;
        for &(i, draw) in &self.next {
            if i >= self.active.len() {
                self.active.resize(i + 1, Draw::default());
            }
            let old = std::mem::replace(&mut self.active[i], draw);
            if old.end > 0 {
                let done = fence.get_or_insert_with(|| Arc::new(AtomicBool::new(false)));
                self.banks[old.bank].retire(done.clone(), old.address as usize..old.end);
            }
        }
        if let Some(done) = fence {
            self.queue
                .on_submitted_work_done(move || done.store(true, Ordering::Release));
        }
        for bank in &mut self.banks {
            bank.commit();
        }
    }
}

use super::voxel_material::{Buckets, ShellCasters, Surface};
use crate::regional::{
    AshfoxRegionalState,
    voxels::{BUDGET, Resident},
    world::{CoverFailure, OpenWorld},
};
use ashfox_bevy_foundation::regional::TileKey;
use bevy::prelude::{
    Commands, DetectChangesMut, Entity, MeshMaterial3d, Mut, Visibility, World as Ecs,
};
use std::collections::HashMap;

pub(crate) struct Picture {
    retired: Arc<AtomicBool>,
    arena: Arena,
    buckets: Buckets,
    casters: HashMap<usize, ShellCasters>,
    materials: Vec<u32>,
    surfaces: Vec<Surface>,
    owners: Vec<Option<TileKey>>,
    detached: std::collections::BTreeSet<u64>,
    shadow_only: Arc<std::collections::BTreeSet<[i32; 3]>>,
    side: i32,
    draws: Vec<[Option<Entity>; GROUPS]>,
    pub(super) details: Vec<DetailSet>,
    pub(super) retained: super::trim::Retained,
    bindings: super::trim::Bindings,
}

type Tiles = std::collections::HashMap<TileKey, crate::regional::tile::RegionalTile>;

fn parent_of(key: TileKey) -> TileKey {
    TileKey::new(1, key.x.div_euclid(2), key.z.div_euclid(2))
}

/// The table a shown level-one tile holds for the finest tile under it. Plants are gone before
/// a coarser level shows their ground.
fn shown_feet(
    key: TileKey,
    stream: &crate::regional::RegionalStream,
    tiles: &Tiles,
) -> Option<Arc<[u32]>> {
    let parent = parent_of(key);
    stream.is_shown(parent).then_some(())?;
    let child = (key.x.rem_euclid(2) + 2 * key.z.rem_euclid(2)) as usize;
    tiles.get(&parent)?.feet[child].clone()
}

pub(super) fn terrain_owner(tile: &Tile, side: i32) -> TileKey {
    TileKey::new(
        0,
        tile.key[0].div_euclid(side),
        tile.key[2].div_euclid(side),
    )
}

impl Picture {
    pub(crate) fn usage(&self) -> (u64, u64, usize) {
        (
            self.arena.banks.iter().map(|b| b.buffer.size()).sum(),
            self.arena.upload_peak.load(Ordering::Relaxed),
            self.arena.resident,
        )
    }

    fn upload(
        ecs: &mut Ecs,
        open: &OpenWorld,
        live: &Resident,
        cover: &crate::regional::voxels::Cover,
        world: &Projection,
    ) -> Result<Self, Error> {
        let linked = live.borrow_linked();
        let snapshot = live.snapshot();
        let materials: Vec<_> = linked
            .data
            .materials
            .iter()
            .enumerate()
            .map(|(i, m)| match m.layer {
                Some(layer) if i >= linked.block_materials => {
                    let support = open
                        .index
                        .header
                        .arrays
                        .terrain
                        .layers
                        .get(usize::from(layer))
                        .is_some_and(|l| l.plant_bounds.is_none() && l.family.foliage);
                    Ok(TERRAIN | u32::from(layer) | if support { SUPPORT } else { 0 })
                }
                Some(layer) if open.picture.arrays.is_some() => Ok(u32::from(layer)),
                None if m.tint.is_some() => Ok(0),
                _ => Err(Error::Palette),
            })
            .collect::<Result<_, _>>()?;
        let arena = Arena::new(ecs.resource(), ecs.resource(), world, BUDGET)?;
        let mut details = Vec::with_capacity(linked.owners.len());
        for (&id, (_, _, section)) in &linked.owners {
            details.push(DetailSet::bind(
                &arena.device,
                &snapshot,
                &linked.data.sections[*section],
                id,
            )?);
        }

        let mut declared = HashMap::new();
        for (&id, (_, name, _)) in &linked.owners {
            let Some((at, _)) = cover.parts.get(name) else {
                continue;
            };
            let design = &open.index.header.archetypes[*at];
            for (source, light) in design.lights.iter().enumerate() {
                for member in &light.members {
                    if design.targets[member.target].exclude.is_empty() {
                        continue;
                    }
                    let Some(at) = super::lamps::member_cell(&member.id) else {
                        continue;
                    };
                    let Ok(base) = snapshot.base(ashfox_voxel_core::Cell(id, at)) else {
                        continue;
                    };
                    if base == 0 {
                        continue;
                    }
                    let brick = (id, at.map(|k| k.div_euclid(16)));
                    let shell = declared.entry(brick).or_insert_with(|| ShellCasters {
                        instance: ashfox_bevy_look::impact_lights::LightInstance::Placement(
                            open.base.generation,
                            name.as_str().into(),
                        ),
                        cells: Vec::new(),
                        groups: Default::default(),
                    });
                    shell
                        .cells
                        .push((ashfox_voxel_core::Cell(id, at), base, source));
                }
            }
        }
        let mut casters = HashMap::new();
        for i in 0..world.tile_count() {
            if let Some(t) = world.tile(i)
                && let Some(mut shell) = declared.remove(&(t.placement.id, t.key))
                && let Some(page) = world.geometry(i)
            {
                shell.groups = shell.rebuild(&mut ecs.resource_mut(), page, &snapshot);
                casters.insert(i, shell);
            }
        }
        let surfaces = Surface::bind(ecs, &open.picture, &arena.banks)?;
        let side = open.index.header.tile_blocks as i32 / 16;
        let owners = (0..world.tile_count())
            .map(|i| {
                world.tile(i).map(|t| {
                    if t.placement.id == 0 {
                        terrain_owner(t, side)
                    } else {
                        linked.owners[&t.placement.id].0
                    }
                })
            })
            .collect();
        Ok(Self {
            side,
            retired: Arc::new(AtomicBool::new(true)),
            arena,
            buckets: Buckets::default(),
            casters,
            materials,
            surfaces,
            owners,
            detached: Default::default(),
            shadow_only: cover.shadow_only.clone(),
            details,
            retained: HashMap::new(),
            bindings: super::trim::Bindings::new(ecs),
            draws: vec![[None; GROUPS]; world.tile_count()],
        })
    }

    fn stage(&mut self, world: &Projection, pages: &LitPages, limit: u64) -> Result<bool, Error> {
        let arena = &mut self.arena;
        if arena.next.is_empty() {
            for detail in &mut self.details {
                detail.reset();
            }
            for bank in &mut arena.banks {
                bank.reset();
            }
        }
        let mut spent = 0;
        for (i, bytes) in &pages[arena.next.len()..] {
            let i = *i;
            let old = arena.active.get(i).copied().unwrap_or_default();
            let mut draw = Draw {
                bank: old.bank,
                shore: old.shore,
                ..Default::default()
            };
            if let Some(tile) = world.tile(i) {
                let page = world.geometry(i).ok_or(Error::Unavailable)?;
                let size = words(
                    page.0.palette().faces().len(),
                    page.1.len(),
                    matches!(tile.lighting, Lighting::Ground(_)),
                    grows(page.0),
                );
                let cost = 4 * size as u64;
                if spent > 0 && cost > limit.saturating_sub(spent) {
                    return Ok(false);
                }
                spent += cost;
                if size != 0 {
                    let extra = if i >= arena.initial { SHORE } else { 0 };
                    let at = arena.banks[draw.bank].take(size + extra)?;
                    draw.address = at as u32;
                    draw.end = at + size + extra;
                    if extra != 0 {
                        draw.shore = (at + size) as u32;
                        arena.write(draw.bank, at + size, &[0; SHORE * 4]);
                    }
                    draw = arena.geometry(draw, page, &self.materials, tile, bytes)?;
                    if !bytes.is_empty()
                        && tile.placement.id != 0
                        && let Some(index) = DetailSet::index(&self.details, tile.placement.id)
                    {
                        self.details[index].sample(tile.key, bytes, arena.revision.is_none());
                    }
                }
            }
            arena.next.push((i, draw));
        }
        Ok(true)
    }

    fn publish(&mut self, view: &Projection, diff: Option<&WorldDiff>) -> Result<(), Error> {
        for detail in &mut self.details {
            if let Some(diff) = diff {
                detail.stage(&self.arena.queue, diff);
            } else {
                detail.initialize(&self.arena.queue);
            }
        }
        self.arena.flush()?;
        self.arena.exchange();
        let committed = view.revision();
        self.arena.revision = Some((committed.generation, committed.revision));
        self.arena.resident = view.resident();
        Ok(())
    }

    fn show(
        &mut self,
        ecs: &mut Ecs,
        tile: &Tile,
        i: usize,
        meters: f64,
        shown: bool,
        feet: Option<&[u32]>,
    ) -> Result<(), Error> {
        let shown = shown && !self.detached.contains(&tile.placement.id);
        let draw = self.arena.active[i];
        if tile.demand != ashfox_voxel_core::Demand::Draw {
            return Ok(());
        }
        let lift = self.stand(tile, draw, if shown { None } else { feet });
        let surface = &self.surfaces[draw.bank];

        let first = if tile.placement.id == 0 && self.shadow_only.contains(&tile.key) {
            CASTERS
        } else {
            0
        };
        let casting = self.shadow_only.contains(&tile.key);
        for (group, entity) in self.draws[i].iter_mut().enumerate().skip(first) {
            // The ground and its plants as one, or the plants of a ground not shown.
            let shown = if group == PLANTS {
                !shown && !casting
            } else {
                shown
            };
            let split = (group > CASTERS && group < PLANTS)
                .then(|| self.casters.get(&i))
                .flatten()
                .filter(|s| !s.groups[group - CASTERS - 1].is_empty());
            if let Some(id) = *entity {
                if split.is_some() {
                    ecs.get_mut::<Visibility>(id).unwrap().set_if_neq(if shown {
                        Visibility::Inherited
                    } else {
                        Visibility::Hidden
                    });
                    continue;
                }
                if material(group) == 0 {
                    // Ground casters have no plants, so they keep the plain surface.
                    ecs.get_mut::<MeshMaterial3d<super::voxel_material::Ground>>(id)
                        .unwrap()
                        .set_if_neq(MeshMaterial3d(
                            surface.terrain[usize::from(draw.crossed && group != CASTERS)].clone(),
                        ));
                }
                self.buckets.update(ecs, id, draw, group, shown);
            } else if shown && draw.counts[group] > 0 {
                let b = &mut self.buckets;
                let corners = usize::from(matches!(tile.lighting, Lighting::Ground(_)));
                *entity = Some(if material(group) == 0 {
                    b.spawn(
                        ecs,
                        surface.terrain[usize::from(draw.crossed && group != CASTERS)].clone(),
                        tile,
                        draw,
                        group,
                        meters,
                    )?
                } else if group == GLASS {
                    b.spawn(
                        ecs,
                        surface.glass[corners].clone(),
                        tile,
                        draw,
                        group,
                        meters,
                    )?
                } else {
                    b.spawn(
                        ecs,
                        surface.solids[corners][material(group) - 1].clone(),
                        tile,
                        draw,
                        group,
                        meters,
                    )?
                });
                if let Some(shell) = split {
                    let slot = group - CASTERS - 1;
                    shell.bind(
                        ecs,
                        entity.unwrap(),
                        slot,
                        surface.solids[corners][slot].clone(),
                        draw,
                        group,
                    );
                }
            }
        }
        if let Some(id) = self.draws[i][PLANTS].filter(|_| draw.feet != 0) {
            ecs.get_mut::<Aabb>(id)
                .unwrap()
                .set_if_neq(Aabb::from_min_max(
                    bevy::math::Vec3::new(0., lift[0], 0.),
                    bevy::math::Vec3::new(16., 16. + lift[1], 16.),
                ));
        }
        Ok(())
    }

    /// Gives the brick its part of the table of the ground shown under it, and answers how far
    /// that moves a plant, in blocks down and up.
    fn stand(&self, tile: &Tile, draw: Draw, feet: Option<&[u32]>) -> [f32; 2] {
        if draw.feet == 0 {
            return [0.; 2];
        }
        let columns = self.side as usize * 16;
        let [x, z] = [tile.key[0], tile.key[2]].map(|n| n.rem_euclid(self.side) as usize * 16);
        let mut bytes = [0; 4 * FEET];
        let mut lift = [0f32; 2];
        if let Some(table) = feet {
            for (i, out) in bytes.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                let word = table[(z + i / 16) * columns + x + i % 16];
                let moved = f32::from((word >> 16) as i16 - ((word as i16 + 1) & !1)) * 0.5;
                lift = [lift[0].min(moved), lift[1].max(moved)];
                *out = word.to_le_bytes();
            }
        }
        if lift != [0.; 2] {}
        self.arena.write(draw.bank, draw.feet as usize, &bytes);
        lift
    }
    pub(crate) fn close(self, commands: &mut Commands) {
        for id in self.draws.into_iter().flatten().flatten() {
            commands.entity(id).try_despawn();
        }
    }

    fn activate(
        &mut self,
        ecs: &mut Ecs,
        view: &Projection,
        snapshot: &ashfox_voxel_core::Snapshot,
        diff: &WorldDiff,
        meters: f64,
        stream: &crate::regional::RegionalStream,
        tiles: &Tiles,
    ) -> Result<(), Error> {
        // Bevy owns device loss and recovery. Never submit to the old
        // generation after the renderer removes or replaces its device.
        if ecs
            .get_resource::<RenderDevice>()
            .is_none_or(|d| d.wgpu_device() != self.arena.device.wgpu_device())
        {
            return Err(Error::Unavailable);
        }
        let generation = view.revision().generation;
        let mut changed = Vec::new();
        for &(i, _) in &self.arena.next {
            if let Some(shell) = self.casters.get(&i) {
                let page = view.geometry(i).ok_or(Error::Unavailable)?;
                changed.push((i, shell.rebuild(&mut ecs.resource_mut(), page, snapshot)));
            }
        }
        self.publish(view, Some(diff))?;
        for (i, groups) in changed {
            self.casters.get_mut(&i).unwrap().groups = groups;
            for entity in &mut self.draws[i][CASTERS + 1..] {
                if let Some(id) = entity.take() {
                    ecs.despawn(id);
                }
            }
        }
        for detail in &mut self.details {
            if let Some(slot) = detail.commit() {
                self.bindings
                    .select(ecs, generation, detail.placement, slot);
            }
        }
        self.owners.resize(self.arena.active.len(), None);
        self.draws.resize(self.arena.active.len(), [None; GROUPS]);
        for at in 0..self.arena.next.len() {
            let i = self.arena.next[at].0;
            let tile = view.tile(i);
            if tile.is_some_and(|t| t.demand != ashfox_voxel_core::Demand::Draw) {
                continue;
            }
            if tile.is_none_or(|t| t.placement.id == 0) {
                self.owners[i] = tile.map(|t| terrain_owner(t, self.side));
                if self.arena.active[i].end == 0 {
                    for id in std::mem::take(&mut self.draws[i]).into_iter().flatten() {
                        ecs.despawn(id);
                    }
                    continue;
                }
            }
            let tile = tile.expect("an allocated draw has a tile");
            let feet = self.owners[i].and_then(|k| shown_feet(k, stream, tiles));
            self.show(
                ecs,
                tile,
                i,
                meters,
                if tile.placement.id == 0 {
                    self.owners[i].is_some_and(|k| stream.is_shown(k))
                } else {
                    stream.shown().next().is_some()
                },
                feet.as_deref(),
            )
            .expect("validated brick origin");
        }
        self.arena.next.clear();
        Ok(())
    }

    fn draw(
        &mut self,
        ecs: &mut Ecs,
        snapshot: &crate::regional::voxels::Published,
        stream: &crate::regional::RegionalStream,
        tiles: &Tiles,
        meters: f64,
        step: Option<&crate::regional::RegionalStep>,
    ) -> Result<(), Error> {
        if self.detached != snapshot.detached {
            self.detached.clone_from(&snapshot.detached);
        } else if step.is_some_and(|s| s.show.is_empty() && s.hide.is_empty()) {
            return Ok(());
        }
        for i in 0..self.owners.len() {
            let (Some(key), Some(tile)) = (self.owners[i], snapshot.tile(i)) else {
                continue;
            };
            let shown = if tile.placement.id == 0 {
                let parent = parent_of(key);
                if step.is_some_and(|s| {
                    !s.show.contains(&key) && !s.hide.contains(&key) && !s.show.contains(&parent)
                }) {
                    continue;
                }
                stream.is_shown(key)
            } else {
                stream.shown().next().is_some()
            };
            let feet = shown_feet(key, stream, tiles);
            self.show(ecs, tile, i, meters, shown, feet.as_deref())?;
        }
        Ok(())
    }

    fn despawn(self, ecs: &mut Ecs) {
        for id in self.draws.into_iter().flatten().flatten() {
            ecs.despawn(id);
        }
    }

    pub(crate) fn current(&self, open: &OpenWorld) -> bool {
        self.arena.revision == Some((open.base.generation, open.base.revision))
    }
}

type LitPages = Vec<(usize, Vec<u8>)>;
type ProjectionTask = bevy::tasks::Task<(Result<LitPages, Error>, Option<WorldDiff>)>;
struct Flight {
    live: Arc<Resident>,
    revision: u64,
    diff: Option<WorldDiff>,
    task: Option<ProjectionTask>,
    pages: LitPages,
    cold: Option<Picture>,
}

#[derive(Default)]
pub(crate) struct Subscriber {
    flight: Option<Flight>,
    superseded: bool,
}
impl Subscriber {
    pub(crate) fn edit(&mut self, live: Arc<Resident>, mut diff: WorldDiff) {
        if self.flight.is_some() {
            self.superseded = true;
        } else {
            diff.cues.clear();
            self.start(live, diff.result, Some(diff));
        }
    }
    pub(crate) fn staging(&self) -> u64 {
        self.flight
            .as_ref()
            .map_or(0, |f| f.pages.iter().map(|(_, p)| p.len() as u64).sum())
    }
    fn start(&mut self, live: Arc<Resident>, revision: u64, diff: Option<WorldDiff>) {
        let target = live.clone();
        let task = bevy::tasks::AsyncComputeTaskPool::get().spawn(async move {
            let result = target.project(revision, diff.as_ref());
            (result, diff)
        });
        self.flight = Some(Flight {
            live,
            revision,
            diff: None,
            task: Some(task),
            pages: Vec::new(),
            cold: None,
        });
    }
    fn ready(&mut self, live: &Arc<Resident>, revision: u64) -> Result<bool, Error> {
        use bevy::tasks::{block_on, poll_once};
        if let Some(job) = &mut self.flight {
            let current = Arc::ptr_eq(&job.live, live) && job.revision == revision;
            if let Some(task) = &mut job.task {
                let Some((result, diff)) = block_on(poll_once(task)) else {
                    return Ok(false);
                };
                job.task = None;
                if current {
                    job.pages = result?;
                    job.diff = diff;
                }
            }
            if current {
                return Ok(true);
            }
        }
        // A superseded job advanced the CPU subscriber but not the draw.
        self.superseded = false;
        self.start(live.clone(), revision, None);
        Ok(false)
    }
}
enum Activation {
    Waiting,
    Edited,
    Replace(Box<Picture>),
}

fn advance_projection(
    ecs: &mut Ecs,
    open: &mut OpenWorld,
    live: &Arc<Resident>,
    cover: &crate::regional::voxels::Cover,
) -> Result<Activation, Error> {
    let mut subscriber = std::mem::take(&mut open.picture.projection);
    let revision = open.base.revision;
    let result = (|| {
        if !subscriber.ready(live, revision)? {
            return Ok(Activation::Waiting);
        }
        let job = subscriber.flight.as_mut().unwrap();
        live.with(|r| {
            let lock = r
                .state
                .projection
                .try_lock()
                .map_err(|_| Error::Unavailable)?;
            let view = lock.as_ref().ok_or(Error::Unavailable)?;
            if view.revision() != live.snapshot().revision() {
                return Err(Error::Stale);
            }
            let config = ecs.resource::<crate::regional::AshfoxRegionalConfig>();
            let limit = if config.still {
                u64::MAX
            } else {
                config.budget.upload_bytes
            };
            let picture = if job.diff.is_some() {
                open.picture.pages.as_mut().ok_or(Error::Stale)?
            } else {
                if job.cold.is_none() {
                    job.cold = Some(Picture::upload(ecs, open, live, cover, view)?)
                }
                job.cold.as_mut().unwrap()
            };
            if !picture.stage(view, &job.pages, limit)? {
                return Ok(Activation::Waiting);
            }
            if let Some(diff) = &job.diff {
                picture.activate(
                    ecs,
                    view,
                    &live.snapshot(),
                    diff,
                    open.index.header.block_meters,
                    &open.stream,
                    &open.tiles,
                )?;
                return Ok(Activation::Edited);
            }
            picture.publish(view, None)?;
            picture.arena.next.clear();
            if let Err(why) = picture.draw(
                ecs,
                &live.snapshot(),
                &open.stream,
                &open.tiles,
                open.index.header.block_meters,
                None,
            ) {
                job.cold.take().unwrap().despawn(ecs);
                return Err(why);
            }
            Ok(Activation::Replace(Box::new(job.cold.take().unwrap())))
        })
    })();
    if matches!(result, Ok(Activation::Waiting)) {
        open.picture.projection = subscriber
    }
    result
}

pub(super) fn sync(ecs: &mut Ecs) {
    ecs.resource_scope(|ecs, mut state: Mut<AshfoxRegionalState>| {
        let state = &mut *state;
        for open in state.open.iter_mut().chain(&mut state.next) {
            let Some(live) = open.voxels.clone() else {
                continue;
            };
            if !open.picture.voxel_ready {
                continue;
            }
            let mut swapped = false;
            if let Some((cover, _)) = &open.incoming
                && !open.picture.models.ready_for(cover)
            {
                continue;
            }
            if let Some((cover, candidate)) = open.incoming.take() {
                let revision = candidate.snapshot().revision();
                let interests = open.interests.clone();
                let book = interests.lock().unwrap();
                if book.epoch != cover.epoch
                    || revision.generation != open.base.generation
                    || revision.revision != open.base.revision
                    || revision.digest != open.base.base_digest
                {
                    continue;
                }
                // wgpu owns submitted buffers until completion. Keep at most one
                // retired bank in flight.
                if open
                    .picture
                    .pages
                    .as_ref()
                    .is_some_and(|p| !p.retired.load(Ordering::Acquire))
                {
                    open.incoming = Some((cover, candidate));
                    continue;
                }
                let mut next = match advance_projection(ecs, open, &candidate, &cover) {
                    Ok(Activation::Replace(next)) => *next,
                    Ok(_) => {
                        open.incoming = Some((cover, candidate));
                        continue;
                    }
                    Err(why) => {
                        drop(book);
                        open.reject(Some(cover), CoverFailure::voxel("voxel pages", why));
                        continue;
                    }
                };
                if let Err(why) =
                    open.picture
                        .models
                        .publish(ecs, &candidate, &mut next, &open.index.header)
                {
                    next.despawn(ecs);
                    drop(book);
                    open.reject(Some(cover), CoverFailure::voxel("fragment binding", why));
                    continue;
                }
                if let Some(old) = open.picture.pages.take() {
                    let done = next.retired.clone();
                    done.store(false, Ordering::Release);
                    old.arena
                        .queue
                        .on_submitted_work_done(move || done.store(true, Ordering::Release));
                    old.despawn(ecs);
                }
                open.picture.pages = Some(next);
                live.live.store(candidate);
                open.cover = Some(cover);
                swapped = true;
            }
            let live = live.live.load();
            let snapshot = live.snapshot();
            if open.failure.is_some() {
                continue;
            }
            if open
                .picture
                .pages
                .as_ref()
                .is_none_or(|pages| !pages.current(open))
            {
                let Some(cover) = open.cover.clone() else {
                    continue;
                };
                // Reuse the cover transition for a revision gap. The fragments
                // must bind the replacement arena before either becomes visible.
                if open.picture.pages.is_some()
                    && (open.picture.projection.superseded
                        || open.picture.projection.flight.is_none())
                {
                    open.picture.models.prepared = None;
                    open.incoming = Some((cover, Arc::clone(&live)));
                    continue;
                }
                match advance_projection(ecs, open, &live, &cover) {
                    Ok(Activation::Waiting) => continue,
                    Ok(Activation::Edited) => {}
                    Ok(Activation::Replace(picture)) => {
                        open.picture.pages = Some(*picture);
                        swapped = true;
                    }
                    Err(Error::Capacity) if open.picture.pages.is_some() => {
                        // The transaction reserve filled. Rebuild with the full
                        // cover budget on the next tick.
                        continue;
                    }
                    Err(why) => {
                        let owner = match why {
                            Error::BrickCapacity { brick, .. } => {
                                live.borrow_linked().owners.get(&brick.0).map_or_else(
                                    || "terrain: ".to_owned(),
                                    |(key, name, _)| format!("{name} in {key:?}: "),
                                )
                            }
                            _ => String::new(),
                        };
                        open.failure = Some(format!("voxel pages: {owner}{why:?}"));
                        continue;
                    }
                }
            }
            let pages = open.picture.pages.as_mut().unwrap();
            if !swapped
                && open
                    .cover
                    .as_ref()
                    .is_some_and(|c| open.picture.models.ready_for(c))
                && let Err(why) = open
                    .picture
                    .models
                    .publish(ecs, &live, pages, &open.index.header)
            {
                open.failure = Some(format!("fragment binding: {why:?}"));
                continue;
            }
            let keys: Vec<_> = if swapped {
                open.tiles.keys().copied().collect()
            } else {
                open.step.upload.clone()
            };
            for key in &keys {
                let Some(mesh) = open.tiles[key]
                    .picture
                    .as_ref()
                    .filter(|m| key.level == 0 && m.water.is_some())
                else {
                    continue;
                };
                let heights = super::mesh::water_heights(mesh.water.as_ref(), mesh.scale);
                let meters = open.index.header.block_meters;
                for i in 0..snapshot.tile_count() {
                    let Some(tile) = snapshot.tile(i) else {
                        continue;
                    };
                    if pages.arena.active[i].end == 0
                        || tile.demand != ashfox_voxel_core::Demand::Draw
                        || pages.owners[i] != Some(*key)
                        || tile.placement.id != 0
                    {
                        continue;
                    }
                    let origin =
                        bevy::math::DVec3::from_array(tile.key.map(|k| f64::from(k) * 16.))
                            * meters;
                    let mut table = [[0u8; 4]; SHORE];
                    for (n, word) in table.iter_mut().enumerate() {
                        let delta = origin - mesh.origin
                            + bevy::math::DVec3::new((n % 17) as f64, 0., (n / 17) as f64) * meters;
                        let grid = (delta / mesh.scale.as_dvec3() * 32767.).round().as_ivec3();
                        if let Some(y) = heights.get(&(grid.x, grid.z)) {
                            // Low bit distinguishes a covered zero level from a dry corner.
                            let height = (f64::from(*y) * f64::from(mesh.scale.y) / 32767.
                                - delta.y)
                                / meters;
                            *word = (((height * 2.).round() as i32) << 1 | 1).to_le_bytes();
                        }
                    }
                    let draw = pages.arena.active[i];
                    pages
                        .arena
                        .write(draw.bank, draw.shore as usize, table.as_flattened());
                }
            }
            if !swapped
                && let Err(why) = pages.draw(
                    ecs,
                    &snapshot,
                    &open.stream,
                    &open.tiles,
                    open.index.header.block_meters,
                    Some(&open.step),
                )
            {
                open.failure = Some(format!("voxel draw: {why:?}"));
            }
        }
    });
}
