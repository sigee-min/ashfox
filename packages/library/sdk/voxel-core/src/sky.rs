use crate::{light::position, *};
use alloc::{vec, vec::Vec};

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
    pub(crate) fn load(self, page: &mut transaction::Page<'a>) -> Result<usize, Error> {
        match self {
            Self::Unlit => Ok(0),
            Self::Structure { sky, size } => {
                match sky.len() {
                    1 => page.sky.to_mut().fill(sky[0]),
                    CELLS => page.sky = alloc::borrow::Cow::Borrowed(sky),
                    _ => return Err(Error::Length),
                }
                size.into_iter().try_fold(1usize, |n, x| {
                    if x <= 0 {
                        return Err(Error::Coordinate);
                    }
                    n.checked_mul(x as usize).ok_or(Error::Capacity)
                })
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
                Ok(0)
            }
        }
    }
}

// One reusable placement workspace. Structure sky is independent of adjacent
// placements. Work in local coordinates, then publish only changed light pages.
pub(crate) struct Sky {
    flags: Vec<u8>,
    values: Vec<u8>,
    queue: Vec<usize>,
}
impl Sky {
    pub fn new(n: usize, limit: usize) -> Result<Self, Error> {
        if n > limit {
            return Err(Error::Capacity);
        }
        Ok(Self {
            flags: vec![0; n],
            values: vec![0; n],
            queue: Vec::with_capacity(limit.min(n.saturating_mul(4))),
        })
    }
    fn seed(&mut self, [w, h, d]: [usize; 3]) {
        self.queue.clear();
        self.values.fill(0);
        for column in 0..w * d {
            let mut light = 255u8;
            for y in (0..h).rev() {
                let i = column + y * w * d;
                if self.flags[i] & 2 != 0 {
                    break;
                }
                if self.flags[i] & 4 != 0 {
                    light = light.saturating_sub(56).max(64);
                }
                self.values[i] = light;
                self.queue.push(i);
            }
        }
    }
    fn solve(&mut self, size: [usize; 3], cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        self.seed(size);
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
fn index(p: [i32; 3], size: [i32; 3]) -> Option<usize> {
    if (0..3).any(|a| p[a] < 0 || p[a] >= size[a]) {
        return None;
    }
    Some(p[0] as usize + size[0] as usize * (p[2] as usize + size[2] as usize * p[1] as usize))
}
impl World<'_> {
    pub(crate) fn flags(&self, id: u16) -> u8 {
        if id == 0 {
            0
        } else {
            self.blocks[id as usize - 1].surface.flags
        }
    }
    pub(crate) fn relight(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        let mut previous = None;
        for n in 0..self.edits.len() {
            let e = self.edits[n];
            if previous == Some(e.cell.0) || (self.flags(e.before) ^ self.flags(e.after)) & 6 == 0 {
                continue;
            }
            previous = Some(e.cell.0);
            let start = self.tiles[..self.baked].partition_point(|t| t.placement.id < e.cell.0);
            let end = self.tiles[..self.baked].partition_point(|t| t.placement.id <= e.cell.0);
            let Lighting::Structure { size, .. } = self.tiles[start].lighting else {
                continue;
            };
            if self.tiles[start..end].iter().any(|t| t.base.is_none()) {
                return Err(Error::Unavailable);
            }
            self.sky.flags.fill(0);
            for t in start..end {
                let key = self.tiles[t].index();
                for j in 0..CELLS {
                    let id = self.page(t).ids[j];
                    if id == 0 {
                        continue;
                    }
                    let idx = index(position(key, j).1, size).ok_or(Error::Coordinate)?;
                    self.sky.flags[idx] = self.flags(id);
                }
            }
            self.sky.solve(size.map(|x| x as usize), cancel)?;
            for t in start..end {
                let key = self.tiles[t].index();
                for j in 0..CELLS {
                    let Some(idx) = index(position(key, j).1, size) else {
                        continue;
                    };
                    let v = self.sky.values[idx];
                    if self.page(t).sky[j] != v {
                        self.touch(t, false)?.sky.to_mut()[j] = v
                    }
                }
            }
        }
        Ok(())
    }
}
