use crate::{
    Brick, CELLS, Cell, Cuboid, Error, Mask, PageResource, PageStage, Palette, State, Tile, WORDS,
    sprigs::{RECESS, SPANS, SPRIGS},
};
use alloc::vec::Vec;

/// Every record (including edge cuts) addresses four corner texels.
/// The portable terrain light table is 64 texels wide by 2048 rows.
pub const PAGE_RECORDS: usize = 64 * 2048 / 4;
pub type Quad = [u32; 2];
const STRIDE: [usize; 3] = [1, 256, 16];
/// Every brick within one cell, by X, then Y, then Z offset. Corners are never read.
pub(super) type Halo = [Option<Brick>; 27];
/// Marks a sprig among the records of axis 3.
const SPRIG: u32 = 7 << 29;
/// A page keeps this many sprig records. Only the nearest detail gives way beyond it.
const PAGE_SPRIGS: usize = PAGE_RECORDS / 2;

/// The distance tier of a sprig record: every distance from 2, the middle from 1, near only 0.
pub fn sprig_tier([lo, _]: Quad) -> Option<u32> {
    (lo & SPRIG == SPRIG).then_some(lo >> 26 & 3)
}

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

// Only endpoint order affects the local union. Palette ranks, face slots and
// emission joints belong to the page and are resolved when copying the faces.
#[derive(Clone, Copy)]
struct Patch {
    owner: u8,
    bounds: [u8; 4],
}
type Bounds = [[u8; 3]; 2];

struct LocalMesh {
    shape: Vec<Bounds>,
    patches: Vec<Patch>,
    ends: [usize; 7],
    used: u64,
}

impl LocalMesh {
    fn bytes(&self) -> usize {
        self.shape.capacity() * size_of::<Bounds>() + self.patches.capacity() * size_of::<Patch>()
    }

    fn build(own: &Surface, local: &[u8; 65], shape: Vec<Bounds>) -> Self {
        let mut rows = [0; 64];
        let mut patches = Vec::with_capacity(shape.len() * 6);
        let mut ends = [0; 7];
        for face in 0..6 {
            let d = Direction::new(face);
            for (owner, b) in own.state.boxes.iter().enumerate() {
                let plane = if d.high { b.high } else { b.low }[d.axis];
                let r = d.rect(b);
                let mut add = |p: Rect| {
                    patches.push(Patch {
                        owner: owner as u8,
                        bounds: [p.x, p.y, p.x + p.w, p.y + p.h].map(|v| local[v as usize]),
                    })
                };
                match Mesher::clip(&mut rows, d, r, own, own.palette, plane, None) {
                    Coverage::Hidden => (),
                    Coverage::Clear => add(r),
                    Coverage::Partial => Mesher::fragments(&mut rows, r).for_each(add),
                }
            }
            ends[face + 1] = patches.len();
        }
        Self {
            shape,
            patches,
            ends,
            used: 0,
        }
    }
}

struct Binding {
    id: usize,
    index: usize,
    ranks: [u8; 65],
}

// One half-page of record storage per worker, including the two tables.
// Palette IDs can be sparse. A collision only requires a new binding.
const SURFACE_BYTES: usize = PAGE_RECORDS * size_of::<Quad>() / 2;
const SHAPES: usize = 128;
const BINDINGS: usize = 256;
const PAYLOAD: usize = SURFACE_BYTES
    - size_of::<Surfaces>()
    - SHAPES * size_of::<LocalMesh>()
    - BINDINGS * size_of::<Option<Binding>>();

#[derive(Default)]
struct Surfaces {
    meshes: Vec<LocalMesh>,
    bindings: Vec<Option<Binding>>,
    clock: u64,
    bytes: usize,
}

impl Surfaces {
    fn insert(&mut self, mesh: LocalMesh) -> usize {
        self.bytes += mesh.bytes();
        while !self.meshes.is_empty() && (self.meshes.len() == SHAPES || self.bytes > PAYLOAD) {
            let (cold, _) = self
                .meshes
                .iter()
                .enumerate()
                .min_by_key(|(_, m)| m.used)
                .unwrap();
            // Neither the victim nor the moved tail may keep a page-local alias.
            self.bindings.clear();
            self.bytes -= self.meshes.swap_remove(cold).bytes();
        }
        if self.meshes.len() == self.meshes.capacity() {
            self.meshes.reserve_exact(self.meshes.len().max(1));
        }
        self.meshes.push(mesh);
        self.meshes.len() - 1
    }

    fn bind(&mut self, id: usize, own: &Surface) -> usize {
        let slot = id % BINDINGS;
        self.clock = self.clock.wrapping_add(1);
        if let Some(Some(b)) = self.bindings.get(slot)
            && b.id == id
        {
            self.meshes[b.index].used = self.clock;
            return slot;
        }
        let mut ranks = [0u8; 65];
        for b in &own.state.boxes {
            for r in b.low.into_iter().chain(b.high) {
                ranks[r as usize] = 1;
            }
        }
        let mut local = [0u8; 65];
        let mut next = 1;
        for (r, used) in ranks.iter_mut().enumerate().take(64).skip(1) {
            if *used != 0 {
                local[r] = next;
                next += 1;
            }
        }
        local[64] = 64;
        let rank = |r: u8| local[r as usize];
        let mut key = [[[0; 3]; 2]; 64];
        let shape = &mut key[..own.state.boxes.len()];
        for (bounds, b) in shape.iter_mut().zip(&own.state.boxes) {
            *bounds = [b.low.map(rank), b.high.map(rank)];
        }
        let index = self
            .meshes
            .iter()
            .position(|m| m.shape == shape)
            .unwrap_or_else(|| self.insert(LocalMesh::build(own, &local, shape.to_vec())));
        self.meshes[index].used = self.clock;
        for (r, &slot) in local.iter().enumerate().skip(1) {
            if slot != 0 {
                ranks[slot as usize] = r as u8;
            }
        }
        ranks[0] = 0;
        if self.bindings.len() <= slot {
            self.bindings.reserve_exact(slot + 1 - self.bindings.len());
            self.bindings.resize_with(slot + 1, || None);
        }
        self.bindings[slot] = Some(Binding { id, index, ranks });
        slot
    }
}

/// One worker owns one staging buffer. The caller's page is untouched on any refusal.
pub struct Mesher {
    staged: Vec<Quad>,
    surfaces: Surfaces,
    records: Option<crate::Charge>,
    remaining: usize,
    limit: usize,
    pub(super) target: Option<(usize, Cell, PageStage)>,
    pub(super) fractions: Vec<f32>,
    keys: [u16; CELLS],
}

impl Mesher {
    pub fn new(capacity: usize) -> Result<Self, Error> {
        let mut staged = Vec::new();
        staged
            .try_reserve_exact(capacity)
            .map_err(|_| Error::Capacity)?;
        Ok(Self {
            staged,
            surfaces: Surfaces::default(),
            records: None,
            remaining: 0,
            limit: capacity,
            target: None,
            fractions: Vec::with_capacity(63),
            keys: [0; CELLS],
        })
    }

    /// Bytes retained for surface reuse, including unused table and payload capacity.
    pub fn surface_bytes(&self) -> usize {
        size_of::<Surfaces>()
            + self.surfaces.meshes.capacity() * size_of::<LocalMesh>()
            + self.surfaces.bindings.capacity() * size_of::<Option<Binding>>()
            + self.surfaces.bytes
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
        crowns: Option<&(Tile, Halo)>,
        out: &mut Vec<Quad>,
    ) -> Result<[u32; 13], Error> {
        self.build(brick, neighbors)?;
        if let Some((tile, halo)) = crowns {
            self.crowns(brick, tile, halo)?;
        }
        self.reserve(out, self.staged.len())?;
        let quads = &self.staged;
        let bucket = |[lo, hi]: Quad| {
            // Sprigs end the masked span, where any direction can see them.
            if sprig_tier([lo, hi]).is_some() {
                return 12;
            }
            let face = brick.palette.faces[(hi >> 21) as usize];
            let direction = (2 * (lo >> 30) + ((hi >> 20) & 1)) as usize;
            match face.rule {
                0 => direction,
                1 if face.uv == crate::Face::CROSSED => 6,
                1 => 7 + direction,
                _ => 13,
            }
        };
        let mut ends = [0u32; 14];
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
        // Crossed pages draw all six terrain directions together. Append their
        // cards to that span after opaque depth, without another draw.
        Ok(core::array::from_fn(|i| ends[i + usize::from(i >= 5)]))
    }

    pub(super) fn capacity(&self) -> usize {
        self.staged.capacity()
    }

    pub(super) fn pooled(records: usize, charge: Option<crate::Charge>) -> Result<Self, Error> {
        let mut worker = Self::new(CELLS)?;
        worker.limit = PAGE_RECORDS;
        worker.records = charge;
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
        if let Some(charge) = &mut self.records {
            charge.shrink(out.capacity() * size_of::<Quad>());
        }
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
            let bytes = count
                .checked_mul(size_of::<Quad>())
                .ok_or(Error::Capacity)?;
            if let Some(charge) = &mut self.records {
                charge.grow(bytes)?;
            }
            if out.try_reserve_exact(count).is_err() {
                if let Some(charge) = &mut self.records {
                    charge.shrink(bytes);
                }
                return Err(Error::Capacity);
            }
            self.remaining -= out.capacity();
        }
        out.clear();
        Ok(())
    }

    fn build(&mut self, brick: &Brick, neighbors: [Option<&Brick>; 6]) -> Result<&[Quad], Error> {
        self.staged.clear();
        let result =
            (0..6).try_for_each(|face| self.direction(brick, &neighbors, Direction::new(face)));
        self.surfaces.bindings.clear();
        // An exceptionally fragmented shape can serve this build alone.
        // Release it on both success and refusal, without rejecting valid input.
        if self.surfaces.bytes > PAYLOAD {
            self.surfaces.meshes.clear();
            self.surfaces.bytes = 0;
        }
        result?;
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
            if sprig_tier(q).is_some() {
                self.emit(q)?;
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
        neighbors: &[Option<&Brick>; 6],
        d: Direction,
    ) -> Result<(), Error> {
        let halo = neighbors[d.face];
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
                    let state = brick.at(i).expect("occupied");
                    self.keys[i] = state.boxes[0].faces[shown(brick, neighbors, state, d, i)];
                    *word |= 1 << bit;
                } else if let Some(key) = self.cell(brick, neighbors, d, i)? {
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
        neighbors: &[Option<&Brick>; 6],
        d: Direction,
        i: usize,
    ) -> Result<Option<u16>, Error> {
        let halo = neighbors[d.face];
        let (border, j) = d.neighbor(i);
        let front = if border { halo } else { Some(brick) };
        let other = front.and_then(|b| Surface::at(b, j));
        let own = Surface::at(brick, i).expect("validated occupancy");
        if own.palette.crossed(own.state) {
            // One unit record per upright side. Its axis and sign name the card.
            if d.axis != 1 {
                let b = &own.state.boxes[0];
                self.emit(d.pack(i, if d.high { 64 } else { 0 }, d.rect(b), b.faces[0]))?;
            }
            return Ok(None);
        }
        // A crown is drawn as one connected surface after the six directions.
        if own.state.covered || own.state.crown {
            return Ok(None);
        }
        let id = brick.grid.cells[i] as usize - 1;
        let binding = (own.state.boxes.len() != 1).then(|| self.surfaces.bind(id, &own));
        let range = binding.map_or(0..1, |slot| {
            let b = self.surfaces.bindings[slot].as_ref().unwrap();
            let mesh = &self.surfaces.meshes[b.index];
            mesh.ends[d.face]..mesh.ends[d.face + 1]
        });
        let mut whole = None;
        for at in range {
            let (b, r) = if let Some(slot) = binding {
                let binding = self.surfaces.bindings[slot].as_ref().unwrap();
                let ranks = &binding.ranks;
                let patch = self.surfaces.meshes[binding.index].patches[at];
                let [x, y, u, v] = patch.bounds.map(|r| u32::from(ranks[r as usize]));
                (
                    &own.state.boxes[patch.owner as usize],
                    Rect {
                        x,
                        y,
                        w: u - x,
                        h: v - y,
                    },
                )
            } else {
                let b = &own.state.boxes[0];
                (b, d.rect(b))
            };
            let plane = if d.high { b.high } else { b.low }[d.axis];
            let outer = plane == if d.high { 64 } else { 0 };
            let key = b.faces[shown(brick, neighbors, own.state, d, i)];
            if outer && let Some(s) = &other {
                if s.state.opaque {
                    continue;
                }
                let rule = own.palette.faces[key as usize].rule;
                let mut rows = [0; 64];
                match Self::clip(&mut rows, d, r, s, own.palette, 64 - plane, Some(rule)) {
                    Coverage::Hidden => continue,
                    Coverage::Partial => {
                        for part in Self::fragments(&mut rows, r) {
                            self.emit(d.pack(i, plane, part, key))?;
                        }
                        continue;
                    }
                    Coverage::Clear => (),
                }
            }
            if outer && r.whole() {
                whole = Some(key);
            } else {
                self.emit(d.pack(i, plane, r, key))?;
            }
        }
        Ok(whole)
    }

    /// Closed walls recessed from every open face, then the sprigs in front of them. Both follow
    /// from which neighbours are neither leaves nor solid, also across brick borders.
    fn crowns(&mut self, brick: &Brick, tile: &Tile, halo: &Halo) -> Result<(), Error> {
        let (grid, strides) = surroundings(brick, halo);
        // Bits of the faces in the order of `Direction`, beside leaves (1) and solid blocks (2).
        // A halo cell has no neighbours outwards, so its caller skips that axis.
        let open = |at: usize, skip: usize| {
            let faces = (0..6).filter(|face| face / 2 != skip);
            faces.fold((0, 0), |(mask, solid), face| {
                let kind = grid[step(at, strides, face)];
                let bit = 1u32 << face;
                (
                    mask | if kind == 0 { bit } else { 0 },
                    solid | if kind == 2 { bit } else { 0 },
                )
            })
        };
        let rank = |x: f32| {
            let fractions = brick.palette.fractions.iter();
            fractions.take_while(|&&v| v < x).count() as u32 + 1
        };
        let recess = RECESS.map(rank);
        let mut sprigs = Vec::new();
        for (i, cell) in brick.grid.cells.iter().enumerate() {
            let Some(state) = brick.palette.state(*cell).filter(|s| s.crown) else {
                continue;
            };
            let p = [i % 16, i / 256, i / 16 % 16];
            let at = (0..3).map(|a| (p[a] + 1) * strides[a]).sum();
            let (mask, solid) = open(at, 3);
            let keys = state.boxes[0].faces;
            let mut shape = [[0, 64]; 3];
            for face in (0..6).filter(|f| mask >> f & 1 != 0) {
                shape[face / 2][face % 2] = recess[face % 2];
            }
            for d in (0..6).map(Direction::new).filter(|_| mask != 63) {
                let strips = if (mask | solid) >> d.face & 1 != 0 {
                    None
                } else {
                    Some(open(step(at, strides, d.face), d.axis).0 & !mask)
                };
                let mut wall = |[[x, r], [y, t]]: [[u32; 2]; 2]| {
                    let r = Rect {
                        x,
                        y,
                        w: r - x,
                        h: t - y,
                    };
                    let plane = shape[d.axis][d.face % 2] as u8;
                    self.emit(d.pack(i, plane, r, keys[d.face] + 1))
                };
                let mut rest = [shape[d.u], shape[d.v]];
                let Some(strips) = strips else {
                    wall(rest)?;
                    continue;
                };
                // The leaf in front is recessed where this one is not. Peel one strip a side.
                for (slot, axis) in [d.u, d.v].into_iter().enumerate() {
                    for side in (0..2).filter(|s| strips >> (2 * axis + s) & 1 != 0) {
                        let mut strip = rest;
                        strip[slot][1 - side] = recess[side];
                        rest[slot][side] = recess[side];
                        wall(strip)?;
                    }
                }
            }
            if mask == 0 {
                continue;
            }
            // Light comes over the most open side. The world cell alone picks a growth.
            let lit = [3, 0, 1, 4, 5, 2].into_iter().find(|f| mask >> f & 1 != 0);
            let local = core::array::from_fn(|a| tile.key[a] * 16 + p[a] as i32);
            let h = scatter(tile.placement.world_cell(local)?);
            let [first, count, yaw, free] = SPANS[mask as usize].map(u32::from);
            let yaw = (yaw + (h >> 2) % free * (4 / free)) & 3;
            for row in first + (h & 3) * (count / 4)..first + ((h & 3) + 1) * (count / 4) {
                let tier = SPRIGS[row as usize * 8 + 7] >> 16;
                let lo = SPRIG | tier << 26 | yaw << 24 | row << 12 | i as u32;
                let hi = lit.unwrap() | u32::from(keys[0]) << 21;
                sprigs.extend([[lo, hi], [lo | 1 << 23, hi]]);
            }
        }
        sprigs.sort_by_key(|&q| core::cmp::Reverse(sprig_tier(q)));
        sprigs.truncate(PAGE_SPRIGS);
        sprigs.into_iter().try_for_each(|q| self.emit(q))
    }

    // Subtract only actual contact rectangles, in coordinate ranks, without voxelising a volume.
    fn clip(
        rows: &mut [u64; 64],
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
                rows[r.rows()].fill(r.bits());
                clipped = true;
            }
            for y in lo..hi {
                rows[y as usize] &= !cut.bits();
            }
        }
        if clipped {
            Coverage::Partial
        } else {
            Coverage::Clear
        }
    }

    fn fragments(rows: &mut [u64; 64], r: Rect) -> impl Iterator<Item = Rect> {
        let mut y = r.y as usize;
        core::iter::from_fn(move || {
            while y < r.rows().end && rows[y] == 0 {
                y += 1;
            }
            if y == r.rows().end {
                return None;
            }
            let x = rows[y].trailing_zeros();
            let w = (rows[y] >> x).trailing_ones();
            let mut patch = Rect {
                x,
                y: y as u32,
                w,
                h: 0,
            };
            let bits = patch.bits();
            for row in &mut rows[y..r.rows().end] {
                if *row & bits != bits {
                    break;
                }
                *row &= !bits;
                patch.h += 1;
            }
            Some(patch)
        })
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

/// Leaves and solid blocks of a brick and one cell around it.
fn surroundings(brick: &Brick, halo: &Halo) -> ([u8; 18 * 18 * 18], [usize; 3]) {
    let mut grid = [0; 18 * 18 * 18];
    let strides = [1, 18, 324];
    for (at, kind) in grid.iter_mut().enumerate() {
        let p = strides.map(|s| at / s % 18 + 15);
        let side = p.map(|v| v / 16);
        let brick = match side {
            [1, 1, 1] => Some(brick),
            [x, y, z] => halo[x + 3 * y + 9 * z].as_ref(),
        };
        let [x, y, z] = p.map(|v| v % 16);
        *kind = match brick.and_then(|b| b.at(x + 16 * z + 256 * y)) {
            Some(s) if s.crown => 1,
            Some(s) if s.opaque => 2,
            _ => 0,
        };
    }
    (grid, strides)
}

fn step(at: usize, strides: [usize; 3], face: usize) -> usize {
    let stride = strides[face / 2];
    if face % 2 == 1 {
        at + stride
    } else {
        at - stride
    }
}

// One integer mix of the world cell, as in the card kernel of the shaders.
fn scatter([x, y, z]: [i32; 3]) -> u32 {
    let [x, y, z] = [x, y, z].map(|v| v as u32);
    let mut h =
        x.wrapping_mul(0x8da6b343) ^ y.wrapping_mul(0xd8163841) ^ z.wrapping_mul(0xcb1ab31f);
    h = (h ^ h >> 16).wrapping_mul(0x7feb352d);
    h = (h ^ h >> 15).wrapping_mul(0x846ca68b);
    h ^ h >> 16
}

/// The face a cuboid shows in a direction, against the live cell above.
fn shown(
    brick: &Brick,
    neighbors: &[Option<&Brick>; 6],
    state: &State,
    d: Direction,
    i: usize,
) -> usize {
    if !state.capped || d.axis == 1 {
        return d.face;
    }
    let (border, j) = Direction::new(3).neighbor(i);
    let above = if border { neighbors[3] } else { Some(brick) };
    if above.and_then(|b| b.at(j)).is_some_and(|s| s.opaque) {
        2
    } else {
        d.face
    }
}

/// Resolve a page-local record, or the side that a sprig stands for, rejecting indirect owners and malformed cuts.
pub fn quad_owner(quads: &[Quad], i: usize) -> Result<Quad, Error> {
    let &[bits, cuts] = quads.get(i).ok_or(Error::Coordinate)?;
    if bits >> 30 != 3 {
        return Ok([bits, cuts]);
    }
    if bits & SPRIG == SPRIG {
        // A sprig takes the material and the light of one whole side of its cell.
        let plane = if cuts & 1 != 0 { 64 } else { 0 };
        let face = Direction::new((cuts & 7) as usize);
        let whole = Rect {
            x: 0,
            y: 0,
            w: 64,
            h: 64,
        };
        return Ok(face.pack((bits & 4095) as usize, plane, whole, (cuts >> 21) as u16));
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
