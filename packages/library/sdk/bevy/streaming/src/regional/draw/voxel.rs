//! A mesh tag selects a packed range with geometry and its light samples.
//! Never overwrite a range referenced by the current picture.
//! Bevy owns view, shadow and depth draws.
use super::{ready::Bank, trim::DetailSet};
use ashfox_voxel_core::{
    Budget, CELLS, Error, Face, Geometry, Lighting, PageResource, Projection, SPRIGS, Tile,
    WorldDiff, sprig_tier,
};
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
const GROUPS: usize = CASTERS + 3;

fn material(group: usize) -> usize {
    if group >= CASTERS {
        group - CASTERS
    } else {
        group / 6
    }
}
// How far the plants stand and the brick key follow the group rows.
const HEADER: usize = GROUPS * 4 + 4;
const FACES: usize = HEADER + 64;
const SHELL_WORDS: usize = 6 * CELLS / 2;

#[derive(Clone, Copy, Default)]
/// Committed GPU ranges for one placed brick.
pub(super) struct Draw {
    /// Index into the arena banks, fixed for the lifetime of this tile.
    pub bank: usize,
    pub crossed: bool,
    /// Where a terrain page with plants holds how far they stand, and the value it holds.
    kept: Option<(u32, f32)>,
    /// Plant quads of the terrain span, which its shadow caster does not draw.
    plants: u32,
    /// Sprigs turn to every eye, so they and the masked faces before them share two groups:
    /// one for every distance and one for the sprigs of a near eye.
    sprigs: bool,
    end: usize,
    address: u32,
    /// Six spans each for terrain, opaque and masked blocks, glass, then solid casters.
    pub counts: [u32; GROUPS],
    shell: Option<[Aabb; 2]>,
}
impl Draw {
    /// Quads the mesh of a group is sized for. Ground casters keep the size of the whole terrain
    /// span: Bevy draws once for each mesh, and bricks of ground alone would scatter over many.
    pub fn mesh_quads(&self, group: usize) -> u32 {
        self.counts[group] + if group == CASTERS { self.plants } else { 0 }
    }
    /// How far an eye sees all of a group at once, and nothing where the group has one side.
    pub(super) fn reach(&self, group: usize) -> Option<f32> {
        match group {
            0 if self.crossed => Some(f32::INFINITY),
            12 if self.sprigs => Some(f32::INFINITY),
            13 if self.sprigs => Some(f32::from_bits(SPRIGS[3])),
            _ => None,
        }
    }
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

fn words(faces: usize, count: usize, ground: bool) -> usize {
    if count == 0 {
        return 0;
    }
    FACES + faces + 2 * count + if ground { 4 * count } else { SHELL_WORDS }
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
    /// What each active page was written from: its packed words with every
    /// address taken as zero, then its light.
    images: Vec<Vec<u8>>,
    next: Vec<(usize, Draw, Vec<u8>)>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<(u64, u64)>,
    resident: usize,
}

impl Arena {
    /// Size banks for these meshes and reserve one edit transaction per binding.
    fn new(
        device: &RenderDevice,
        queue: &RenderQueue,
        world: &Projection,
        budget: Budget,
    ) -> Result<Self, Error> {
        let limits = device.limits();
        let capacity = limits
            .max_buffer_size
            .min(limits.max_storage_buffer_binding_size)
            .min(u32::MAX as u64) as usize
            / 4;
        // Pool the existing edit allowance per bank. Admission of a live
        // page depends on its actual packed length, including edge records.
        let edit = words(2048, 2 * CELLS, true);
        let mut banks = Vec::new();
        let mut drawable = (0..world.tile_count())
            .filter_map(|i| {
                let tile = world.tile(i)?;
                (tile.demand == ashfox_voxel_core::Demand::Draw).then_some((i, tile))
            })
            .peekable();
        while drawable.peek().is_some() || banks.is_empty() {
            // Every bank begins with the sprigs its pages refer to.
            let mut size = SPRIGS.len();
            let mut count = 0;
            while let Some(&(i, tile)) = drawable.peek() {
                let (brick, quads, _) = world.geometry(i).ok_or(Error::Unavailable)?;
                let ground = matches!(tile.lighting, Lighting::Ground(_));
                let record = words(brick.palette().faces().len(), quads.len(), ground);
                let extra = record + if count < budget.pages { edit } else { 0 };
                if size + extra > capacity {
                    break;
                }
                drawable.next();
                count += 1;
                size += extra;
            }
            if count == 0 {
                if drawable.peek().is_some() {
                    return Err(Error::Capacity);
                }
                size = capacity.min(size + edit);
            }
            let bank = Bank::new(device, SPRIGS.len()..size);
            let sprigs: Vec<_> = SPRIGS.iter().flat_map(|n| n.to_le_bytes()).collect();
            queue.write_buffer(&bank.buffer, 0, &sprigs);
            banks.push(bank);
        }
        Ok(Self {
            writes: AtomicU64::new(0),
            upload_peak: AtomicU64::new(0),
            banks,
            scratch: Vec::new(),
            active: Vec::new(),
            images: Vec::new(),
            next: Vec::new(),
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

    /// A page as it is drawn from address zero, and the bytes that hold it.
    fn pack(
        (brick, quads, ends): Geometry<'_>,
        rows: &[u32],
        record: &Tile,
        bytes: &[u8],
    ) -> Result<(Draw, Vec<u8>), Error> {
        let mut draw = Draw::default();
        let yaw = record.placement.yaw();
        let ground = matches!(record.lighting, Lighting::Ground(_));
        let palette = brick.palette();
        let first = FACES + palette.faces().len();
        let data = first + 2 * quads.len();
        let mut image = vec![0; 4 * data];
        draw.shell =
            (!ground).then(|| super::voxel_material::shell_bounds((brick, quads, ends), yaw));
        let mut put = |i: usize, n: u32| image[4 * i..4 * i + 4].copy_from_slice(&n.to_le_bytes());
        for (i, k) in record.key.iter().enumerate() {
            put(HEADER - 3 + i, *k as u32);
        }
        // Plants stand in full until their page is about to give way.
        put(HEADER - 4, 1f32.to_bits());
        put(HEADER, 0);
        for (i, f) in palette.fractions().iter().enumerate() {
            put(HEADER + 1 + i, f.to_bits())
        }
        draw.crossed = false;
        let crossed = |uv: u32| uv & 255 == Face::CROSSED;
        for (i, f) in palette.faces().iter().enumerate() {
            let material = *rows.get(f.material as usize).ok_or(Error::Palette)?;
            if crossed(f.uv) {
                draw.crossed = true;
            } else if !matches!(f.uv & !Face::BACKING, 0 | 1 | 128) {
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
                surface | f.uv << 31 | (f.uv & 224) << 8 | support << 16,
            );
        }
        // Crossed records end the terrain span. Shadows leave them out.
        let plants = quads[..ends[5] as usize]
            .iter()
            .position(|q| q[0] >> 30 != 3 && crossed(palette.faces()[(q[1] >> 21) as usize].uv))
            .map_or(0, |first| ends[5] - first as u32);
        draw.plants = plants;
        draw.kept = (ground && plants > 0).then_some(((HEADER - 4) as u32, 1.));
        let (mut ends, order) = ranges((brick, quads, ends), rows);
        if draw.crossed {
            // The two diagonals have no rejecting axis. Submit the contiguous terrain once.
            let count = ends[5];
            ends[..6].fill(count);
        }
        let tiers = quads[..ends[17] as usize].iter().rev();
        let tiers: Vec<_> = tiers.map_while(|&q| sprig_tier(q)).collect();
        let near = tiers.iter().filter(|&&t| t == 0).count() as u32;
        draw.sprigs = !tiers.is_empty();
        if draw.sprigs {
            let end = ends[17];
            ends[12..17].fill(end);
            ends[12] = end - near;
        }
        draw.counts = std::array::from_fn(|g| {
            // Shadow cascades use the entire contiguous material, never a camera subset.
            let (first_span, last_span) = if g >= CASTERS {
                let base = material(g) * 6;
                (base, base + 5)
            } else {
                (g, g)
            };
            let start = if first_span == 0 {
                0
            } else {
                ends[first_span - 1]
            };
            let shaded = match g {
                CASTERS => plants,
                // The far sprigs cast for the near ones between them.
                _ if g == CASTERS + 2 => near,
                _ => 0,
            };
            let count = ends[last_span] - start - shaded;
            let samples = data as u32 + if ground { 4 * start } else { 0 };
            put(4 * g, count);
            put(4 * g + 1, first as u32 + 2 * start);
            put(4 * g + 2, HEADER as u32);
            put(4 * g + 3, samples | u32::from(yaw) << 30);
            count
        });
        for (i, q) in quads.iter().enumerate() {
            let [lo, hi] = order.get(i).map_or(*q, |&source| quads[source]);
            put(first + i * 2, lo);
            put(first + i * 2 + 1, hi);
        }
        if ground && !order.is_empty() {
            for &q in &order {
                image.extend_from_slice(&bytes[q * 16..q * 16 + 16]);
            }
            image.extend_from_slice(&bytes[16 * order.len()..]);
        } else {
            image.extend_from_slice(bytes);
        }
        Ok((draw, image))
    }

    /// Writes a packed page into free room of one of `banks`.
    fn place(
        &mut self,
        banks: std::ops::Range<usize>,
        mut draw: Draw,
        image: &[u8],
        size: usize,
    ) -> Result<Draw, Error> {
        if size == 0 {
            return Ok(draw);
        }
        let (bank, at) = banks
            .clone()
            .find_map(|bank| Some((bank, self.banks[bank].take(size).ok()?)))
            .ok_or(Error::Capacity)?;
        draw.bank = bank;
        draw.address = at as u32;
        draw.end = at + size;
        draw.kept = draw.kept.map(|(word, kept)| (word + at as u32, kept));
        self.scratch.clear();
        self.scratch.extend_from_slice(image);
        let mut add = |i: usize, n: u32| {
            let word = &mut self.scratch[4 * i..4 * i + 4];
            let was = u32::from_le_bytes(word.try_into().expect("a word"));
            word.copy_from_slice(&(was + n).to_le_bytes());
        };
        for g in 0..GROUPS {
            for word in 1..4 {
                add(4 * g + word, at as u32);
            }
        }
        let scratch = std::mem::take(&mut self.scratch);
        self.write(bank, at, &scratch);
        self.scratch = scratch;
        Ok(draw)
    }

    /// Retires what `old` held that `new` does not, once the draws of it are done.
    fn retire(&mut self, fence: &mut Option<Arc<AtomicBool>>, old: Draw, new: Draw) {
        if old.end > 0 && (old.address, old.bank, old.end) != (new.address, new.bank, new.end) {
            let done = fence.get_or_insert_with(|| Arc::new(AtomicBool::new(false)));
            self.banks[old.bank].retire(done.clone(), old.address as usize..old.end);
        }
    }

    fn submit_retired(&mut self, fence: Option<Arc<AtomicBool>>) {
        if let Some(done) = fence {
            self.queue
                .on_submitted_work_done(move || done.store(true, Ordering::Release));
        }
        for bank in &mut self.banks {
            bank.commit();
        }
    }

    fn exchange(&mut self) {
        let mut fence = None;
        for (i, draw, image) in std::mem::take(&mut self.next) {
            if i >= self.active.len() {
                self.active.resize(i + 1, Draw::default());
                self.images.resize(i + 1, Vec::new());
            }
            let old = std::mem::replace(&mut self.active[i], draw);
            self.images[i] = image;
            self.retire(&mut fence, old, draw);
        }
        self.submit_retired(fence);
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
    /// The placement and brick of each page, by which a newer cover finds it.
    ids: Vec<Option<(u64, [i32; 3])>>,
    detached: std::collections::BTreeSet<u64>,
    shadow_only: Arc<std::collections::BTreeSet<[i32; 3]>>,
    side: i32,
    draws: Vec<[Option<Entity>; GROUPS]>,
    pub(super) details: Vec<DetailSet>,
    pub(super) retained: super::trim::Retained,
    bindings: super::trim::Bindings,
    /// Empty draws of the materials an edit can first bring to a ground page.
    warm: Vec<Entity>,
}

/// What a cover says of its pages besides their bytes.
struct Tables {
    materials: Vec<u32>,
    details: Vec<DetailSet>,
    casters: HashMap<usize, ShellCasters>,
    owners: Vec<Option<TileKey>>,
    shadow_only: Arc<std::collections::BTreeSet<[i32; 3]>>,
}

/// A page of a cover on its way: where it is drawn, and which shown page it follows.
struct Page {
    draw: Draw,
    image: Vec<u8>,
    from: Option<usize>,
}

/// A loaded cover being staged beside the shown one.
pub(super) struct Replacement {
    /// A new arena, for the first cover or one the shown arena has no room for.
    fresh: Option<Box<Picture>>,
    tables: Tables,
    pages: Vec<(usize, Page)>,
    /// The shown pages by placement and brick.
    held: HashMap<(u64, [i32; 3]), usize>,
}

fn despawn(ecs: &mut Ecs, draws: &mut [Option<Entity>]) {
    for id in draws.iter_mut().filter_map(Option::take) {
        ecs.despawn(id);
    }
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

    fn tables(
        ecs: &mut Ecs,
        open: &OpenWorld,
        live: &Resident,
        cover: &crate::regional::voxels::Cover,
        world: &Projection,
    ) -> Result<Tables, Error> {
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
        let device = ecs.resource::<RenderDevice>().clone();
        let shown = open
            .picture
            .pages
            .as_ref()
            .filter(|p| p.on(&device))
            .map_or(&[][..], |p| &p.details);
        let mut details = Vec::with_capacity(linked.owners.len());
        for (&id, (_, _, section)) in &linked.owners {
            details.push(DetailSet::bind(
                &device,
                &snapshot,
                &linked.data.sections[*section],
                id,
                DetailSet::index(shown, id).map(|i| &shown[i]),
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
        Ok(Tables {
            materials,
            details,
            casters,
            owners,
            shadow_only: cover.shadow_only.clone(),
        })
    }

    pub(super) fn on(&self, device: &RenderDevice) -> bool {
        self.arena.device.wgpu_device() == device.wgpu_device()
    }

    /// An arena with room for this cover and nothing in it.
    fn empty(ecs: &mut Ecs, open: &OpenWorld, world: &Projection) -> Result<Self, Error> {
        let arena = Arena::new(ecs.resource(), ecs.resource(), world, BUDGET)?;
        let surfaces = Surface::bind(ecs, &open.picture, &arena.banks)?;
        Ok(Self {
            side: open.index.header.tile_blocks as i32 / 16,
            retired: Arc::new(AtomicBool::new(true)),
            arena,
            buckets: Buckets::default(),
            casters: HashMap::new(),
            materials: Vec::new(),
            surfaces,
            owners: Vec::new(),
            ids: Vec::new(),
            detached: Default::default(),
            shadow_only: Default::default(),
            details: Vec::new(),
            retained: HashMap::new(),
            bindings: super::trim::Bindings::new(ecs),
            draws: Vec::new(),
            warm: Vec::new(),
        })
    }

    /// Writes what a cover holds and this arena does not, as far as the upload
    /// allowance of one frame goes. A page whose bytes it holds is taken over.
    fn take_in(
        &mut self,
        next: &mut Replacement,
        world: &Projection,
        lit: &LitPages,
        limit: u64,
    ) -> Result<bool, Error> {
        if next.pages.is_empty() {
            // An edit half staged is dropped with the room it took.
            self.arena.next.clear();
            for bank in &mut self.arena.banks {
                bank.reset();
            }
            next.held = (0..self.ids.len())
                .filter(|&j| self.arena.active[j].end > 0)
                .filter_map(|j| Some((self.ids[j]?, j)))
                .collect();
        }
        let mut spent = 0;
        for (i, bytes) in &lit[next.pages.len()..] {
            let i = *i;
            let mut page = Page {
                draw: Draw::default(),
                image: Vec::new(),
                from: None,
            };
            if let Some(tile) = world.tile(i) {
                let geometry = world.geometry(i).ok_or(Error::Unavailable)?;
                let ground = matches!(tile.lighting, Lighting::Ground(_));
                let size = words(geometry.0.palette().faces().len(), geometry.1.len(), ground);
                page.from = next.held.get(&(tile.placement.id, tile.key)).copied();
                let old = page.from.map(|j| self.arena.active[j]);
                if size != 0 {
                    let tables = &mut next.tables;
                    let (draw, image) = Arena::pack(geometry, &tables.materials, tile, bytes)?;
                    if !bytes.is_empty()
                        && tile.placement.id != 0
                        && let Some(at) = DetailSet::index(&tables.details, tile.placement.id)
                    {
                        tables.details[at].sample(tile.key, bytes, true);
                    }
                    if let Some(j) = page.from
                        && self.arena.images[j] == image
                    {
                        page.draw = self.arena.active[j];
                    } else {
                        let cost = 4 * size as u64;
                        if spent > 0 && cost > limit.saturating_sub(spent) {
                            return Ok(false);
                        }
                        spent += cost;
                        let banks = old.map_or(0..self.arena.banks.len(), |d| d.bank..d.bank + 1);
                        page.draw = self.arena.place(banks, draw, &image, size)?;
                    }
                    page.image = image;
                }
            }
            next.pages.push((i, page));
        }
        Ok(true)
    }

    /// Shows a staged cover in one step: pages it took over keep their draws,
    /// changed ones are redrawn, and what it left behind is freed after the fence.
    fn commit(
        &mut self,
        ecs: &mut Ecs,
        live: &Resident,
        next: Replacement,
        meters: f64,
        stream: &crate::regional::RegionalStream,
        shown: &[DetailSet],
    ) -> Result<(), Error> {
        let Replacement {
            mut tables, pages, ..
        } = next;
        live.with(|r| {
            let lock = r.state.projection.lock().map_err(|_| Error::Unavailable)?;
            let view = lock.as_ref().ok_or(Error::Unavailable)?;
            for detail in &mut tables.details {
                let id = detail.placement;
                let old = DetailSet::index(&self.details, id)
                    .map(|i| &self.details[i])
                    .or_else(|| DetailSet::index(shown, id).map(|i| &shown[i]));
                detail.initialize(&self.arena.queue, old);
            }
            // Nothing can refuse the cover past this write.
            self.arena.flush()?;
            let count = view.tile_count();
            let mut active =
                std::mem::replace(&mut self.arena.active, vec![Draw::default(); count]);
            let mut draws = std::mem::replace(&mut self.draws, vec![[None; GROUPS]; count]);
            let casters = std::mem::replace(&mut self.casters, tables.casters);
            self.arena.images = vec![Vec::new(); count];
            self.ids = vec![None; count];
            let mut fence = None;
            for (i, page) in pages {
                if let Some(j) = page.from {
                    let old = std::mem::take(&mut active[j]);
                    self.arena.retire(&mut fence, old, page.draw);
                    if page.draw.end > 0 && page.draw.bank == old.bank {
                        self.draws[i] = std::mem::take(&mut draws[j]);
                        if casters.contains_key(&j) {
                            despawn(ecs, &mut self.draws[i][CASTERS + 1..]);
                        }
                    }
                }
                self.arena.active[i] = page.draw;
                self.arena.images[i] = page.image;
                self.ids[i] = view.tile(i).map(|t| (t.placement.id, t.key));
            }
            for (old, mut entities) in active.into_iter().zip(draws) {
                self.arena.retire(&mut fence, old, Draw::default());
                despawn(ecs, &mut entities);
            }
            self.arena.submit_retired(fence);
            self.materials = tables.materials;
            self.details = tables.details;
            self.owners = tables.owners;
            self.shadow_only = tables.shadow_only;
            self.detached.clone_from(&live.snapshot().detached);
            let committed = view.revision();
            self.arena.revision = Some((committed.generation, committed.revision));
            for detail in &self.details {
                self.bindings
                    .select(ecs, committed.generation, detail.placement, detail.active);
            }
            self.arena.resident = view.resident();
            for i in 0..count {
                let tile = view
                    .tile(i)
                    .filter(|t| t.demand == ashfox_voxel_core::Demand::Draw);
                let Some(tile) = tile.filter(|_| self.arena.active[i].end > 0) else {
                    despawn(ecs, &mut self.draws[i]);
                    continue;
                };
                if self.casters.contains_key(&i) {
                    despawn(ecs, &mut self.draws[i][CASTERS + 1..]);
                }
                let shown = if tile.placement.id == 0 {
                    if self.shadow_only.contains(&tile.key) {
                        despawn(ecs, &mut self.draws[i][..CASTERS]);
                    }
                    self.owners[i].is_some_and(|k| stream.is_shown(k))
                } else {
                    stream.shown().next().is_some()
                };
                self.show(ecs, tile, i, meters, shown)
                    .expect("validated brick origin");
            }
            Ok(())
        })
    }

    /// The first draw of a material builds its pipelines, and on macOS and the web that
    /// holds the frame. The first cover draws these with no quads, so they are built while
    /// the world loads and not after an edit.
    fn warm(&mut self, ecs: &mut Ecs, picture: &super::spawn::WorldPicture) -> Result<(), Error> {
        // Never written, so every range it is asked for holds no quads.
        let empty = [Bank::new(&self.arena.device, 0..HEADER)];
        for ground in Surface::bind(ecs, picture, &empty)? {
            for material in ground.terrain {
                self.warm.push(self.buckets.warm(ecs, material));
            }
            let [_, blocks] = ground.solids;
            for material in blocks {
                self.warm.push(self.buckets.warm(ecs, material));
            }
            let [_, pane] = ground.glass;
            self.warm.push(self.buckets.warm(ecs, pane));
        }
        Ok(())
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
            let mut draw = Draw::default();
            let mut image = Vec::new();
            if let Some(tile) = world.tile(i) {
                let page = world.geometry(i).ok_or(Error::Unavailable)?;
                let size = words(
                    page.0.palette().faces().len(),
                    page.1.len(),
                    matches!(tile.lighting, Lighting::Ground(_)),
                );
                let cost = 4 * size as u64;
                if spent > 0 && cost > limit.saturating_sub(spent) {
                    return Ok(false);
                }
                spent += cost;
                if size != 0 {
                    let (packed, bytes_at_zero) = Arena::pack(page, &self.materials, tile, bytes)?;
                    // A drawn page stays in its bank, whose material its entities hold.
                    let banks = if old.end > 0 {
                        old.bank..old.bank + 1
                    } else {
                        0..arena.banks.len()
                    };
                    draw = arena.place(banks, packed, &bytes_at_zero, size)?;
                    image = bytes_at_zero;
                    if !bytes.is_empty()
                        && tile.placement.id != 0
                        && let Some(index) = DetailSet::index(&self.details, tile.placement.id)
                    {
                        self.details[index].sample(tile.key, bytes, false);
                    }
                }
            }
            arena.next.push((i, draw, image));
        }
        Ok(true)
    }

    fn publish(&mut self, view: &Projection, diff: &WorldDiff) -> Result<(), Error> {
        for detail in &mut self.details {
            detail.stage(&self.arena.queue, diff);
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
    ) -> Result<(), Error> {
        let shown = shown && !self.detached.contains(&tile.placement.id);
        let draw = self.arena.active[i];
        if tile.demand != ashfox_voxel_core::Demand::Draw {
            return Ok(());
        }
        let surface = &self.surfaces[draw.bank];

        let first = if tile.placement.id == 0 && self.shadow_only.contains(&tile.key) {
            CASTERS
        } else {
            0
        };
        for (group, entity) in self.draws[i].iter_mut().enumerate().skip(first) {
            let split = (group > CASTERS)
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
        Ok(())
    }

    /// Shrinks the plants of each finest page as it nears giving way to its parent.
    pub(super) fn fade(&mut self, kept: impl Fn(TileKey) -> f32) {
        for i in 0..self.arena.active.len() {
            let draw = self.arena.active[i];
            let (Some((at, held)), Some(key)) = (draw.kept, self.owners[i]) else {
                continue;
            };
            let next = kept(key);
            if next != held {
                self.arena.active[i].kept = Some((at, next));
                let word = next.to_bits().to_le_bytes();
                self.arena.write(draw.bank, at as usize, &word);
            }
        }
    }
    pub(crate) fn close(self, commands: &mut Commands) {
        let drawn = self.draws.into_iter().flatten().flatten();
        for id in drawn.chain(self.warm) {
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
        for &(i, ..) in &self.arena.next {
            if let Some(shell) = self.casters.get(&i) {
                let page = view.geometry(i).ok_or(Error::Unavailable)?;
                changed.push((i, shell.rebuild(&mut ecs.resource_mut(), page, snapshot)));
            }
        }
        let staged: Vec<usize> = self.arena.next.iter().map(|n| n.0).collect();
        self.publish(view, diff)?;
        for (i, groups) in changed {
            self.casters.get_mut(&i).unwrap().groups = groups;
            despawn(ecs, &mut self.draws[i][CASTERS + 1..]);
        }
        for detail in &mut self.details {
            if let Some(slot) = detail.commit() {
                self.bindings
                    .select(ecs, generation, detail.placement, slot);
            }
        }
        self.owners.resize(self.arena.active.len(), None);
        self.draws.resize(self.arena.active.len(), [None; GROUPS]);
        self.ids.resize(self.arena.active.len(), None);
        for i in staged {
            let tile = view.tile(i);
            self.ids[i] = tile.map(|t| (t.placement.id, t.key));
            if tile.is_some_and(|t| t.demand != ashfox_voxel_core::Demand::Draw) {
                continue;
            }
            if tile.is_none_or(|t| t.placement.id == 0) {
                self.owners[i] = tile.map(|t| terrain_owner(t, self.side));
                if self.arena.active[i].end == 0 {
                    despawn(ecs, &mut self.draws[i]);
                    continue;
                }
            }
            let tile = tile.expect("an allocated draw has a tile");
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
            )
            .expect("validated brick origin");
        }
        Ok(())
    }

    fn draw(
        &mut self,
        ecs: &mut Ecs,
        snapshot: &crate::regional::voxels::Published,
        stream: &crate::regional::RegionalStream,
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
                if step.is_some_and(|s| !s.show.contains(&key) && !s.hide.contains(&key)) {
                    continue;
                }
                stream.is_shown(key)
            } else {
                stream.shown().next().is_some()
            };
            self.show(ecs, tile, i, meters, shown)?;
        }
        Ok(())
    }

    fn despawn(self, ecs: &mut Ecs) {
        for id in self.draws.into_iter().flatten().flatten().chain(self.warm) {
            ecs.despawn(id);
        }
    }

    pub(crate) fn current(&self, open: &OpenWorld) -> bool {
        self.arena.revision == Some((open.base.generation, open.base.revision))
    }
}

type LitPages = Vec<(usize, Vec<u8>)>;
type Projected = Result<(u64, LitPages), Error>;
type ProjectionTask = bevy::tasks::Task<(Projected, Option<WorldDiff>)>;
struct Flight {
    live: Arc<Resident>,
    diff: Option<WorldDiff>,
    task: Option<ProjectionTask>,
    pages: LitPages,
    cold: Option<Replacement>,
}

/// The two commits as one: every changed cell of both, in commit order.
pub(crate) fn merge(into: &mut Option<WorldDiff>, next: WorldDiff) {
    let Some(diff) = into else {
        *into = Some(next);
        return;
    };
    diff.result = next.result;
    diff.bricks.extend(next.bricks);
    diff.cells.extend(next.cells);
    diff.restored |= next.restored;
}

#[derive(Default)]
pub(crate) struct Subscriber {
    flight: Option<Flight>,
    /// The commits the shown cover has yet to draw, behind the one in flight.
    queued: Option<WorldDiff>,
    behind: bool,
}
impl Subscriber {
    pub(crate) fn edit(&mut self, live: Arc<Resident>, mut diff: WorldDiff) {
        if self.behind {
            return;
        }
        diff.cues.clear();
        match &self.flight {
            None => self.start(live, Some(diff)),
            Some(_) => {
                merge(&mut self.queued, diff);
                if self
                    .queued
                    .as_ref()
                    .is_some_and(|d| d.cells.len() > BUDGET.edits)
                {
                    self.lag();
                }
            }
        }
    }
    /// The loaded cover cannot draw a commit, and only a newly loaded cover does.
    fn lag(&mut self) {
        *self = Self {
            behind: true,
            ..Default::default()
        };
    }
    pub(crate) fn behind(&self) -> bool {
        self.behind
    }
    fn draws(&self, live: &Arc<Resident>) -> bool {
        self.flight
            .as_ref()
            .is_some_and(|f| Arc::ptr_eq(&f.live, live))
    }
    pub(crate) fn staging(&self) -> u64 {
        self.flight
            .as_ref()
            .map_or(0, |f| f.pages.iter().map(|(_, p)| p.len() as u64).sum())
    }
    fn start(&mut self, live: Arc<Resident>, diff: Option<WorldDiff>) {
        let target = live.clone();
        let task = bevy::tasks::AsyncComputeTaskPool::get().spawn(async move {
            let result = target.project(diff.as_ref());
            (result, diff)
        });
        self.flight = Some(Flight {
            live,
            diff: None,
            task: Some(task),
            pages: Vec::new(),
            cold: None,
        });
    }
    fn ready(&mut self, live: &Arc<Resident>) -> Result<bool, Error> {
        use bevy::tasks::{block_on, poll_once};
        if !self.draws(live) {
            self.queued = None;
            self.start(live.clone(), None);
            return Ok(false);
        }
        let job = self.flight.as_mut().unwrap();
        if let Some(task) = &mut job.task {
            let Some((result, mut diff)) = block_on(poll_once(task)) else {
                return Ok(false);
            };
            job.task = None;
            match result {
                Ok((_, pages)) => job.pages = pages,
                // The root moved on before the task read it. Draw both at once.
                Err(Error::Stale) if diff.is_some() && self.queued.is_some() => {
                    merge(&mut diff, self.queued.take().unwrap());
                    self.start(live.clone(), diff);
                    return Ok(false);
                }
                // A refused edit keeps its diff, which says the loaded cover refused it.
                Err(why) => {
                    job.diff = diff;
                    return Err(why);
                }
            }
            job.diff = diff;
        }
        Ok(true)
    }
}
enum Activation {
    Waiting,
    Edited,
    Replace(Box<Replacement>),
}

type Slot = fn(&mut super::spawn::WorldPicture) -> &mut Subscriber;

fn advance_projection(
    ecs: &mut Ecs,
    open: &mut OpenWorld,
    slot: Slot,
    live: &Arc<Resident>,
    cover: &crate::regional::voxels::Cover,
) -> Result<Activation, Error> {
    let mut subscriber = std::mem::take(slot(&mut open.picture));
    let result = (|| {
        if !subscriber.ready(live)? {
            return Ok(Activation::Waiting);
        }
        let job = subscriber.flight.as_mut().unwrap();
        live.with(|r| {
            // A busy lock is not a lost page. Only a poisoned one is.
            let lock = r.state.projection.lock().map_err(|_| Error::Unavailable)?;
            let view = lock.as_ref().ok_or(Error::Unavailable)?;
            let config = ecs.resource::<crate::regional::AshfoxRegionalConfig>();
            let limit = if config.still {
                u64::MAX
            } else {
                config.budget.upload_bytes
            };
            if let Some(diff) = &job.diff {
                let picture = open.picture.pages.as_mut().ok_or(Error::Stale)?;
                if !picture.stage(view, &job.pages, limit)? {
                    return Ok(Activation::Waiting);
                }
                picture.activate(
                    ecs,
                    view,
                    &live.snapshot(),
                    diff,
                    open.index.header.block_meters,
                    &open.stream,
                )?;
                return Ok(Activation::Edited);
            }
            if job.cold.is_none() {
                let tables = Picture::tables(ecs, open, live, cover, view)?;
                job.pages.sort_by_cached_key(|&(i, _)| {
                    view.tile(i).map(|t| cover.rank(t.placement.id, t.key))
                });
                // The shown arena takes the cover, unless its device is gone.
                let device = ecs.get_resource::<RenderDevice>();
                let shown = open
                    .picture
                    .pages
                    .as_ref()
                    .is_some_and(|p| device.is_some_and(|d| p.on(d)));
                let fresh = if shown {
                    None
                } else {
                    Some(Box::new(Picture::empty(ecs, open, view)?))
                };
                job.cold = Some(Replacement {
                    fresh,
                    tables,
                    pages: Vec::new(),
                    held: HashMap::new(),
                });
            }
            let next = job.cold.as_mut().unwrap();
            let mut fresh = next.fresh.take();
            let target = match fresh.as_deref_mut() {
                Some(picture) => picture,
                None => open.picture.pages.as_mut().ok_or(Error::Stale)?,
            };
            let staged = target.take_in(next, view, &job.pages, limit);
            let full = matches!(staged, Err(Error::Capacity)) && fresh.is_none();
            next.fresh = fresh;
            if full {
                // The shown arena has no room for what changed.
                next.pages.clear();
                next.fresh = Some(Box::new(Picture::empty(ecs, open, view)?));
                return Ok(Activation::Waiting);
            }
            if !staged? {
                return Ok(Activation::Waiting);
            }
            Ok(Activation::Replace(Box::new(job.cold.take().unwrap())))
        })
    })();
    let result = match result {
        // The loaded cover cannot draw this edit: past the reserve, beside a
        // brick it does not hold, or after one it never drew.
        Err(
            Error::Capacity
            | Error::Stale
            | Error::MissingSky { .. }
            | Error::Unavailable
            | Error::BrickCapacity {
                resource: PageResource::TransactionPages,
                ..
            },
        ) if subscriber.flight.as_ref().is_some_and(|f| f.diff.is_some()) => {
            subscriber.lag();
            Ok(Activation::Waiting)
        }
        result => result,
    };
    if matches!(result, Ok(Activation::Waiting)) {
        *slot(&mut open.picture) = subscriber
    } else if matches!(result, Ok(Activation::Edited))
        && let Some(next) = subscriber.queued.take()
    {
        subscriber.start(live.clone(), Some(next));
        *slot(&mut open.picture) = subscriber
    }
    result
}

/// Makes a staged cover the shown one, in the shown arena or in its new one.
/// Returns the revision it draws.
fn show_cover(
    ecs: &mut Ecs,
    open: &mut OpenWorld,
    live: &Resident,
    mut next: Replacement,
) -> Result<u64, Error> {
    let meters = open.index.header.block_meters;
    let fresh = next.fresh.take();
    let first = open.picture.pages.is_none();
    let done = Arc::new(AtomicBool::new(false));
    let picture = match fresh {
        Some(mut picture) => {
            if first {
                picture.warm(ecs, &open.picture)?;
            }
            let shown = open.picture.pages.as_ref().map_or(&[][..], |p| &p.details);
            if let Err(why) = picture.commit(ecs, live, next, meters, &open.stream, shown) {
                picture.despawn(ecs);
                return Err(why);
            }
            if let Some(old) = open.picture.pages.replace(*picture) {
                picture_retired(&old.arena.queue, &done);
                old.despawn(ecs);
            } else {
                done.store(true, Ordering::Release);
            }
            open.picture.pages.as_mut().expect("just stored")
        }
        None => {
            let picture = open.picture.pages.as_mut().ok_or(Error::Stale)?;
            picture.commit(ecs, live, next, meters, &open.stream, &[])?;
            picture_retired(&picture.arena.queue, &done);
            picture
        }
    };
    picture.retired = done;
    Ok(picture.arena.revision.map_or(0, |r| r.1))
}

fn picture_retired(queue: &RenderQueue, done: &Arc<AtomicBool>) {
    let done = done.clone();
    queue.on_submitted_work_done(move || done.store(true, Ordering::Release));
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
                    || revision.digest != open.base.base_digest
                    || !open.follow(&candidate)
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
                let coming: Slot = |p| &mut p.coming;
                let mut next = match advance_projection(ecs, open, coming, &candidate, &cover) {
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
                // Fragments bind to the details of the cover that is coming.
                let picture = match next.fresh.as_deref_mut() {
                    Some(picture) => picture,
                    None => open.picture.pages.as_mut().expect("a shown picture"),
                };
                std::mem::swap(&mut picture.details, &mut next.tables.details);
                let bound =
                    open.picture
                        .models
                        .publish(ecs, &candidate, picture, &open.index.header);
                std::mem::swap(&mut picture.details, &mut next.tables.details);
                if let Err(why) = bound {
                    drop(book);
                    open.reject(Some(cover), CoverFailure::voxel("fragment binding", why));
                    continue;
                }
                let drawn = match show_cover(ecs, open, &candidate, next) {
                    Ok(drawn) => drawn,
                    Err(why) => {
                        drop(book);
                        open.reject(Some(cover), CoverFailure::voxel("voxel pages", why));
                        continue;
                    }
                };
                live.live.store(candidate);
                open.cover = Some(cover);
                open.picture.projection = Subscriber::default();
                // What was committed while the cover uploaded follows as one delta.
                let mut missed = None;
                for diff in std::mem::take(&mut open.later) {
                    if diff.base >= drawn {
                        merge(&mut missed, diff);
                    }
                }
                if let Some(diff) = missed {
                    open.picture.projection.edit(live.live.load_full(), diff);
                }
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
                // A revision gap waits for the cover transition, and the old
                // picture stays until that replaces it whole.
                if open.picture.pages.is_some() && !open.picture.projection.draws(&live) {
                    open.picture.projection.lag();
                    continue;
                }
                match advance_projection(ecs, open, |p| &mut p.projection, &live, &cover) {
                    Ok(Activation::Waiting) => continue,
                    Ok(Activation::Edited) => {}
                    Ok(Activation::Replace(next)) => {
                        if let Err(why) = show_cover(ecs, open, &live, *next) {
                            open.failure = Some(format!("voxel pages: {why:?}"));
                            continue;
                        }
                        swapped = true;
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
            if !swapped
                && let Err(why) = pages.draw(
                    ecs,
                    &snapshot,
                    &open.stream,
                    open.index.header.block_meters,
                    Some(&open.step),
                )
            {
                open.failure = Some(format!("voxel draw: {why:?}"));
            }
        }
        // After every swap and upload, and also while a cover is still waiting.
        for open in state.open.iter_mut().chain(&mut state.next) {
            if let Some(mut pages) = open.picture.pages.take() {
                pages.fade(|tile| open.plants_kept(tile));
                open.picture.pages = Some(pages);
            }
        }
    });
}
