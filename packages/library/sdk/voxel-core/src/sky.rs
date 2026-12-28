use crate::*;
use alloc::{collections::BTreeSet, vec, vec::Vec};

#[derive(Clone, Copy, Default)]
pub struct Surface {
    pub flags: u8,
    pub albedo: [f32; 3],
}

#[derive(Clone, Copy)]
pub enum Lighting<'a> {
    Unlit,
    Structure { sky: &'a [u8], size: [i32; 3] },
    Ground(&'a [u8]),
}
impl<'a> Lighting<'a> {
    pub(crate) fn load(self, page: &mut transaction::Page<'a>) -> Result<(), Error> {
        match self {
            Self::Unlit => Ok(()),
            Self::Structure { sky, size } => {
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

// One reusable placement workspace. Structure sky is independent of adjacent
// placements. Work in local coordinates, then publish only changed light pages.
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
        world: &World,
        id: u64,
        origin: [i32; 3],
        [w, h, d]: [usize; 3],
        levels: &BTreeSet<i32>,
    ) -> Result<(), Error> {
        self.queue.clear();
        // Skip absent storeys above the solve window. Within it, air still
        // transmits sideways and must participate in the flood.
        let top = origin[1] + h as i32;
        let above = levels.range(top / 16..).flat_map(|&layer| {
            let y = layer * 16;
            y.max(top)..y.saturating_add(16)
        });
        for column in 0..w * d {
            let mut light = 255u8;
            let x = origin[0] + (column % w) as i32;
            let z = origin[2] + (column / w) as i32;
            let mut source = None;
            for y in (origin[1]..top).chain(above.clone()).rev() {
                let (key, j) = Cell(id, [x, y, z]).address();
                if y % 16 == 15 || y == top - 1 {
                    source = world.lookup(key)?;
                }
                let flags = source.map_or(0, |t| world.flags(world.page(t).ids[j]));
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
                self.values[i] = light;
                if light > 0 {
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

impl World<'_> {
    pub(crate) fn flags(&self, id: u16) -> u8 {
        if id == 0 {
            0
        } else {
            self.blocks[id as usize - 1].surface.flags
        }
    }
    pub(crate) fn relight(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        let mut sky = None;
        for n in 0..self.edits.len() {
            let e = self.edits[n];
            if (self.flags(e.before) ^ self.flags(e.after)) & 6 == 0 {
                continue;
            }
            let (key, _) = e.cell.address();
            let Some(t) = self.lookup(key)? else { continue };
            let Lighting::Structure { size, .. } = self.tiles[t].lighting else {
                continue;
            };
            let Cell(id, [x, y, z]) = e.cell;
            if (0..3).any(|a| !(0..size[a]).contains(&e.cell.1[a])) {
                return Err(Error::Coordinate);
            }
            let levels: BTreeSet<_> = self.tiles[..self.baked]
                .iter()
                .filter(|t| {
                    t.placement.id == id
                        && t.key[0].abs_diff(key.1[0]) <= 1
                        && t.key[2].abs_diff(key.1[2]) <= 1
                })
                .map(|t| t.key[1])
                .collect();
            let left = (x - 2 * REACH).max(0);
            let back = (z - 2 * REACH).max(0);
            let w = x.saturating_add(2 * REACH + 1).min(size[0]) - left;
            let d = z.saturating_add(2 * REACH + 1).min(size[2]) - back;
            let last = y.saturating_add(REACH + 1).min(size[1]);
            for &layer in levels.range(0..=(last - 1) / 16).rev() {
                if cancel() {
                    return Err(Error::Cancelled);
                }
                let low = layer * 16;
                let high = low.saturating_add(16).min(last);
                let bottom = (low - REACH).max(0);
                let height = high.saturating_add(DOWN).min(size[1]) - bottom;
                let dim = [w as usize, height as usize, d as usize];
                let count = dim.into_iter().product();
                if sky.as_ref().is_none_or(|s: &Sky| s.values.len() < count) {
                    sky = Some(Sky::new(count, self.budget.steps)?);
                }
                let s = sky.as_mut().unwrap();
                let origin = [left, bottom, back];
                s.seed(self, id, origin, dim, &levels)?;
                s.solve(dim, cancel)?;
                for b in (z - REACH).max(0)..z.saturating_add(REACH + 1).min(size[2]) {
                    for a in (x - REACH).max(0)..x.saturating_add(REACH + 1).min(size[0]) {
                        for v in low..high {
                            let (key, j) = Cell(id, [a, v, b]).address();
                            let Some(i) = self.lookup(key)? else { continue };
                            let at = (a - left + w * ((b - back) + d * (v - bottom))) as usize;
                            if self.page(i).sky[j] != s.values[at] {
                                self.touch(i, false)?.sky.to_mut()[j] = s.values[at];
                            }
                        }
                    }
                }
            }
        }
        Ok(())
    }
}
