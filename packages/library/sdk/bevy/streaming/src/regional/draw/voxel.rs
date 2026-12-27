//! One arena per resident generation. A mesh tag selects one of two geometry
//! ranges and independently one of two light ranges. Never overwrite a range
//! referenced by the current picture. Bevy owns view, shadow and depth draws.
use ashfox_voxel_core::{
    Anchor, Bounds, Brick, CELLS, Error, Pending, Quad, Revision, Tile, World,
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
const LIGHT_WORDS: usize = CELLS / 4;

#[derive(Clone, Copy, Default)]
pub struct Draw {
    pub address: u32,
    pub counts: [u32; GROUPS],
    light: usize,
}
impl Draw {
    pub fn tag(&self, group: usize) -> MeshTag {
        MeshTag::new(((self.address + 4 * group as u32) << 1) | self.light as u32)
    }
}

pub struct Arena<'a> {
    pub buffer: Buffer,
    stride: usize,
    scratch: Vec<u8>,
    active: Vec<Draw>,
    next: Vec<(usize, Draw)>,
    visibility: Vec<(u64, bool)>,
    lost: Arc<AtomicBool>,
    device: RenderDevice,
    queue: RenderQueue,
    revision: Option<Revision<'a>>,
}

pub struct Upload<'a> {
    pub anchors: &'a [Anchor],
    pub occupants: &'a [Bounds],
    pub authorized: &'a dyn Fn() -> bool,
}

impl<'a> Arena<'a> {
    pub fn new(
        device: &RenderDevice,
        queue: &RenderQueue,
        tiles: usize,
        quads: usize,
        anchors: usize,
        lost: Arc<AtomicBool>,
    ) -> Result<Self, Error> {
        let stride = quads
            .checked_mul(2)
            .and_then(|n| n.checked_add(QUADS + LIGHT_WORDS))
            .ok_or(Error::Capacity)?;
        let size = stride
            .checked_mul(tiles)
            .and_then(|n| n.checked_mul(8))
            .ok_or(Error::Capacity)? as u64;
        let limits = device.limits();
        if size == 0
            || size > limits.max_buffer_size
            || size > u64::from(limits.max_storage_buffer_binding_size)
            || size > u32::MAX as u64
            || lost.load(Ordering::Acquire)
        {
            return Err(Error::Capacity);
        }
        let buffer = device.create_buffer(&BufferDescriptor {
            label: Some("regional voxel pages"),
            size,
            usage: BufferUsages::STORAGE | BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Ok(Self {
            buffer,
            stride,
            scratch: vec![0; stride * 4],
            active: vec![Draw::default(); tiles],
            next: Vec::with_capacity(tiles),
            visibility: Vec::with_capacity(anchors),
            device: device.clone(),
            queue: queue.clone(),
            lost,
            revision: None,
        })
    }

    fn write(&self, word: usize, bytes: &[u8]) {
        if !bytes.is_empty() {
            self.queue
                .write_buffer(&self.buffer, word as u64 * 4, bytes);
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
        let base = tile * 2 * self.stride;
        let at = base + usize::from(old.address as usize == base) * (self.stride - LIGHT_WORDS);
        let light = base + 2 * (self.stride - LIGHT_WORDS);
        if quads.len() > (self.stride - LIGHT_WORDS - QUADS) / 2 {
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
            put(FACES + i, material | f.uv << 31);
        }
        for q in quads {
            let next = &mut cursor[group(q)];
            put(*next, q[0]);
            put(*next + 1, q[1]);
            *next += 2;
        }
        let end = HEADER + 1 + palette.fractions().len();
        self.write(at, &self.scratch[..4 * end]);
        self.write(
            at + FACES,
            &self.scratch[4 * FACES..4 * (FACES + palette.faces().len())],
        );
        self.write(at + QUADS, &self.scratch[4 * QUADS..4 * start]);
        Ok(Draw {
            address: at as u32,
            counts,
            light: old.light,
        })
    }

    fn light(&self, tile: usize, draw: &mut Draw, page: &[u8]) {
        draw.light ^= 1;
        self.write(
            (tile + 1) * 2 * self.stride - (2 - draw.light) * LIGHT_WORDS,
            page,
        );
    }

    pub fn populate(
        &mut self,
        world: &World<'a>,
        tiles: &[Tile],
        materials: &[&[u32]],
    ) -> Result<&[Draw], Error> {
        if self.revision.is_some() || self.lost.load(Ordering::Acquire) {
            return Err(Error::Unavailable);
        }
        if tiles.len() != self.active.len() || materials.len() != tiles.len() {
            return Err(Error::Invalid);
        }
        for (i, t) in tiles.iter().enumerate() {
            let Some((brick, quads)) = world.geometry(i) else {
                continue;
            };
            let mut draw = self.geometry(i, brick, quads, materials[i], t.placement.yaw())?;
            let mut page = [0; CELLS];
            for (j, level) in page.iter_mut().enumerate() {
                let offset = [j % 16, j / 256, j / 16 % 16];
                let cell = std::array::from_fn(|a| t.key[a] * 16 + offset[a] as i32);
                *level = world.light(ashfox_voxel_core::Cell(t.placement.id, cell))?;
            }
            self.light(i, &mut draw, &page);
            self.active[i] = draw;
        }
        self.fence()?;
        self.revision = Some(world.revision());
        Ok(&self.active)
    }

    pub fn publish(
        &mut self,
        pending: Pending<'_, 'a>,
        tiles: &[Tile],
        materials: &[&[u32]],
        frame: Upload,
        apply: impl FnOnce(&[(usize, Draw)], &[(u64, bool)]),
    ) -> Result<Revision<'a>, Error> {
        if self.lost.load(Ordering::Acquire) || !(frame.authorized)() {
            return Err(Error::Unavailable);
        }
        if Some(pending.current().revision()) != self.revision
            || tiles.len() != self.active.len()
            || materials.len() != tiles.len()
        {
            return Err(Error::Stale);
        }
        if frame.anchors.len() > self.visibility.capacity() {
            return Err(Error::Capacity);
        }
        self.visibility.clear();
        self.visibility.extend(pending.anchors(frame.anchors));
        self.next.clear();
        for (slot, d) in pending.dirty().iter().enumerate() {
            let i = d.tile;
            let mut draw = *self.active.get(i).ok_or(Error::Unavailable)?;
            if d.geometry {
                let (brick, quads) = pending.geometry(slot).ok_or(Error::Unavailable)?;
                draw = self.geometry(i, brick, quads, materials[i], tiles[i].placement.yaw())?;
            }
            let light = pending.light(slot).ok_or(Error::Unavailable)?;
            self.light(i, &mut draw, light);
            self.next.push((i, draw));
        }
        self.fence()?;
        if !(frame.authorized)() {
            return Err(Error::Cancelled);
        }
        let committed = pending.commit(self.next.len(), frame.occupants)?;
        for &(i, draw) in &self.next {
            self.active[i] = draw
        }
        self.revision = Some(committed);
        apply(&self.next, &self.visibility);
        Ok(committed)
    }
}
