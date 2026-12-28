//! One arena per resident generation. A mesh tag selects one of two geometry
//! ranges and independently one of two light ranges. Never overwrite a range
//! referenced by the current picture. Bevy owns view, shadow and depth draws.
use super::trim::{DetailSet, VisibilityPage};
use crate::regional::voxels::{Layout, Section};
use ashfox_voxel_core::{
    Bounds, Brick, Budget, CELLS, Error, GROUND_CORNERS, Lighting, Pending, Quad, Revision, Tile,
    World, ground_lattice,
};
use bevy::{
    mesh::MeshTag,
    render::{
        render_resource::{Buffer, BufferDescriptor, BufferUsages, PollType},
        renderer::{RenderDevice, RenderQueue},
    },
};
const GROUPS: usize = 3;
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
    base: Option<usize>,
    address: u32,
    /// Quad counts for opaque, cutout and glass passes, respectively.
    pub counts: [u32; GROUPS],
    light: usize,
}
impl Draw {
    pub(super) fn tag(&self, group: usize) -> MeshTag {
        MeshTag::new(((self.address + 4 * group as u32) << 1) | self.light as u32)
    }
}

/// Free ranges stay on the stack until the whole revision commits.
#[derive(Default)]
struct Bank {
    free: Vec<usize>,
    reserved: usize,
}

impl Bank {
    fn take(&mut self) -> Result<usize, Error> {
        let i = self
            .free
            .len()
            .checked_sub(self.reserved + 1)
            .ok_or(Error::Capacity)?;
        self.reserved += 1;
        Ok(self.free[i])
    }
}

/// Double-buffered native page storage for a resident set of tiles.
pub struct Arena {
    /// Storage binding shared by all material groups of this arena.
    pub buffers: Vec<Buffer>,
    banks: Vec<Bank>,
    stride: usize,
    scratch: Vec<u8>,
    light_words: usize,
    shell: Vec<[u8; 2]>,
    terrain: Vec<[u8; 4]>,
    active: Vec<Draw>,
    next: Vec<(usize, Draw)>,
    details: Vec<DetailSet>,
    switched: Vec<(u64, usize)>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<(u64, u64)>,
}

impl Arena {
    /// Reserve both complete ranges per tile before accepting any edit.
    pub fn new(
        device: &RenderDevice,
        queue: &RenderQueue,
        records: &[Tile],
        world: &World,
        budget: Budget,
    ) -> Result<Self, Error> {
        let tiles = records.len();
        let ground = records
            .iter()
            .any(|t| matches!(t.lighting, Lighting::Ground(_)));
        let light_words = if ground { GROUND_CORNERS } else { SHELL_WORDS };
        let stride = budget
            .quads
            .checked_mul(2)
            .and_then(|n| n.checked_add(QUADS + light_words))
            .ok_or(Error::Capacity)?;
        let limits = device.limits();
        let max = limits
            .max_buffer_size
            .min(limits.max_storage_buffer_binding_size)
            .min(u32::MAX as u64);
        let bytes = stride.checked_mul(8).ok_or(Error::Capacity)?;
        let capacity = max as usize / (bytes + if ground { SHORE * 4 } else { 0 });
        if tiles == 0 || capacity == 0 || budget.quads == 0 {
            return Err(Error::Capacity);
        }
        // Hidden bricks need no GPU range until an edit exposes them. Keep
        // spare ranges in each binding so the tile's material never changes.
        let mut active = vec![Draw::default(); tiles];
        let mut banks = Vec::new();
        let mut buffers = Vec::new();
        for group in active.chunks_mut(capacity) {
            let first = banks.len() * capacity;
            let visible = (first..first + group.len())
                .filter(|&i| world.geometry(i).is_some_and(|(_, q)| !q.is_empty()))
                .count();
            let slots = visible.saturating_add(budget.pages).clamp(1, group.len());
            // Water is immutable across edits. Reserve one horizontal corner
            // table even for buried ground that has no draw range yet.
            let mut prefix = 0;
            for (draw, t) in group.iter_mut().zip(&records[first..]) {
                draw.bank = banks.len();
                if matches!(t.lighting, Lighting::Ground(_)) {
                    draw.shore = prefix as u32;
                    prefix += SHORE;
                }
            }
            banks.push(Bank {
                free: (0..slots).rev().map(|i| prefix + i * 2 * stride).collect(),
                reserved: 0,
            });
            buffers.push(device.create_buffer(&BufferDescriptor {
                label: Some("regional voxel pages"),
                size: (prefix * 4 + slots * bytes) as u64,
                usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
                mapped_at_creation: false,
            }));
        }
        Ok(Self {
            buffers,
            banks,
            stride,
            scratch: vec![0; (stride - light_words) * 4],
            light_words,
            shell: vec![[0; 2]; 6 * CELLS],
            terrain: vec![[0; 4]; if ground { GROUND_CORNERS } else { 0 }],
            active,
            next: Vec::with_capacity(tiles),
            details: Vec::new(),
            switched: Vec::new(),
            device: device.clone(),
            queue: queue.clone(),
            revision: None,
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
            self.queue
                .write_buffer(&self.buffers[bank], word as u64 * 4, bytes);
        }
    }

    // write_buffer copies into wgpu-owned staging. The queue serializes
    // copies after earlier draws of the retired bank and before any draw
    // of the replacement. A CPU wait here also blocks on unrelated frames.
    fn flush(&self) -> Result<(), Error> {
        self.queue.submit([]);
        self.device
            .poll(PollType::Poll)
            .map_err(|_| Error::Unavailable)?;
        Ok(())
    }

    fn geometry(
        &mut self,
        tile: usize,
        brick: &Brick,
        quads: &[Quad],
        rows: &[u32],
        yaw: u8,
    ) -> Result<Draw, Error> {
        let old = self.active[tile];
        if quads.is_empty() {
            return Ok(Draw {
                bank: old.bank,
                shore: old.shore,
                ..Default::default()
            });
        }
        let base = match old.base {
            Some(base) => base,
            None => self.banks[old.bank].take()?,
        };
        let at =
            base + usize::from(old.address as usize == base) * (self.stride - self.light_words);
        let light = base + 2 * (self.stride - self.light_words);
        if quads.len() > (self.stride - self.light_words - QUADS) / 2 {
            return Err(Error::Capacity);
        }
        let palette = brick.palette();
        let mut counts = [0u32; GROUPS];
        let group = |quad: &Quad| palette.faces()[(quad[1] >> 21) as usize].rule.min(2) as usize;
        for q in quads {
            counts[group(q)] += 1
        }
        let mut cursor = [0; GROUPS];
        let mut start = QUADS;
        let mut put =
            |i: usize, n: u32| self.scratch[4 * i..4 * i + 4].copy_from_slice(&n.to_le_bytes());
        for g in 0..GROUPS {
            cursor[g] = start;
            put(4 * g, counts[g]);
            put(4 * g + 1, (at + start) as u32);
            put(4 * g + 2, (at + HEADER) as u32);
            put(4 * g + 3, light as u32 | u32::from(yaw) << 30);
            start += counts[g] as usize * 2;
        }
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
                material
            };
            put(FACES + i, surface | f.uv << 31 | (f.uv & 128) << 8);
        }
        for q in quads {
            let next = &mut cursor[group(q)];
            put(*next, q[0]);
            put(*next + 1, q[1]);
            *next += 2;
        }
        let end = HEADER + 1 + palette.fractions().len();
        self.write(old.bank, at, &self.scratch[..4 * end]);
        self.write(
            old.bank,
            at + FACES,
            &self.scratch[4 * FACES..4 * (FACES + palette.faces().len())],
        );
        self.write(old.bank, at + QUADS, &self.scratch[4 * QUADS..4 * start]);
        Ok(Draw {
            bank: old.bank,
            shore: old.shore,
            base: Some(base),
            address: at as u32,
            counts,
            light: old.light,
        })
    }

    fn light(
        &mut self,
        draw: &mut Draw,
        lighting: Lighting,
        quads: &[Quad],
        shade: impl FnOnce(&mut [[u8; 2]]) -> Result<(), Error>,
        corner: impl FnMut([i32; 3], usize) -> Result<[u8; 4], Error>,
    ) -> Result<(), Error> {
        if quads.is_empty() {
            return Ok(());
        }
        draw.light ^= 1;
        let base = draw.base.ok_or(Error::Unavailable)? + 2 * (self.stride - self.light_words);
        match lighting {
            Lighting::Ground(_) => {
                ground_lattice(&mut self.terrain, quads, corner)?;
                self.write(
                    draw.bank,
                    base + draw.light * GROUND_CORNERS,
                    self.terrain.as_flattened(),
                );
            }
            Lighting::Structure { .. } => {
                shade(&mut self.shell)?;
                self.write(
                    draw.bank,
                    base + draw.light * SHELL_WORDS,
                    self.shell.as_flattened(),
                );
            }
            Lighting::Unlit => return Err(Error::Invalid),
        }
        Ok(())
    }

    /// Upload the cold revision once and return its draw ranges in tile order.
    pub fn populate(
        &mut self,
        world: &World,
        layout: &Layout,
        materials: &[u32],
    ) -> Result<&[Draw], Error> {
        if self.revision.is_some() {
            return Err(Error::Unavailable);
        }
        if layout.tiles.len() != self.active.len() {
            return Err(Error::Invalid);
        }
        self.reset();
        for (i, t) in layout.tiles.iter().enumerate() {
            let draw = match world.geometry(i) {
                Some((brick, quads)) => {
                    self.geometry(i, brick, quads, materials, t.placement.yaw())?
                }
                None => self.active[i],
            };
            self.next.push((i, draw));
        }
        layout.illuminate(world, |i, bytes| {
            let draw = self.next[i].1;
            let base = draw.base.ok_or(Error::Unavailable)? + 2 * (self.stride - self.light_words);
            self.write(draw.bank, base, bytes);
            Ok(())
        })?;
        self.flush()?;
        self.exchange();
        self.revision = Some((world.revision().generation, world.revision().revision));
        Ok(&self.active)
    }

    fn reset(&mut self) {
        self.next.clear();
        for bank in &mut self.banks {
            bank.reserved = 0;
        }
    }

    fn exchange(&mut self) {
        for bank in &mut self.banks {
            bank.free.truncate(bank.free.len() - bank.reserved);
        }
        for &(i, draw) in &self.next {
            if draw.base.is_none()
                && let Some(base) = self.active[i].base
            {
                self.banks[draw.bank].free.push(base);
            }
            self.active[i] = draw;
        }
    }

    /// Submit the dirty ranges, commit the query world and update draw tags in the same exclusive step.
    pub fn publish<'a>(
        &mut self,
        pending: Pending<'_, 'a>,
        tiles: &[Tile],
        materials: &[u32],
        occupants: &[Bounds],
    ) -> Result<Revision<'a>, Error> {
        if Some((
            pending.current().revision().generation,
            pending.current().revision().revision,
        )) != self.revision
            || tiles.len() != self.active.len()
        {
            return Err(Error::Stale);
        }
        self.reset();
        for (slot, d) in pending.dirty().iter().enumerate() {
            let i = d.tile;
            let mut draw = *self.active.get(i).ok_or(Error::Unavailable)?;
            if d.geometry {
                let (brick, quads) = pending.geometry(slot).ok_or(Error::Unavailable)?;
                draw = self.geometry(i, brick, quads, materials, tiles[i].placement.yaw())?;
            }
            let (_, quads) = if d.geometry {
                pending.geometry(slot)
            } else {
                pending.current().geometry(i)
            }
            .ok_or(Error::Unavailable)?;
            self.light(
                &mut draw,
                tiles[i].lighting,
                quads,
                |out| pending.shade(slot, out),
                |at, f| pending.corner(slot, at, f),
            )?;
            self.next.push((i, draw));
        }
        self.switched.clear();
        self.switched.extend(
            self.details
                .iter_mut()
                .filter_map(|s| s.stage(&self.queue, &pending)),
        );
        self.flush()?;
        let committed = pending.commit(self.next.len(), occupants)?;
        self.exchange();
        self.revision = Some((committed.generation, committed.revision));
        for &(id, slot) in &self.switched {
            for detail in &mut self.details {
                detail.commit(id, slot);
            }
        }
        Ok(committed)
    }
}

use super::{
    trim::VisibilityPage as BankPage,
    voxel_material::{Buckets, Ground, Pages, Pane, Shell},
};
use crate::regional::{
    AshfoxRegionalState,
    voxels::{BUDGET, Resident},
    world::OpenWorld,
};
use ashfox_bevy_foundation::regional::TileKey;
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWetMaterial};
use bevy::prelude::{AlphaMode, Assets, Commands, Entity, Handle, Mut, Visibility, World as Ecs};
use std::collections::HashMap;

struct Surface {
    terrain: Handle<Ground>,
    opaque: Handle<Shell>,
    cut: Handle<Shell>,
    glass: Handle<Pane>,
}
pub(crate) struct Picture {
    arena: Arena,
    buckets: Buckets,
    materials: Vec<u32>,
    surfaces: Vec<Surface>,
    owners: Vec<TileKey>,
    draws: Vec<[Option<Entity>; 3]>,
    pub(super) retained: super::trim::Retained,
    bindings: super::trim::Bindings,
    pub(super) details: HashMap<u64, ([BankPage; 2], usize)>,
}

impl Picture {
    fn new(ecs: &mut Ecs, open: &OpenWorld, live: &Resident) -> Result<Self, Error> {
        let layout = live.borrow_layout();
        let linked = live.borrow_linked();
        let world = live.borrow_world();
        let materials: Vec<_> = linked
            .data
            .materials
            .iter()
            .map(|m| u32::from(m.layer.unwrap_or_default()))
            .collect();
        let mut arena = Arena::new(ecs.resource(), ecs.resource(), &layout.tiles, world, BUDGET)?;
        let mut details = HashMap::new();
        for (&id, (_, _, section)) in &linked.owners {
            let pages = arena.bind_details(world, &linked.data.sections[*section], id)?;
            details.insert(id, (pages, 0));
        }
        arena.populate(world, layout, &materials)?;
        let buckets = Buckets::new(&mut ecs.resource_mut(), BUDGET.quads)?;
        let mut base = AshfoxWetMaterial::default();
        base.base.emissive = bevy::color::LinearRgba::WHITE;
        base.base.metallic = 1.;
        base.base.perceptual_roughness = 1.;
        if let Some(tex) = &open.picture.arrays {
            let ext = &mut base.extension;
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
        pane.base.alpha_mode = AlphaMode::Premultiplied;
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
                let pages = Pages {
                    data: buffer.clone(),
                    ground: false,
                };
                Surface {
                    terrain: ecs.resource_mut::<Assets<Ground>>().add(Ground {
                        base: ground.clone(),
                        extension: Pages {
                            ground: true,
                            ..pages.clone()
                        },
                    }),
                    opaque: ecs.resource_mut::<Assets<Shell>>().add(Shell {
                        base: base.clone(),
                        extension: pages.clone(),
                    }),
                    cut: ecs.resource_mut::<Assets<Shell>>().add(Shell {
                        base: mask.clone(),
                        extension: pages.clone(),
                    }),
                    glass: ecs.resource_mut::<Assets<Pane>>().add(Pane {
                        base: pane.clone(),
                        extension: pages,
                    }),
                }
            })
            .collect();
        let mut owners = vec![TileKey::new(0, 0, 0); layout.tiles.len()];
        for (k, group) in linked.ground.iter().rev().zip(layout.sections.iter().rev()) {
            for &i in group {
                owners[i] = *k;
            }
        }
        for (i, t) in layout.tiles.iter().enumerate() {
            if t.placement.id != 0 {
                owners[i] = linked.owners[&t.placement.id].0;
            }
        }
        Ok(Self {
            arena,
            buckets,
            materials,
            surfaces,
            owners,
            retained: HashMap::new(),
            bindings: super::trim::Bindings::new(ecs),
            details,
            draws: vec![[None; 3]; layout.tiles.len()],
        })
    }

    fn show(
        &mut self,
        ecs: &mut Ecs,
        tiles: &[Tile],
        i: usize,
        meters: f64,
        shown: bool,
    ) -> Result<(), Error> {
        let draw = self.arena.active[i];
        let surface = &self.surfaces[draw.bank];
        let tile = &tiles[i];
        for (group, entity) in self.draws[i].iter_mut().enumerate() {
            if let Some(id) = *entity {
                self.buckets.update(ecs, id, draw, group);
                if !shown {
                    *ecs.get_mut::<Visibility>(id).unwrap() = Visibility::Hidden;
                }
            } else if shown && draw.counts[group] > 0 {
                let b = &self.buckets;
                *entity = Some(if tile.placement.id == 0 {
                    b.spawn(ecs, surface.terrain.clone(), tile, draw, group, meters)?
                } else if group == 2 {
                    b.spawn(ecs, surface.glass.clone(), tile, draw, group, meters)?
                } else {
                    b.spawn(
                        ecs,
                        if group == 0 {
                            surface.opaque.clone()
                        } else {
                            surface.cut.clone()
                        },
                        tile,
                        draw,
                        group,
                        meters,
                    )?
                });
            }
        }
        Ok(())
    }
    pub(crate) fn close(self, commands: &mut Commands) {
        for id in self.draws.into_iter().flatten().flatten() {
            commands.entity(id).try_despawn();
        }
    }

    pub(crate) fn commit<'a>(
        &mut self,
        ecs: &mut Ecs,
        pending: Pending<'_, 'a>,
        tiles: &[Tile],
        occupants: &[Bounds],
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
        let revision = self
            .arena
            .publish(pending, tiles, &self.materials, occupants)?;
        for &(id, slot) in &self.arena.switched {
            self.details.get_mut(&id).unwrap().1 = slot;
            self.bindings.select(ecs, revision.generation, id, slot);
        }
        for j in 0..self.arena.next.len() {
            let i = self.arena.next[j].0;
            self.show(ecs, tiles, i, meters, stream.is_shown(self.owners[i]))
                .expect("validated brick origin");
        }
        Ok(revision.revision)
    }
}

pub(super) fn sync(ecs: &mut Ecs) {
    ecs.resource_scope(|ecs, mut state: Mut<AshfoxRegionalState>| {
        let state = &mut *state;
        for open in state.open.iter_mut().chain(&mut state.next) {
            let Some(live) = &open.voxels else { continue };
            let live = live.live.read().unwrap();
            if open.failure.is_some() {
                continue;
            }
            if open.picture.pages.is_none() {
                match Picture::new(ecs, open, &live) {
                    Ok(picture) => open.picture.pages = Some(picture),
                    Err(why) => {
                        open.failure = Some(format!("voxel pages: {why:?}"));
                        continue;
                    }
                }
            }
            let pages = open.picture.pages.as_mut().unwrap();
            for key in &open.step.upload {
                let Some(mesh) = open.tiles[key]
                    .picture
                    .as_ref()
                    .filter(|m| key.level == 0 && m.water.is_some())
                else {
                    continue;
                };
                let heights = super::mesh::water_heights(mesh.water.as_ref(), mesh.scale);
                let meters = open.index.header.block_meters;
                for (i, tile) in live.borrow_layout().tiles.iter().enumerate() {
                    if pages.owners[i] != *key || tile.placement.id != 0 {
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
            if open.step.show.is_empty() && open.step.hide.is_empty() {
                continue;
            }
            for i in 0..pages.owners.len() {
                let key = pages.owners[i];
                if (open.step.show.contains(&key) || open.step.hide.contains(&key))
                    && let Err(why) = pages.show(
                        ecs,
                        &live.borrow_layout().tiles,
                        i,
                        open.index.header.block_meters,
                        open.stream.is_shown(key),
                    )
                {
                    open.failure = Some(format!("voxel draw: {why:?}"));
                    break;
                }
            }
        }
    });
}
