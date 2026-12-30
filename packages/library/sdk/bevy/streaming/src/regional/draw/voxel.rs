//! A mesh tag selects a packed range with geometry and its light samples.
//! Never overwrite a range referenced by the current picture.
//! Bevy owns view, shadow and depth draws.
use super::trim::{DetailSet, VisibilityPage};
use crate::regional::voxels::Section;
use ashfox_voxel_core::{
    Budget, CELLS, Error, Geometry, Lighting, Projection, Quad, Tile, World, WorldDiff,
};
use bevy::{
    camera::primitives::Aabb,
    math::{UVec3, Vec3},
    mesh::MeshTag,
    render::{
        render_resource::{Buffer, BufferDescriptor, BufferUsages, PollType},
        renderer::{RenderDevice, RenderQueue},
    },
};
use std::ops::Range;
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
const SHORE: usize = 17 * 17;
const HEADER: usize = GROUPS * 4 + 1;
const FACES: usize = HEADER + 64;
const QUADS: usize = FACES + 2048;
const SHELL_WORDS: usize = 6 * CELLS / 2;

#[derive(Clone, Copy, Default)]
/// Committed GPU ranges for one placed brick.
pub struct Draw {
    /// Index into Arena::buffers, fixed for the lifetime of this tile.
    pub bank: usize,
    shore: u32,
    end: usize,
    address: u32,
    /// Six spans each for terrain, opaque and masked blocks, glass, then solid casters.
    pub counts: [u32; GROUPS],
    light: usize,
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

// The packed ranks are monotonic within a brick. Decode only the two
// extreme corners per material group, in the same signed basis as voxel.wgsl.
#[derive(Clone, Copy)]
struct QuadBounds {
    low: UVec3,
    high: UVec3,
}
impl QuadBounds {
    fn include(&mut self, [lo, hi]: Quad) {
        if lo >> 30 == 3 {
            return;
        }
        let axis = (lo >> 30) as usize;
        let u = if axis == 0 { 2 } else { 0 };
        let v = 3 - axis - u;
        let mut low = UVec3::new(lo, lo >> 10, lo >> 20) & UVec3::splat(1023);
        low[axis] += (hi >> 20) & 1;
        let mut high = low;
        high[u] += (hi & 1023) + 1;
        high[v] += ((hi >> 10) & 1023) + 1;
        self.low = self.low.min(low);
        self.high = self.high.max(high);
    }

    fn local(self, fractions: &[f32], yaw: u8) -> Aabb {
        if self.low == UVec3::MAX {
            return Aabb::default();
        }
        let corner = |p: UVec3| {
            let [x, y, z] = p.to_array().map(|r| {
                let fraction = match r & 63 {
                    0 => 0.,
                    n => fractions[n as usize - 1],
                };
                (r >> 6) as f32 + fraction
            });
            match yaw {
                0 => Vec3::new(x, y, z),
                1 => Vec3::new(-z, y, x),
                2 => Vec3::new(-x, y, -z),
                _ => Vec3::new(z, y, -x),
            }
        };
        let (a, b) = (corner(self.low), corner(self.high));
        // Round outwards across the center/half-extent conversion on a 16-cell brick.
        let margin = Vec3::splat(32. * f32::EPSILON);
        Aabb::from_min_max(a.min(b) - margin, a.max(b) + margin)
    }
}

// Reserve only the records being written. The live free list is unchanged
// until the revision commits, so a refused upload needs no rollback.
struct Bank {
    free: Vec<Range<usize>>,
    pending: Vec<Range<usize>>,
    retired: Vec<(Arc<AtomicBool>, Range<usize>)>,
}
impl Bank {
    fn take(&mut self, words: usize) -> Result<usize, Error> {
        let span = self
            .pending
            .iter_mut()
            .find(|r| r.len() >= words)
            .ok_or(Error::Capacity)?;
        let at = span.start;
        span.start += words;
        Ok(at)
    }
    fn reset(&mut self) {
        self.retired.retain(|(done, span)| {
            if !done.load(Ordering::Acquire) {
                return true;
            }
            self.free.push(span.clone());
            false
        });
        self.free.sort_unstable_by_key(|r| r.start);
        self.pending.clear();
        for span in self.free.iter().filter(|r| !r.is_empty()) {
            if let Some(last) = self.pending.last_mut()
                && last.end == span.start
            {
                last.end = span.end;
            } else {
                self.pending.push(span.clone());
            }
        }
    }
}

fn words(faces: usize, count: usize, ground: bool) -> usize {
    if count == 0 {
        return 0;
    }
    FACES + faces + 2 * count + if ground { 4 * count } else { SHELL_WORDS }
}

const TERRAIN: u32 = 1 << 16;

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
pub struct Arena {
    /// Storage binding shared by all material groups of this arena.
    pub buffers: Vec<Buffer>,
    writes: AtomicU64,
    upload_peak: AtomicU64,
    banks: Vec<Bank>,
    scratch: Vec<u8>,
    active: Vec<Draw>,
    initial: usize,
    next: Vec<(usize, Draw)>,
    orders: HashMap<usize, Vec<usize>>,
    details: Vec<DetailSet>,
    switched: Vec<(u64, usize)>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<(u64, u64)>,
    resident: usize,
}

impl Arena {
    /// Pack the current meshes and reserve one edit transaction per binding.
    pub fn new(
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
        let edit = words(2048, 2 * CELLS, true);
        let mut active = vec![Draw::default(); tiles];
        let mut banks = Vec::new();
        let mut buffers = Vec::new();
        let drawable: Vec<_> = (0..tiles)
            .filter(|&i| {
                world
                    .tile(i)
                    .is_some_and(|t| t.demand == ashfox_voxel_core::Demand::Draw)
            })
            .collect();
        let mut remaining = &drawable[..];
        while !remaining.is_empty() || banks.is_empty() {
            let mut size = 0;
            let mut prefix = 0;
            let mut count = 0;
            for &i in remaining {
                let (brick, quads, _) = world.geometry(i).ok_or(Error::Unavailable)?;
                let ground = matches!(
                    world.tile(i).ok_or(Error::Unavailable)?.lighting,
                    Lighting::Ground(_)
                );
                let record = words(brick.palette().faces().len(), quads.len(), ground);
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
                count += 1;
                size += extra;
            }
            if remaining.is_empty() {
                size = capacity.min(edit + SHORE);
            } else if count == 0 {
                return Err(Error::Capacity);
            }
            remaining = &remaining[count..];
            banks.push(Bank {
                free: std::iter::once(prefix..size).collect(),
                pending: Vec::new(),
                retired: Vec::new(),
            });
            buffers.push(device.create_buffer(&BufferDescriptor {
                label: Some("regional voxel pages"),
                size: (size * 4) as u64,
                usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
        }
        Ok(Self {
            buffers,
            writes: AtomicU64::new(0),
            upload_peak: AtomicU64::new(0),
            banks,
            scratch: Vec::new(),
            initial: tiles,
            active,
            next: Vec::with_capacity(drawable.len()),
            orders: HashMap::new(),
            details: Vec::new(),
            switched: Vec::new(),
            device: device.clone(),
            queue: queue.clone(),
            revision: None,
            resident: 0,
        })
    }

    /// Register placement-local visibility before uploading the initial revision.
    /// Material slot zero is visible initially. A change switches all primitives
    /// of the placement together in the publication callback.
    pub fn bind_details(
        &mut self,
        world: &World,
        section: &Section,
        placement: u64,
    ) -> Result<[VisibilityPage; 2], Error> {
        if self.revision.is_some() {
            return Err(Error::Unavailable);
        }
        if self.details.iter().any(|d| d.placement == placement) {
            return Err(Error::Invalid);
        }
        let (set, pages) = DetailSet::bind(&self.device, world, section, placement)?;
        self.details.push(set);
        self.switched.reserve(self.details.len());
        Ok(pages)
    }

    fn write(&self, bank: usize, word: usize, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.writes.fetch_add(bytes.len() as u64, Ordering::Relaxed);
            self.queue
                .write_buffer(&self.buffers[bank], word as u64 * 4, bytes);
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
        tile: usize,
        (brick, quads, ends): Geometry<'_>,
        rows: &[u32],
        record: &Tile,
    ) -> Result<Draw, Error> {
        let mut old = self.active.get(tile).copied().unwrap_or_default();
        if quads.is_empty() {
            return Ok(Draw {
                bank: old.bank,
                shore: old.shore,
                ..Default::default()
            });
        }
        self.scratch.resize((QUADS + quads.len() * 2) * 4, 0);
        let yaw = record.placement.yaw();
        let ground = matches!(record.lighting, Lighting::Ground(_));
        let palette = brick.palette();
        let first = FACES + palette.faces().len();
        let size = words(palette.faces().len(), quads.len(), ground);
        let extra = if tile >= self.initial { SHORE } else { 0 };
        let at = self.banks[old.bank].take(size + extra)?;
        if extra != 0 {
            old.shore = (at + size) as u32;
            self.write(old.bank, at + size, &[0; SHORE * 4]);
        }
        let light = at + first + 2 * quads.len();
        let shell = if ground {
            None
        } else {
            let mut bounds = [QuadBounds {
                low: UVec3::MAX,
                high: UVec3::ZERO,
            }; 2];
            for (group, range) in [0..ends[5], ends[5]..ends[11]].into_iter().enumerate() {
                for q in &quads[range.start as usize..range.end as usize] {
                    bounds[group].include(*q);
                }
            }
            Some(bounds.map(|b| b.local(palette.fractions(), yaw)))
        };
        let mut put =
            |i: usize, n: u32| self.scratch[4 * i..4 * i + 4].copy_from_slice(&n.to_le_bytes());
        put(HEADER - 1, old.shore);
        put(HEADER, 0);
        for (i, f) in palette.fractions().iter().enumerate() {
            put(HEADER + 1 + i, f.to_bits())
        }
        for (i, f) in palette.faces().iter().enumerate() {
            let material = *rows.get(f.material as usize).ok_or(Error::Palette)?;
            if !matches!(f.uv, 0 | 1 | 128) {
                return Err(Error::Palette);
            }
            let surface = if f.rule > 1 {
                (f.rule - 2) | (1 << 30)
            } else {
                material & 255
            };
            put(FACES + i, surface | f.uv << 31 | (f.uv & 128) << 8);
        }
        let (ends, order) = ranges((brick, quads, ends), rows);
        let counts = std::array::from_fn(|g| {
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
            let count = ends[last_span] - start;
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
        if ground && !order.is_empty() {
            self.orders.insert(tile, order);
        }
        self.write(old.bank, at, &self.scratch[..4 * (light - at)]);
        Ok(Draw {
            bank: old.bank,
            shore: old.shore,
            end: at + size + extra,
            address: at as u32,
            counts,
            shell,
            light,
        })
    }

    fn write_corners(&self, tile: usize, draw: &Draw, bytes: &[u8]) {
        if let Some(order) = self.orders.get(&tile) {
            let mut prefix = Vec::with_capacity(order.len() * 16);
            for &q in order {
                prefix.extend_from_slice(&bytes[q * 16..q * 16 + 16]);
            }
            self.write(draw.bank, draw.light, &prefix);
            self.write(
                draw.bank,
                draw.light + prefix.len() / 4,
                &bytes[prefix.len()..],
            );
        } else {
            self.write(draw.bank, draw.light, bytes);
        }
    }

    fn stage(
        &mut self,
        world: &Projection,
        materials: &[u32],
        pages: &LitPages,
        limit: u64,
    ) -> Result<bool, Error> {
        if self.next.is_empty() {
            self.reset()
        }
        let mut spent = 0;
        for (i, bytes) in &pages[self.next.len()..] {
            let i = *i;
            let Some(tile) = world.tile(i) else {
                let old = self.active.get(i).copied().unwrap_or_default();
                self.next.push((
                    i,
                    Draw {
                        bank: old.bank,
                        shore: old.shore,
                        ..Default::default()
                    },
                ));
                continue;
            };
            let page = world.geometry(i).ok_or(Error::Unavailable)?;
            let cost = 4 * words(
                page.0.palette().faces().len(),
                page.1.len(),
                matches!(tile.lighting, Lighting::Ground(_)),
            ) as u64;
            if spent > 0 && cost > limit.saturating_sub(spent) {
                return Ok(false);
            }
            spent += cost;
            let draw = self.geometry(i, page, materials, tile)?;
            if !bytes.is_empty() {
                if tile.placement.id != 0
                    && let Some(detail) = self
                        .details
                        .iter_mut()
                        .find(|d| d.placement == tile.placement.id)
                {
                    if self.revision.is_none() {
                        detail.load(tile.key, bytes)
                    } else {
                        detail.update(tile.key, bytes)
                    }
                }
                self.write_corners(i, &draw, bytes);
            }
            self.next.push((i, draw));
        }
        Ok(true)
    }
    fn reset(&mut self) {
        self.next.clear();
        for detail in &mut self.details {
            detail.reset();
        }
        self.orders.clear();
        for bank in &mut self.banks {
            bank.reset();
        }
    }

    fn exchange(&mut self) {
        self.orders.clear();
        let mut fence = None;
        for &(i, draw) in &self.next {
            if i >= self.active.len() {
                self.active.resize(i + 1, Draw::default());
            }
            let old = std::mem::replace(&mut self.active[i], draw);
            if old.end > 0 {
                let done = fence.get_or_insert_with(|| Arc::new(AtomicBool::new(false)));
                self.banks[old.bank]
                    .retired
                    .push((done.clone(), old.address as usize..old.end));
            }
        }
        if let Some(done) = fence {
            self.queue
                .on_submitted_work_done(move || done.store(true, Ordering::Release));
        }
        for bank in &mut self.banks {
            std::mem::swap(&mut bank.free, &mut bank.pending);
        }
    }

    /// Expose the staged draw only after the complete upload succeeds.
    fn publish(&mut self, view: &Projection, diff: Option<&WorldDiff>) -> Result<(), Error> {
        if let Some(diff) = diff {
            self.switched.clear();
            self.switched.extend(
                self.details
                    .iter_mut()
                    .filter_map(|s| s.stage(&self.queue, diff)),
            );
        } else {
            for detail in &mut self.details {
                detail.initialize(&self.queue);
            }
        }
        self.flush()?;
        self.exchange();
        let committed = view.revision();
        self.revision = Some((committed.generation, committed.revision));
        self.resident = view.resident();
        for &(id, slot) in &self.switched {
            for detail in &mut self.details {
                detail.commit(id, slot);
            }
        }
        Ok(())
    }
}

use super::{
    trim::VisibilityPage as BankPage,
    voxel_material::{Buckets, Ground, Pages, Pane, Shading, Shell, ShellCasters},
};
use crate::regional::{
    AshfoxRegionalState,
    voxels::{BUDGET, Resident},
    world::{CoverFailure, OpenWorld},
};
use ashfox_bevy_foundation::regional::TileKey;
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWetMaterial};
use bevy::prelude::{
    AlphaMode, Assets, Commands, DetectChangesMut, Entity, Handle, Mut, Visibility, World as Ecs,
};
use std::collections::HashMap;

struct Surface {
    terrain: Handle<Ground>,
    solids: [[Handle<Shell>; 2]; 2],
    glass: [Handle<Pane>; 2],
}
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
    pub(super) retained: super::trim::Retained,
    bindings: super::trim::Bindings,
    pub(super) details: HashMap<u64, ([BankPage; 2], usize)>,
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
            self.arena.buffers.iter().map(|b| b.size()).sum(),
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
                Some(layer) if i >= linked.block_materials => Ok(TERRAIN | u32::from(layer)),
                Some(layer) if open.picture.arrays.is_some() => Ok(u32::from(layer)),
                None if m.tint.is_some() => Ok(0),
                _ => Err(Error::Palette),
            })
            .collect::<Result<_, _>>()?;
        let mut arena = Arena::new(ecs.resource(), ecs.resource(), world, BUDGET)?;
        let mut details = HashMap::new();
        {
            for (&id, (_, _, section)) in &linked.owners {
                let pages = arena.bind_details(&snapshot, &linked.data.sections[*section], id)?;
                details.insert(id, (pages, 0));
            }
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
        let buckets = Buckets::default();
        let mut base = AshfoxWetMaterial::default();
        base.base.emissive = bevy::color::LinearRgba::WHITE;
        base.base.metallic = 1.;
        base.base.perceptual_roughness = 1.;
        if let Some(tex) = &open.picture.arrays {
            let ext = &mut base.extension;
            ext.physical = tex.physical;
            ext.layer_base = Some(tex.base.clone());
            ext.layer_mr = Some(tex.mr.clone());
            ext.layer_normal = Some(tex.normal.clone());
            ext.layers.uv_scale = 1.;
            ext.layers.glow_from = tex.glow_from;
            ext.layers.surfaces = tex.surfaces;
        }
        let mut mask = base.clone();
        mask.base.alpha_mode = AlphaMode::Mask(0.5);
        let mut pane = AshfoxGlassMaterial::default();
        pane.base.base.alpha_mode = AlphaMode::Premultiplied;
        let ground = ecs
            .resource::<Assets<super::material::RegionalTerrainMaterial>>()
            .get(
                &open
                    .picture
                    .surfaces
                    .as_ref()
                    .ok_or(Error::Unavailable)?
                    .terrain,
            )
            .ok_or(Error::Unavailable)?
            .clone();
        let surfaces = arena
            .buffers
            .iter()
            .map(|buffer| {
                let pages = |shading| Pages {
                    data: buffer.clone(),
                    shading,
                };
                Surface {
                    terrain: ecs.resource_mut::<Assets<Ground>>().add(Ground {
                        base: ground.clone(),
                        extension: pages(Shading::Ground),
                    }),
                    solids: [Shading::Shell, Shading::Block].map(|mode| {
                        [&base, &mask].map(|value| {
                            ecs.resource_mut::<Assets<Shell>>().add(Shell {
                                base: value.clone(),
                                extension: pages(mode),
                            })
                        })
                    }),
                    glass: [Shading::Shell, Shading::Pane].map(|mode| {
                        ecs.resource_mut::<Assets<Pane>>().add(Pane {
                            base: pane.clone(),
                            extension: pages(mode),
                        })
                    }),
                }
            })
            .collect();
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
            buckets,
            casters,
            materials,
            surfaces,
            owners,
            detached: Default::default(),
            shadow_only: cover.shadow_only.clone(),
            retained: HashMap::new(),
            bindings: super::trim::Bindings::new(ecs),
            details,
            draws: vec![[None; GROUPS]; world.tile_count()],
        })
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
                self.buckets.update(ecs, id, draw, group);
                if !shown {
                    *ecs.get_mut::<Visibility>(id).unwrap() = Visibility::Hidden;
                }
            } else if shown && draw.counts[group] > 0 {
                let b = &mut self.buckets;
                let corners = usize::from(matches!(tile.lighting, Lighting::Ground(_)));
                *entity = Some(if material(group) == 0 {
                    b.spawn(ecs, surface.terrain.clone(), tile, draw, group, meters)?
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
    ) -> Result<u64, Error> {
        // Bevy owns device loss and recovery. Never submit to the old
        // generation after the renderer removes or replaces its device.
        if ecs
            .get_resource::<RenderDevice>()
            .is_none_or(|d| d.wgpu_device() != self.arena.device.wgpu_device())
        {
            return Err(Error::Unavailable);
        }
        let revision = view.revision();
        let mut changed = Vec::new();
        for &(i, _) in &self.arena.next {
            if let Some(shell) = self.casters.get(&i) {
                let page = view.geometry(i).ok_or(Error::Unavailable)?;
                changed.push((i, shell.rebuild(&mut ecs.resource_mut(), page, snapshot)));
            }
        }
        self.arena.publish(view, Some(diff))?;
        for (i, groups) in changed {
            self.casters.get_mut(&i).unwrap().groups = groups;
            for entity in &mut self.draws[i][CASTERS + 1..] {
                if let Some(id) = entity.take() {
                    ecs.despawn(id);
                }
            }
        }
        for &(id, slot) in &self.arena.switched {
            self.details.get_mut(&id).unwrap().1 = slot;
            self.bindings.select(ecs, revision.generation, id, slot);
        }
        self.owners.resize(self.arena.active.len(), None);
        self.draws.resize(self.arena.active.len(), [None; GROUPS]);
        for (i, _) in std::mem::take(&mut self.arena.next) {
            let Some(tile) = view.tile(i).copied() else {
                self.owners[i] = None;
                for id in std::mem::take(&mut self.draws[i]).into_iter().flatten() {
                    ecs.despawn(id);
                }
                continue;
            };
            if tile.demand != ashfox_voxel_core::Demand::Draw {
                continue;
            }
            if tile.placement.id == 0 {
                self.owners[i] = Some(terrain_owner(&tile, self.side));
                if self.arena.active[i].end == 0 {
                    for id in std::mem::take(&mut self.draws[i]).into_iter().flatten() {
                        ecs.despawn(id);
                    }
                    continue;
                }
            }
            self.show(
                ecs,
                &tile,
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
        Ok(revision.revision)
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
    pending: Option<Vec<ashfox_voxel_core::Cell>>,
}
impl Subscriber {
    pub(crate) fn edit(&mut self, live: Arc<Resident>, mut diff: WorldDiff) {
        diff.cues.clear();
        if self.flight.is_none() {
            self.start(live, diff.result, Some(diff));
        } else {
            // A revision gap requires a complete snapshot. Bound the union by
            // the same edit reservation, saturating to the whole cover.
            let dirty = self.pending.get_or_insert_with(Vec::new);
            if dirty.len() < BUDGET.edits {
                dirty.extend(diff.bricks);
                dirty.sort_unstable();
                dirty.dedup();
                dirty.truncate(BUDGET.edits);
            }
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
        // Rebuild once from the latest root, including the union of pending edits.
        self.pending = None;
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
            if let Some(diff) = &job.diff {
                let picture = open.picture.pages.as_mut().ok_or(Error::Stale)?;
                if !picture
                    .arena
                    .stage(view, &picture.materials, &job.pages, limit)?
                {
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
                job.cold = Some(Picture::upload(ecs, open, live, cover, view)?)
            }
            let next = job.cold.as_mut().unwrap();
            if !next.arena.stage(view, &next.materials, &job.pages, limit)? {
                return Ok(Activation::Waiting);
            }
            next.arena.publish(view, None)?;
            next.arena.next.clear();
            if let Err(why) = next.draw(
                ecs,
                &live.snapshot(),
                &open.stream,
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
                    && (open.picture.projection.pending.is_some()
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
                    open.index.header.block_meters,
                    Some(&open.step),
                )
            {
                open.failure = Some(format!("voxel draw: {why:?}"));
            }
        }
    });
}
