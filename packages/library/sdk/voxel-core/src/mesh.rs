use crate::{Brick, CELLS, Cuboid, Error, Mask, Palette, State, WORDS};
use alloc::vec::Vec;

pub type Quad = [u32; 2];
const STRIDE: [usize; 3] = [1, 256, 16];

#[derive(Clone, Copy)]
struct Direction {
    face: usize,
    axis: usize,
    u: usize,
    v: usize,
    high: bool,
}

impl Direction {
    fn new(face: usize) -> Self {
        let axis = face / 2;
        let u = if axis == 0 { 2 } else { 0 };
        Self {
            face,
            axis,
            u,
            v: 3 - axis - u,
            high: face % 2 == 1,
        }
    }

    // Four X rows per word. Wrap only the lanes crossing the outer brick plane.
    fn adjacent(self, m: &Mask, halo: &Mask, w: usize) -> u64 {
        let x0 = 0x0001_0001_0001_0001_u64;
        match self.face {
            0 => (m[w] << 1 & !x0) | (halo[w] >> 15 & x0),
            1 => (m[w] >> 1 & !(x0 << 15)) | ((halo[w] & x0) << 15),
            2 => {
                if w < 4 {
                    halo[w + 60]
                } else {
                    m[w - 4]
                }
            }
            3 => {
                if w >= 60 {
                    halo[w - 60]
                } else {
                    m[w + 4]
                }
            }
            4 => {
                m[w] << 16
                    | if w.is_multiple_of(4) {
                        halo[w + 3]
                    } else {
                        m[w - 1]
                    } >> 48
            }
            _ => m[w] >> 16 | if w % 4 == 3 { halo[w - 3] } else { m[w + 1] } << 48,
        }
    }

    fn neighbor(self, i: usize) -> (bool, usize) {
        let s = STRIDE[self.axis];
        let border = i / s % 16 == if self.high { 15 } else { 0 };
        let j = if border { 15 * s } else { s };
        (border, if self.high != border { i + j } else { i - j })
    }

    fn pack(self, i: usize, plane: u8, r: Rect, key: u16) -> Quad {
        let mut p = [i % 16, i / 256, i / 16 % 16].map(|v| (v * 64) as u32);
        p[self.axis] += u32::from(plane) - u32::from(self.high);
        p[self.u] += r.x;
        p[self.v] += r.y;
        [
            p[0] | p[1] << 10 | p[2] << 20 | (self.axis as u32) << 30,
            (r.w - 1) | (r.h - 1) << 10 | u32::from(self.high) << 20 | u32::from(key) << 21,
        ]
    }

    fn rect(self, b: &Cuboid) -> Rect {
        let [x, y] = [self.u, self.v].map(|a| u32::from(b.low[a]));
        Rect {
            x,
            y,
            w: u32::from(b.high[self.u]) - x,
            h: u32::from(b.high[self.v]) - y,
        }
    }
}

#[derive(Clone, Copy)]
struct Rect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

impl Rect {
    fn bits(self) -> u64 {
        (u64::MAX >> (64 - self.w)) << self.x
    }
    fn rows(self) -> core::ops::Range<usize> {
        self.y as usize..(self.y + self.h) as usize
    }
    fn whole(self) -> bool {
        self.w == 64 && self.h == 64
    }
}

enum Coverage {
    Clear,
    Partial,
    Hidden,
}

struct Surface<'a> {
    palette: &'a Palette,
    state: &'a State,
}

impl<'a> Surface<'a> {
    fn at(brick: &'a Brick, i: usize) -> Option<Self> {
        Some(Self {
            palette: &brick.palette,
            state: brick.at(i)?,
        })
    }
}

/// One worker owns one staging buffer. The caller's page is untouched on any refusal.
pub struct Mesher {
    staged: Vec<Quad>,
    pub(super) dense: usize,
    ordinary: usize,
    pub(super) fractions: Vec<f32>,
    keys: [u16; CELLS],
    rows: [u64; 64],
}

impl Mesher {
    pub fn new(capacity: usize) -> Result<Self, Error> {
        let mut staged = Vec::new();
        staged
            .try_reserve_exact(capacity)
            .map_err(|_| Error::Capacity)?;
        Ok(Self {
            staged,
            dense: 0,
            ordinary: capacity,
            fractions: Vec::with_capacity(63),
            keys: [0; CELLS],
            rows: [0; 64],
        })
    }

    pub fn mesh(
        &mut self,
        brick: &Brick,
        neighbors: [Option<&Brick>; 6],
        out: &mut [Quad],
    ) -> Result<usize, Error> {
        if neighbors
            .iter()
            .flatten()
            .any(|n| n.palette.fractions != brick.palette.fractions)
        {
            return Err(Error::Palette);
        }
        let quads = self.build(brick, neighbors)?;
        out.get_mut(..quads.len())
            .ok_or(Error::Capacity)?
            .copy_from_slice(quads);
        Ok(quads.len())
    }

    // Stable counting scatter from the existing direction-ordered staging buffer.
    // Glass stays in emission order for blending.
    pub(super) fn page(
        &mut self,
        brick: &Brick,
        neighbors: [Option<&Brick>; 6],
        out: &mut Vec<Quad>,
    ) -> Result<[u32; 13], Error> {
        self.build(brick, neighbors)?;
        self.reserve(out, self.staged.len())?;
        let quads = &self.staged;
        let bucket = |[lo, hi]: Quad| {
            let group = brick.palette.faces[(hi >> 21) as usize].rule.min(2);
            (6 * group
                + if group == 2 {
                    0
                } else {
                    2 * (lo >> 30) + ((hi >> 20) & 1)
                }) as usize
        };
        let mut ends = [0u32; 13];
        for &q in quads {
            ends[bucket(q)] += 1;
        }
        let mut start = 0;
        for end in &mut ends {
            let n = *end;
            *end = start;
            start += n;
        }
        out.resize(quads.len(), [0; 2]);
        for &q in quads {
            let cursor = &mut ends[bucket(q)];
            out[*cursor as usize] = q;
            *cursor += 1;
        }
        Ok(ends)
    }

    pub(super) fn capacity(&self) -> usize {
        self.staged.capacity()
    }

    pub(super) fn release(&mut self, out: &mut Vec<Quad>) {
        if out.capacity() > self.ordinary {
            *out = Vec::new();
            self.dense += 1;
        }
    }

    // Only a buffer crossing the ordinary tier consumes a second slot.
    // Exact growth also prevents clone_from from doubling a sparse allocation.
    pub(super) fn reserve(&mut self, out: &mut Vec<Quad>, count: usize) -> Result<(), Error> {
        if count <= self.ordinary {
            self.release(out);
        }
        let grow = count > self.ordinary && out.capacity() <= self.ordinary;
        if grow && self.dense == 0 {
            return Err(Error::Capacity);
        }
        out.clear();
        out.try_reserve_exact(count).map_err(|_| Error::Capacity)?;
        self.dense -= usize::from(grow);
        Ok(())
    }

    fn build(&mut self, brick: &Brick, neighbors: [Option<&Brick>; 6]) -> Result<&[Quad], Error> {
        self.staged.clear();
        for (face, halo) in neighbors.into_iter().enumerate() {
            self.direction(brick, halo, Direction::new(face))?;
        }
        Ok(&self.staged)
    }

    fn emit(&mut self, q: Quad) -> Result<(), Error> {
        if self.staged.len() == self.staged.capacity() {
            if self.dense == 0 || self.staged.len() != self.ordinary {
                return Err(Error::Capacity);
            }
            self.staged
                .try_reserve_exact(self.ordinary)
                .map_err(|_| Error::Capacity)?;
        }
        self.staged.push(q);
        Ok(())
    }

    fn direction(
        &mut self,
        brick: &Brick,
        halo: Option<&Brick>,
        d: Direction,
    ) -> Result<(), Error> {
        let grid = &brick.grid;
        let edge = halo.map_or(&[0; WORDS], |b| &b.grid.opaque);
        let occupied = halo.map_or(&[0; WORDS], |b| &b.grid.occupied);
        let mut mask = [0; WORDS];
        for (w, word) in mask.iter_mut().enumerate() {
            let blocked = d.adjacent(&grid.opaque, edge, w);
            let empty = !d.adjacent(&grid.occupied, occupied, w);
            let exposed = grid.opaque[w] & empty;
            // A partial cell may own interior planes even beside a full wall.
            let mut candidates = grid.occupied[w] & !(blocked & grid.opaque[w]);
            while candidates != 0 {
                let bit = candidates.trailing_zeros();
                candidates &= candidates - 1;
                let i = w * 64 + bit as usize;
                if exposed & (1 << bit) != 0 {
                    self.keys[i] = brick.at(i).expect("occupied").boxes[0].faces[d.face];
                    *word |= 1 << bit;
                } else if let Some(key) = self.cell(brick, halo, d, i)? {
                    self.keys[i] = key;
                    *word |= 1 << bit;
                }
            }
        }
        self.merge(&mut mask, d)
    }

    fn cell(
        &mut self,
        brick: &Brick,
        halo: Option<&Brick>,
        d: Direction,
        i: usize,
    ) -> Result<Option<u16>, Error> {
        let (border, j) = d.neighbor(i);
        let other = if border { halo } else { Some(brick) }.and_then(|b| Surface::at(b, j));
        let own = Surface::at(brick, i).expect("validated occupancy");
        if own.state.covered {
            return Ok(None);
        }
        let mut whole = None;
        for b in &own.state.boxes {
            let plane = if d.high { b.high } else { b.low }[d.axis];
            let outer = plane == if d.high { 64 } else { 0 };
            if outer && other.as_ref().is_some_and(|s| s.state.opaque) {
                continue;
            }
            let key = b.faces[d.face];
            let r = d.rect(b);
            let cover = if outer { other.as_ref() } else { Some(&own) };
            let rule = own.palette.faces[key as usize].rule;
            let touching = if outer { 64 - plane } else { plane };
            let coverage = cover.map_or(Coverage::Clear, |s| {
                self.clip(
                    d,
                    r,
                    s,
                    own.palette,
                    touching,
                    if outer { Some(rule) } else { None },
                )
            });
            match coverage {
                Coverage::Hidden => (),
                Coverage::Partial => self.fragments(d, i, plane, r, key)?,
                Coverage::Clear if outer && r.whole() => whole = Some(key),
                Coverage::Clear => self.emit(d.pack(i, plane, r, key))?,
            }
        }
        Ok(whole)
    }

    // Subtract only actual contact rectangles, in coordinate ranks, without voxelising a volume.
    fn clip(
        &mut self,
        d: Direction,
        r: Rect,
        s: &Surface,
        target: &Palette,
        plane: u8,
        rule: Option<u32>,
    ) -> Coverage {
        let mut clipped = false;
        for b in &s.state.boxes {
            if (if d.high { b.low } else { b.high })[d.axis] != plane {
                continue;
            }
            let key = b.faces[d.face ^ 1];
            let other = s.palette.faces[key as usize].rule;
            if rule.is_some_and(|own| other != 0 && (own < 2 || own != other)) {
                continue;
            }
            // Page::mesh has already united the touching ranks. Translate
            // only contacting rectangles, without allocating a halo brick.
            let cut = if core::ptr::eq(s.palette, target) || s.palette.fractions == target.fractions
            {
                d.rect(b)
            } else {
                let map = |r| crate::compact::rank(s.palette, &target.fractions, r);
                d.rect(&Cuboid {
                    low: b.low.map(map),
                    high: b.high.map(map),
                    ..*b
                })
            };
            let lo = r.y.max(cut.y);
            let hi = (r.y + r.h).min(cut.y + cut.h);
            if lo >= hi || r.bits() & cut.bits() == 0 {
                continue;
            }
            if hi - lo == r.h && r.bits() & !cut.bits() == 0 {
                return Coverage::Hidden;
            }
            if !clipped {
                self.rows[r.rows()].fill(r.bits());
                clipped = true;
            }
            for y in lo..hi {
                self.rows[y as usize] &= !cut.bits();
            }
        }
        if clipped {
            Coverage::Partial
        } else {
            Coverage::Clear
        }
    }

    fn fragments(
        &mut self,
        d: Direction,
        i: usize,
        plane: u8,
        r: Rect,
        key: u16,
    ) -> Result<(), Error> {
        for y in r.rows() {
            while self.rows[y] != 0 {
                let x = self.rows[y].trailing_zeros();
                let w = (self.rows[y] >> x).trailing_ones();
                let mut patch = Rect {
                    x,
                    y: y as u32,
                    w,
                    h: 0,
                };
                let bits = patch.bits();
                for row in &mut self.rows[y..r.rows().end] {
                    if *row & bits != bits {
                        break;
                    }
                    *row &= !bits;
                    patch.h += 1;
                }
                self.emit(d.pack(i, plane, patch, key))?;
            }
        }
        Ok(())
    }

    fn merge(&mut self, mask: &mut Mask, d: Direction) -> Result<(), Error> {
        let du = STRIDE[d.u];
        let dv = STRIDE[d.v];
        for word in 0..WORDS {
            while mask[word] != 0 {
                let i = word * 64 + mask[word].trailing_zeros() as usize;
                let key = self.keys[i];
                let same =
                    |j: usize, m: &Mask| m[j / 64] >> (j % 64) & 1 != 0 && self.keys[j] == key;
                let mut w = 1;
                while w < 16 - i / du % 16 && same(i + w * du, mask) {
                    w += 1;
                }
                let mut h = 0;
                while h < 16 - i / dv % 16 && (0..w).all(|x| same(i + h * dv + x * du, mask)) {
                    for x in 0..w {
                        let j = i + h * dv + x * du;
                        mask[j / 64] &= !(1 << (j % 64));
                    }
                    h += 1;
                }
                let r = Rect {
                    x: 0,
                    y: 0,
                    w: (64 * w) as u32,
                    h: (64 * h) as u32,
                };
                self.emit(d.pack(i, if d.high { 64 } else { 0 }, r, key))?;
            }
        }
        Ok(())
    }
}
