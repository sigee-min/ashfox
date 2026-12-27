//! One arena per resident generation. A mesh tag selects one of two geometry
//! ranges and independently one of two light ranges. Never overwrite a range
//! referenced by the current picture. Bevy owns view, shadow and depth draws.
use super::trim::{DetailSet, VisibilityPage};
use crate::regional::voxels::{Layout, Section};
use ashfox_voxel_core::{
    Anchor, Bounds, Brick, Budget, CELLS, Error, GROUND_CORNERS, Lighting, Pending, Quad, Revision,
    Tile, World, ground_lattice,
};
use bevy::{
    mesh::MeshTag,
    render::{
        render_resource::{Buffer, BufferDescriptor, BufferUsages, PollType},
        renderer::{RenderDevice, RenderQueue},
    },
};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

const GROUPS: usize = 3;
const HEADER: usize = GROUPS * 4;
const FACES: usize = HEADER + 64;
const QUADS: usize = FACES + 2048;
const SHELL_WORDS: usize = 6 * CELLS / 2;

#[derive(Clone, Copy, Default)]
/// Committed GPU ranges for one placed brick.
pub struct Draw {
    /// Index into Arena::buffers, fixed for the lifetime of this tile.
    pub bank: usize,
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
pub struct Arena<'a> {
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
    visibility: Vec<(u64, bool)>,
    details: Vec<DetailSet>,
    switched: Vec<(u64, usize)>,
    lost: Arc<AtomicBool>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<Revision<'a>>,
}

/// Conditions checked before exchanging the visible and staged revision.
pub struct Upload<'a> {
    /// Placed details that follow their supporting cell.
    pub anchors: &'a [Anchor],
    /// Bodies that must remain free of the proposed edit.
    pub occupants: &'a [Bounds],
    /// Called before staging and after the fence to reject a stale or disposed generation.
    pub authorized: &'a dyn Fn() -> bool,
}

impl<'a> Arena<'a> {
    /// Reserve both complete ranges per tile before accepting any edit.
    pub fn new(
        device: &RenderDevice,
        queue: &RenderQueue,
        records: &[Tile],
        world: &World,
        budget: Budget,
        anchors: usize,
        lost: Arc<AtomicBool>,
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
        let capacity = max as usize / bytes;
        if tiles == 0 || capacity == 0 || budget.quads == 0 {
            return Err(Error::Capacity);
        }
        if lost.load(Ordering::Acquire) {
            return Err(Error::Unavailable);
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
            for draw in group {
                draw.bank = banks.len();
            }
            banks.push(Bank {
                free: (0..slots).rev().map(|i| i * 2 * stride).collect(),
                reserved: 0,
            });
            buffers.push(device.create_buffer(&BufferDescriptor {
                label: Some("regional voxel pages"),
                size: (slots * bytes) as u64,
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
            visibility: Vec::with_capacity(anchors),
            details: Vec::new(),
            switched: Vec::new(),
            device: device.clone(),
            queue: queue.clone(),
            lost,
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
        if self.revision.is_some() || self.lost.load(Ordering::Acquire) {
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

    fn fence(&self) -> Result<(), Error> {
        let submission = self.queue.submit([]);
        self.device
            .poll(PollType::Wait {
                submission_index: Some(submission),
                timeout: Some(Duration::from_secs(1)),
            })
            .map_err(|_| Error::Unavailable)?;
        if self.lost.load(Ordering::Acquire) {
            return Err(Error::Unavailable);
        }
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
        put(HEADER, 0);
        for (i, f) in palette.fractions().iter().enumerate() {
            put(HEADER + 1 + i, f.to_bits())
        }
        for (i, f) in palette.faces().iter().enumerate() {
            let material = *rows.get(f.material as usize).ok_or(Error::Palette)?;
            if f.uv > 1 {
                return Err(Error::Palette);
            }
            let surface = if f.rule > 1 {
                (f.rule - 2) | (1 << 30)
            } else {
                material
            };
            put(FACES + i, surface | f.uv << 31);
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
        world: &World<'a>,
        layout: &Layout,
        materials: &[u32],
    ) -> Result<&[Draw], Error> {
        if self.revision.is_some() || self.lost.load(Ordering::Acquire) {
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
        self.fence()?;
        self.exchange();
        self.revision = Some(world.revision());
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

    /// Fence the dirty ranges, commit the query world and update draw tags in the same exclusive step.
    pub fn publish(
        &mut self,
        pending: Pending<'_, 'a>,
        tiles: &[Tile],
        materials: &[u32],
        frame: Upload,
        apply: impl FnOnce(&[(usize, Draw)], &[(u64, bool)], &[(u64, usize)]),
    ) -> Result<Revision<'a>, Error> {
        if self.lost.load(Ordering::Acquire) || !(frame.authorized)() {
            return Err(Error::Unavailable);
        }
        if Some(pending.current().revision()) != self.revision || tiles.len() != self.active.len() {
            return Err(Error::Stale);
        }
        if frame.anchors.len() > self.visibility.capacity() {
            return Err(Error::Capacity);
        }
        self.visibility.clear();
        self.visibility.extend(pending.anchors(frame.anchors));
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
        self.fence()?;
        if !(frame.authorized)() {
            return Err(Error::Cancelled);
        }
        let committed = pending.commit(self.next.len(), frame.occupants)?;
        self.exchange();
        self.revision = Some(committed);
        for &(id, slot) in &self.switched {
            for detail in &mut self.details {
                detail.commit(id, slot);
            }
        }
        apply(&self.next, &self.visibility, &self.switched);
        Ok(committed)
    }
}
