use crate::{
    Brick, CELLS, Cell, Cuboid, Error, Mask, PageResource, PageStage, Palette, State, WORDS,
};
use alloc::vec::Vec;

/// Every record (including edge cuts) addresses four corner texels.
/// The portable terrain light table is 64 texels wide by 2048 rows.
pub const PAGE_RECORDS: usize = 64 * 2048 / 4;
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
    remaining: usize,
    limit: usize,
    pub(super) target: Option<(usize, Cell, PageStage)>,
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
            remaining: 0,
            limit: capacity,
            target: None,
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
        let raw = self.build(brick, neighbors)?.to_vec();
        self.conform(&raw, &mut [0; 13], Vec::new())?;
        let quads = &self.staged;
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

    pub(super) fn pooled(records: usize) -> Result<Self, Error> {
        let mut worker = Self::new(CELLS)?;
        worker.limit = PAGE_RECORDS;
        worker.remaining = records;
        Ok(worker)
    }

    fn refused(&self, resource: PageResource, required: usize, available: usize) -> Error {
        let Some((tile, brick, stage)) = self.target else {
            return Error::Capacity;
        };
        Error::BrickCapacity {
            tile,
            brick,
            stage,
            resource,
            required,
            available,
        }
    }

    pub(super) fn release(&mut self, out: &mut Vec<Quad>) {
        self.remaining += out.capacity();
        *out = Vec::new();
    }

    pub(super) fn reserve(&mut self, out: &mut Vec<Quad>, count: usize) -> Result<(), Error> {
        let available = self.remaining + out.capacity();
        if count > available {
            return Err(self.refused(PageResource::ResidentRecords, count, available));
        }
        if out.capacity() != count {
            self.release(out);
            out.try_reserve_exact(count).map_err(|_| Error::Capacity)?;
            self.remaining -= out.capacity();
        }
        out.clear();
        Ok(())
    }

    fn build(&mut self, brick: &Brick, neighbors: [Option<&Brick>; 6]) -> Result<&[Quad], Error> {
        self.staged.clear();
        for (face, halo) in neighbors.into_iter().enumerate() {
            self.direction(brick, halo, Direction::new(face))?;
        }
        Ok(&self.staged)
    }

    // Only a line with a splittable interval needs endpoints. A collision in
    // the coarse line mask costs an extra lookup but cannot create a cut.
    fn conform(
        &mut self,
        raw: &[Quad],
        ends: &mut [u32; 13],
        mut points: Vec<u64>,
    ) -> Result<(), Error> {
        let integer = points.iter().all(|p| p & 63 == 0)
            && raw.iter().all(|&[lo, hi]| {
                let axis = lo >> 30;
                axis == 3
                    || (lo & 0x03f0_fc3f == (63 * (hi >> 20 & 1)) << (axis * 10)
                        && hi & 0xfc3f == 0xfc3f)
            });
        let step = if integer { 64 } else { 1 };
        let mut needed = [0u64; 64];
        let slot = |line: u64| {
            let hash = (line >> 11).wrapping_mul(0x9e3779b97f4a7c15);
            ((hash >> 58) as usize, 1u64 << ((hash >> 52) & 63))
        };
        let splittable =
            |[lo, hi]: Quad| lo >> 30 != 3 && ((hi & 1023) >= step || (hi >> 10 & 1023) >= step);
        for &q in raw.iter().filter(|&&q| splittable(q)) {
            for (line, start, end) in edges(q) {
                if end - start > u64::from(step) {
                    let (i, bit) = slot(line);
                    needed[i] |= bit;
                }
            }
        }
        for &q in raw {
            if q[0] >> 30 == 3 {
                continue;
            }
            for (line, start, end) in edges(q) {
                let (i, bit) = slot(line);
                if needed[i] & bit != 0 {
                    points.extend([line | start, line | end]);
                }
            }
        }
        points.sort_unstable();
        points.dedup();
        self.staged.clear();
        let mut ranges = ends.iter_mut().peekable();
        for (index, &q) in raw.iter().enumerate() {
            while ranges.peek().is_some_and(|end| **end == index as u32) {
                *ranges.next().unwrap() = self.staged.len() as u32;
            }
            if q[0] >> 30 == 3 {
                continue;
            }
            let owner = self.staged.len();
            self.emit(q)?;
            if !splittable(q) {
                continue;
            }
            for (side, (line, start, end)) in edges(q).into_iter().enumerate() {
                if end - start <= u64::from(step) {
                    continue;
                }
                let lo = points.partition_point(|&v| v <= line + start);
                let mut prev = 0;
                for pair in points[lo..].chunks(2) {
                    if pair[0] >= line + end {
                        break;
                    }
                    let a = pair[0] - line - start;
                    let b = pair
                        .get(1)
                        .filter(|&&x| x < line + end)
                        .map_or(0, |&x| x - line - start);
                    let i = self.staged.len();
                    self.emit([
                        3 << 30 | (prev as u32) << 15 | (side as u32) << 13 | (i - owner) as u32,
                        (a | b << 10) as u32,
                    ])?;
                    quad_owner(&self.staged, i)?;
                    prev = b;
                }
            }
        }
        for end in ranges {
            *end = self.staged.len() as u32;
        }
        Ok(())
    }

    pub(super) fn finish(
        &mut self,
        out: &mut Vec<Quad>,
        ends: &mut [u32; 13],
        points: Vec<u64>,
    ) -> Result<(), Error> {
        self.conform(out, ends, points)?;
        self.reserve(out, self.staged.len())?;
        out.extend_from_slice(&self.staged);
        Ok(())
    }

    fn emit(&mut self, q: Quad) -> Result<(), Error> {
        let n = self.staged.len();
        if n == self.limit {
            return Err(self.refused(PageResource::Records, n + 1, self.limit));
        }
        if n == self.staged.capacity() {
            self.staged
                .try_reserve_exact(n.max(1).min(self.limit - n))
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

/// Resolve a page-local record, rejecting indirect owners and malformed cuts.
pub fn quad_owner(quads: &[Quad], i: usize) -> Result<Quad, Error> {
    let &[bits, cuts] = quads.get(i).ok_or(Error::Coordinate)?;
    if bits >> 30 != 3 {
        return Ok([bits, cuts]);
    }
    let back = (bits & 8191) as usize;
    let owner = quads[i.checked_sub(back).ok_or(Error::Coordinate)?];
    let side = bits >> 13 & 3;
    let span = (owner[1] >> ((side / 2) * 10) & 1023) + 1;
    let prev = bits >> 15 & 1023;
    let first = cuts & 1023;
    let second = cuts >> 10;
    if owner[0] >> 30 == 3
        || bits >> 25 & 31 != 0
        || prev >= first
        || first >= span
        || second != 0 && (first >= second || second >= span)
    {
        return Err(Error::Coordinate);
    }
    if back == 1 {
        if prev != 0 {
            return Err(Error::Coordinate);
        }
    } else {
        let [last, pair] = quads[i - 1];
        let prior_side = last >> 13 & 3;
        if last >> 30 != 3
            || (last & 8191) as usize + 1 != back
            || prior_side > side
            || if prior_side == side {
                prev == 0 || prev != pair >> 10
            } else {
                prev != 0
            }
        {
            return Err(Error::Coordinate);
        }
    }
    Ok(owner)
}

// Axis and two fixed 11-bit coordinates identify a line, including rank
// 1024 on the high brick boundary. The low 11 bits sort points along it.
fn edges([lo, hi]: Quad) -> [(u64, u64, u64); 4] {
    let d = Direction::new((lo >> 30) as usize * 2);
    let mut p = [lo, lo >> 10, lo >> 20].map(|x| u64::from(x & 1023));
    p[d.axis] += u64::from(hi >> 20 & 1);
    let mut q = p;
    q[d.u] += u64::from((hi & 1023) + 1);
    q[d.v] += u64::from((hi >> 10 & 1023) + 1);
    core::array::from_fn(|i| {
        let (u, v) = if i < 2 { (d.u, d.v) } else { (d.v, d.u) };
        let mut r = p;
        if i % 2 != 0 {
            r[v] = q[v];
        }
        let line = (u as u64) << 33 | r[(u + 1) % 3] << 22 | r[(u + 2) % 3] << 11;
        (line, p[u], q[u])
    })
}

// Translate only the fixed coordinates here. Along the shared line a
// neighbour may introduce an interior fraction absent from the destination.
#[derive(Default, PartialEq)]
pub(super) struct Boundary {
    pub points: Vec<u64>,
    pub missing: Vec<f32>,
}

impl Boundary {
    pub fn collect(
        &mut self,
        offset: [i32; 3],
        src: &crate::subscriber::Page,
        dst: &crate::subscriber::Page,
    ) {
        let source = src.brick.palette();
        let target = dst.brick.palette();
        let rank = |x: u64| {
            if x & 63 == 0 || source.fractions == target.fractions {
                return Some(x);
            }
            let f = crate::fraction(source, (x & 63) as u8);
            target
                .fractions
                .binary_search_by(|v| v.total_cmp(&f))
                .ok()
                .map(|i| (x & !63) + i as u64 + 1)
        };
        let map = |x: u64, d: i32| match (x, d) {
            (0, 1) => Some(1024),
            (1024, -1) => Some(0),
            (_, 0) => rank(x),
            _ => None,
        };
        // Reject rectangles away from the shared plane before enumerating
        // their four lines. For edge neighbours either plane is sufficient.
        let plane = offset.iter().position(|&v| v != 0).unwrap();
        let shift = plane * 10;
        for &q @ [lo, hi] in &src.quads {
            let normal = (lo >> 30) as usize;
            if normal == 3 {
                continue;
            }
            let low = (lo >> shift) & 1023;
            if offset[plane] > 0 {
                if low != 0 {
                    continue;
                }
            } else {
                let reach = if normal == plane {
                    hi >> 20 & 1
                } else if Direction::new(2 * normal).u == plane {
                    (hi & 1023) + 1
                } else {
                    (hi >> 10 & 1023) + 1
                };
                if low + reach != 1024 {
                    continue;
                }
            }
            for (line, start, end) in edges(q) {
                let axis = (line >> 33) as usize;
                if offset[axis] != 0 {
                    continue;
                }
                let Some(a) = map((line >> 22) & 2047, offset[(axis + 1) % 3]) else {
                    continue;
                };
                let Some(b) = map((line >> 11) & 2047, offset[(axis + 2) % 3]) else {
                    continue;
                };
                let key = (axis as u64) << 33 | a << 22 | b << 11;
                for x in [start, end] {
                    if let Some(t) = rank(x) {
                        self.points.push(key | t);
                    } else {
                        let f = crate::fraction(source, (x & 63) as u8);
                        let insertion =
                            target.fractions.partition_point(|&v| v < f) as u64 + (x & !63);
                        if !self.missing.contains(&f)
                            && dst.quads.iter().filter(|q| q[0] >> 30 != 3).any(|&q| {
                                edges(q)
                                    .iter()
                                    .any(|&(l, s, e)| l == key && s <= insertion && insertion < e)
                            })
                        {
                            self.missing.push(f);
                        }
                    }
                }
            }
        }
    }
    pub fn changed(
        src: &crate::subscriber::Page,
        old: &crate::subscriber::Page,
        dst: &crate::subscriber::Page,
        offset: [i32; 3],
    ) -> bool {
        let border = |page| {
            let mut b = Self::default();
            b.collect(offset, page, dst);
            b.points.sort_unstable();
            b.points.dedup();
            b
        };
        let a = border(src);
        let b = border(old);
        if a == b {
            return false;
        }
        if !a.missing.is_empty() {
            return true;
        }
        // Boundary vertices outside every destination interval cannot
        // change its records and must not spend a pending page.
        dst.quads.iter().filter(|q| q[0] >> 30 != 3).any(|&q| {
            edges(q).iter().any(|&(line, start, end)| {
                let cuts = |points: &[u64]| {
                    let lo = points.partition_point(|&p| p <= line + start);
                    let hi = points.partition_point(|&p| p < line + end);
                    lo..hi
                };
                a.points[cuts(&a.points)] != b.points[cuts(&b.points)]
            })
        })
    }
}
