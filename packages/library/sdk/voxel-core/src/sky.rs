use crate::*;
use alloc::{collections::BTreeSet, vec, vec::Vec};

impl<'a> Lighting<'a> {
    pub(crate) fn load(self, page: &mut subscriber::Page<'a>) -> Result<(), Error> {
        match self {
            Self::Unlit => Ok(()),
            Self::Structure { sky, size, .. } => {
                match sky.len() {
                    1 => page.sky.to_mut().fill(sky[0]),
                    CELLS => page.sky = alloc::borrow::Cow::Borrowed(sky),
                    _ => return Err(Error::Length),
                }
                if size.into_iter().any(|x| x <= 0) {
                    return Err(Error::Coordinate);
                }
                Ok(())
            }
            Self::Ground(bytes) => {
                if bytes.len() != 2 && bytes.len() != 4 * CELLS {
                    return Err(Error::Length);
                }
                if bytes
                    .chunks_exact(2)
                    .any(|p| u16::from_le_bytes([p[0], p[1]]) > 0x1fff)
                {
                    return Err(Error::Invalid);
                }
                page.ground = Some(Vec::new());
                Ok(())
            }
        }
    }
}

// One bounded local solve per affected brick. Only direct shafts and
// currently open world neighbours are sources, never the previous flood.
struct Sky {
    flags: Vec<u8>,
    values: Vec<u8>,
    queue: Vec<usize>,
}
impl Sky {
    fn new(n: usize, limit: usize) -> Result<Self, Error> {
        if n > limit {
            return Err(Error::Capacity);
        }
        Ok(Self {
            flags: vec![0; n],
            values: vec![0; n],
            queue: Vec::with_capacity(limit.min(n.saturating_mul(4))),
        })
    }
    fn seed(
        &mut self,
        world: &Projection,
        id: u64,
        origin: [i32; 3],
        [w, h, d]: [usize; 3],
        levels: &BTreeSet<i32>,
        sides: &[u64],
    ) -> Result<(), Error> {
        self.queue.clear();
        // Skip absent storeys above the solve window. Within it, air still
        // transmits sideways and must participate in the flood.
        let top = origin[1] + h as i32;
        let above = levels.range(top / 16..).flat_map(|&layer| {
            let y = layer * 16;
            y.max(top)..y.saturating_add(16)
        });
        for (column, &open) in sides.iter().enumerate() {
            let mut light = 255u8;
            let x = origin[0] + (column % w) as i32;
            let z = origin[2] + (column / w) as i32;
            let mut source = Ok(None);
            for y in (origin[1]..top).chain(above.clone()).rev() {
                let (key, j) = Cell(id, [x, y, z]).address();
                if y % 16 == 15 || y == top - 1 {
                    source = world.lookup(key);
                }
                let flags = match source {
                    Ok(Some(t)) => world.flags(world.page(t).ids[j]),
                    Ok(None) => 0,
                    Err(Error::Unavailable) => 2,
                    Err(e) => return Err(e),
                };
                if flags & 2 != 0 {
                    light = 0;
                }
                if light > 0 && flags & 4 != 0 {
                    light = light.saturating_sub(56).max(64);
                }
                let row = (y - origin[1]) as usize;
                if row >= h {
                    continue;
                }
                let i = column + row * w * d;
                self.flags[i] = flags;
                self.values[i] = if flags & 2 == 0 && open & (1 << row) != 0 {
                    light.max(223)
                } else {
                    light
                };
                if self.values[i] > 0 {
                    self.queue.push(i);
                }
            }
        }
        Ok(())
    }
    fn solve(&mut self, size: [usize; 3], cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        let [w, _, d] = size;
        let mut n = 0;
        while n < self.queue.len() {
            if n.is_multiple_of(256) && cancel() {
                return Err(Error::Cancelled);
            }
            let i = self.queue[n];
            n += 1;
            let level = self.values[i];
            if level <= 28 {
                continue;
            }
            for (axis, step) in [1, w * d, w].into_iter().enumerate() {
                let coordinate = i / step % size[axis];
                for high in [false, true] {
                    if if high {
                        coordinate + 1 == size[axis]
                    } else {
                        coordinate == 0
                    } {
                        continue;
                    }
                    let j = if high { i + step } else { i - step };
                    let next = level.saturating_sub(if axis == 1 && !high { 16 } else { 32 });
                    if self.flags[j] & 2 == 0 && self.values[j] < next {
                        if self.queue.len() == self.queue.capacity() {
                            return Err(Error::Capacity);
                        }
                        self.values[j] = next;
                        self.queue.push(j);
                    }
                }
            }
        }
        Ok(())
    }
}
// A direct shaft can change down to the floor. A flood step needs more
// than 28 units and spends 32 laterally or upward, 16 downward. Recompute
// the affected seven-cell band with a second band of independent sources.
const REACH: i32 = 7;
const DOWN: i32 = 14;

impl Projection<'_> {
    pub(crate) fn flags(&self, id: u16) -> u8 {
        if id == 0 {
            0
        } else {
            self.blocks[id as usize - 1].surface.flags
        }
    }
    // A covered exterior face can still see side light. Flood only the
    // requested horizontal slices, sharing one world window across heights.
    pub(crate) fn shade_openings(
        &self,
        tile: Tile,
        pending: bool,
        left: &mut usize,
        samples: &mut [usize],
        sky: &mut [u8],
    ) -> Result<(), Error> {
        const PAD: usize = REACH as usize;
        const SIDE: usize = 18 + 2 * PAD;
        let [x, y, z] = tile.key.map(|n| n * 16);
        let mut columns = Vec::with_capacity(SIDE * SIDE);
        for j in 0..SIDE * SIDE {
            let offset =
                |n: i32, k: usize| n.checked_add(k as i32 - REACH - 1).ok_or(Error::Coordinate);
            let point =
                tile.placement
                    .world_cell([offset(x, j % SIDE)?, y, offset(z, j / SIDE)?])?;
            columns.push(self.boundary_mask(point, pending, left)?);
        }
        let mut light = Sky::new(columns.len(), *left)?;
        samples.sort_unstable();
        for row in samples.chunk_by(|a, b| a / 324 == b / 324) {
            *left = left.checked_sub(columns.len()).ok_or(Error::Capacity)?;
            let pair = 3 << (2 * (row[0] / 324 - 1));
            light.queue.clear();
            for (i, mask) in columns.iter().enumerate() {
                light.flags[i] = if mask.closed & pair != 0 { 2 } else { 0 };
                light.values[i] = if mask.covered & pair == 0 {
                    light.queue.push(i);
                    255
                } else {
                    0
                };
            }
            light.solve([SIDE, 1, SIDE], &mut || false)?;
            for &sample in row.iter() {
                let j = sample % 18 + PAD + SIDE * (sample / 18 % 18 + PAD);
                sky[sample] = light.values[j] & 254;
            }
        }
        Ok(())
    }

    fn sky_targets(&self, initial: bool) -> Result<BTreeSet<usize>, Error> {
        let mut targets = BTreeSet::new();
        if initial {
            for (i, t) in self.tiles.iter().enumerate() {
                if t.base.is_some() && matches!(t.lighting, Lighting::Structure { .. }) {
                    targets.insert(i);
                }
            }
            return Ok(targets);
        }
        let mut left = self.budget.steps;
        for e in &self.edits {
            let Some(i) = self.lookup(e.cell.address().0)? else {
                continue;
            };
            let source = self.tiles[i];
            if matches!(source.lighting, Lighting::Unlit) {
                continue;
            }
            let changed = (self.flags(e.before) ^ self.flags(e.after)) & 6 != 0;
            let obstruction =
                SkyMask::opaque(self.blocks, e.before) != SkyMask::opaque(self.blocks, e.after);
            if !changed && !obstruction {
                continue;
            }
            let [x, y, z] = source.placement.world_cell(e.cell.1)?;
            let span =
                |n: i32| (n.saturating_sub(REACH + 1) >> 4)..=(n.saturating_add(REACH + 1) >> 4);
            for a in span(x) {
                for b in span(z) {
                    for &j in self.occluders.placed.get(&[a, b]).into_iter().flatten() {
                        left = left.checked_sub(1).ok_or(Error::Capacity)?;
                        let Some(other) = self.tile(j) else { continue };
                        let Lighting::Structure { size, .. } = other.lighting else {
                            continue;
                        };
                        let local = other.placement.id == source.placement.id;
                        if !(if local { changed } else { obstruction }) {
                            continue;
                        }
                        let low = other.key.map(|v| v * 16);
                        let high = [0, 1, 2].map(|k| (low[k] + 15).min(size[k] - 1));
                        let p = other.placement.world_cell(low)?;
                        let q = other.placement.world_cell(high)?;
                        // Both local and boundary shafts extend down to the floor.
                        if p[1] > y.saturating_add(2 * REACH + 1) {
                            continue;
                        }
                        let distance =
                            |k: usize, n: i32| n.abs_diff(n.clamp(p[k].min(q[k]), p[k].max(q[k])));
                        if distance(0, x).saturating_add(distance(2, z)) <= (REACH + 1) as u32 {
                            targets.insert(j);
                        }
                    }
                }
            }
        }
        Ok(targets)
    }

    pub(crate) fn relight(
        &mut self,
        initial: bool,
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<(), Error> {
        let mut sky = None;
        for i in self.sky_targets(initial)? {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let t = self.tiles[i];
            let Lighting::Structure { size, .. } = t.lighting else {
                continue;
            };
            let start = t.key.map(|v| v * 16);
            if (0..3).any(|a| !(0..size[a]).contains(&start[a])) {
                return Err(Error::Coordinate);
            }
            let end = [0, 1, 2].map(|a| start[a].saturating_add(16).min(size[a]));
            let origin = start.map(|v| (v - REACH).max(0));
            let dim = [0, 1, 2].map(|a| {
                (end[a]
                    .saturating_add(if a == 1 { DOWN } else { REACH })
                    .min(size[a])
                    - origin[a]) as usize
            });
            let [w, h, d] = dim;
            let mut sides = vec![0u64; w * d];
            let mut blocked = false;
            let mut left = self.budget.steps;
            for (col, bits) in sides.iter_mut().enumerate() {
                let x = origin[0] + (col % w) as i32;
                let z = origin[2] + (col / w) as i32;
                for [a, b] in [[x - 1, z], [x + 1, z], [x, z - 1], [x, z + 1]] {
                    if a >= 0 && a < size[0] && b >= 0 && b < size[2] {
                        continue;
                    }
                    for row in (0..h).step_by(32) {
                        let point = t.placement.world_cell([a, origin[1] + row as i32, b])?;
                        let mask = self.boundary_mask(point, !initial, &mut left)?.covered;
                        for j in 0..32.min(h - row) {
                            if mask & (3 << (j * 2)) == 0 {
                                *bits |= 1 << (row + j);
                            } else {
                                blocked = true
                            }
                        }
                    }
                }
            }
            if initial && !blocked {
                continue;
            }
            let id = t.placement.id;
            let first = self.tiles[..self.baked].partition_point(|p| p.placement.id < id);
            let levels = self.tiles[first..self.baked]
                .iter()
                .take_while(|p| p.placement.id == id)
                .filter(|p| p.key[0].abs_diff(t.key[0]) <= 1 && p.key[2].abs_diff(t.key[2]) <= 1)
                .map(|p| p.key[1])
                .collect();
            let count = w * h * d;
            if sky.as_ref().is_none_or(|s: &Sky| s.values.len() < count) {
                sky = Some(Sky::new(count, self.budget.steps)?);
            }
            let s = sky.as_mut().unwrap();
            s.seed(self, id, origin, dim, &levels, &sides)?;
            s.solve(dim, cancel)?;
            let page = if initial {
                &mut self.live[i]
            } else {
                self.touch(i, false)?
            };
            for y in start[1]..end[1] {
                for z in start[2]..end[2] {
                    for x in start[0]..end[0] {
                        let j = Cell(id, [x, y, z]).address().1;
                        let [a, b, c] =
                            [0, 1, 2].map(|axis| ([x, y, z][axis] - origin[axis]) as usize);
                        let k = a + w * (c + d * b);
                        if page.sky[j] != s.values[k] {
                            page.sky.to_mut()[j] = s.values[k];
                        }
                    }
                }
            }
        }
        Ok(())
    }
}
