use crate::*;
use alloc::{
    boxed::Box,
    collections::{BTreeMap, BTreeSet},
    vec,
    vec::Vec,
};

// Equal projected area on a disk, rotated by the golden angle. Generate the
// signed cell offsets at compile time. No trigonometry or ray march at runtime.
const RADIUS: usize = 12;
const WIDTH: usize = 2 * RADIUS + 1;
const SUPPORT: usize = WIDTH * WIDTH;
const RAIN: u16 = 1 << 12;
const ENVIRONMENT: u16 = RAIN | 255;
struct Direction {
    samples: [[i8; 3]; 48],
    len: usize,
}
const fn root(x: f64) -> f64 {
    let mut r = 1.;
    let mut i = 0;
    while i < 10 {
        r = (r + x / r) * 0.5;
        i += 1;
    }
    r
}
static SKY: [Direction; 64] = {
    let mut dirs = [const {
        Direction {
            samples: [[0; 3]; 48],
            len: 0,
        }
    }; 64];
    let (mut x, mut z) = (0.36237488995402817, 0.9320324238623923);
    let (c, s) = (-0.7373688782616119, 0.675490294061441);
    let mut i = 0;
    while i < 64 {
        let u = (i as f64 + 0.5) / 64.;
        let mut j = 0;
        let dir = &mut dirs[i];
        while j < 48 {
            let d = (j as f64 + 0.5) * 0.25;
            // Shift into the positive quadrant before truncating to floor.
            let p = [
                (12.5 + d * x * root(u)) as i8 - 12,
                (0.1 + 2. * d * root(1. - u)) as i8,
                (12.5 + d * z * root(u)) as i8 - 12,
            ];
            let [a, b, h] = dir.samples[dir.len.saturating_sub(1)];
            if dir.len == 0 || p[0] != a || p[1] != b || p[2] != h {
                dir.samples[dir.len] = p;
                dir.len += 1;
            }
            j += 1;
        }
        (x, z) = (c * x - s * z, s * x + c * z);
        i += 1;
    }
    dirs
};

#[derive(Clone, Copy, Default)]
struct Column {
    solid: u64,
    covered: u64,
    missing: u64,
}
impl Column {
    fn below(bits: u64) -> u64 {
        u64::MAX.checked_shr(bits.leading_zeros()).unwrap_or(0)
    }

    fn new(solid: u64, above: bool) -> Self {
        Self {
            solid,
            missing: 0,
            covered: if above { u64::MAX } else { Self::below(solid) },
        }
    }
}

// One bit per half-block height. Each shift tests 32 origins at once, with
// 24 bits of headroom. Endpoints must also connect vertically to the sky.
#[inline]
fn visibility(
    cols: &[Column],
    side: usize,
    at: usize,
    required: u32,
) -> Result<[u8; 32], (Tick, bool)> {
    let center = cols[at];
    let gap = required & !center.covered as u32 & Column::below(center.missing) as u32;
    if gap != 0 {
        return Err(([0, gap.trailing_zeros() as i32, 0], true));
    }
    let mut counts = [0u32; 7];
    for dir in &SKY {
        let samples = &dir.samples[..dir.len];
        let index =
            |[x, _, z]: [i8; 3]| at.wrapping_add_signed(x as isize + z as isize * side as isize);
        let end = samples[dir.len - 1];
        let last = cols[index(end)];
        let mut blocked = (last.covered >> end[1]) as u32;
        let mut missing = (Column::below(last.missing) >> end[1]) as u32;
        for &p in samples {
            if blocked == u32::MAX {
                break;
            }
            let col = cols[index(p)];
            blocked |= (col.solid >> p[1]) as u32;
            missing |= (col.missing >> p[1]) as u32;
        }
        // A cold page can only change an otherwise clear ray.
        let gap = missing & required & !blocked;
        if gap != 0 {
            let y = gap.trailing_zeros();
            let direct = samples
                .iter()
                .find(|&&p| cols[index(p)].missing >> (y + p[1] as u32) & 1 != 0);
            let [x, h, z] = direct.unwrap_or(&end).map(i32::from);
            return Err(([x, h + y as i32, z], direct.is_none()));
        }
        let mut carry = !blocked;
        for bits in &mut counts {
            if carry == 0 {
                break;
            }
            let next = *bits & carry;
            *bits ^= carry;
            carry = next;
        }
    }
    Ok(core::array::from_fn(|y| {
        let mut clear = 0;
        for (i, b) in counts.iter().enumerate() {
            clear |= ((b >> y) & 1) << i;
        }
        ((255 * clear + 32) / 64) as u8
    }))
}

/// Column-major opacity followed by one bit-valued byte per column for
/// occluders above this sparse window. Replace opacity with diffuse bytes.
pub fn diffuse_sky(data: &mut [u8], side: usize, height: usize) -> Result<(), Error> {
    let area = side.checked_mul(side).ok_or(Error::Capacity)?;
    if height == 0
        || side <= 2 * RADIUS
        || height.checked_add(1).and_then(|h| h.checked_mul(area)) != Some(data.len())
    {
        return Err(Error::Length);
    }
    let (cells, above) = data.split_at_mut(area * height);
    let mut cols = vec![Column::default(); area];
    let tops: Vec<_> = cells
        .chunks_exact(height)
        .zip(above.iter())
        .map(|(c, &a)| {
            if a != 0 {
                usize::MAX
            } else {
                c.iter().rposition(|&b| b != 0).map_or(0, |v| v + 1)
            }
        })
        .collect();
    let ceiling = tops.iter().copied().max().unwrap_or(0);
    // Ascending bands keep unread occupancy above the output intact.
    for y in (0..height).step_by(32) {
        if y < ceiling {
            for (i, c) in cells.chunks_exact(height).enumerate() {
                let mut mask = 0;
                for (b, &v) in c[y..].iter().take(64).enumerate() {
                    mask |= u64::from(v != 0) << b;
                }
                cols[i] = Column::new(mask, tops[i] > y + 64);
            }
        }
        let n = (height - y).min(32);
        for i in 0..area {
            let out = &mut cells[i * height + y..][..n];
            if !(RADIUS..side - RADIUS).contains(&(i % side))
                || !(RADIUS..side - RADIUS).contains(&(i / side))
                || (y < ceiling && cols[i].solid as u32 == u32::MAX)
            {
                out.fill(0);
            } else if y >= ceiling {
                // No ray can reach a blocker above the highest occupied tick.
                out.fill(255);
            } else {
                out.copy_from_slice(
                    &visibility(&cols, side, i, 0).map_err(|_| Error::Unavailable)?[..n],
                );
            }
        }
    }
    for (a, t) in above.iter_mut().zip(tops) {
        *a = u8::from(t != 0);
    }
    Ok(())
}

type Tick = [i32; 3];

#[derive(Default)]
pub(crate) struct Boundary {
    pub covered: u64,
    pub closed: u64,
    pub shapes: Vec<(usize, aperture::Part)>,
}
impl Boundary {
    /// A half-filled cell keeps the air of its open half, beside any real shape.
    pub fn parts(self) -> impl Iterator<Item = (usize, aperture::Part)> {
        let halves = (0..32).filter_map(move |row| match self.closed >> (2 * row) & 3 {
            1 => Some((row, (0, 0, -1))),
            2 => Some((row, (0, 0, 1))),
            _ => None,
        });
        halves.chain(self.shapes)
    }
}

fn shift(mut p: Tick, d: usize) -> Result<Tick, Error> {
    p[d / 2] = p[d / 2]
        .checked_add(if d.is_multiple_of(2) { -1 } else { 1 })
        .ok_or(Error::Coordinate)?;
    Ok(p)
}
fn address_tick(p: Tick) -> (Cell, usize) {
    let (k, j) = Cell(0, [p[0], p[1] >> 1, p[2]]).address();
    (k, j % 256 + 256 * (p[1] as usize & 31))
}
impl Projection<'_> {
    fn below_gap(&self, p: Tick) -> Result<Option<Tick>, Error> {
        let [x, y, z] = address_tick(p).0.1;
        let Some((&[_, _, key], _)) = self.terrain.range([x, z, i32::MIN]..=[x, z, y]).next_back()
        else {
            return Ok(None);
        };
        Ok(Some([
            p[0],
            key.checked_mul(32).ok_or(Error::Coordinate)? + 31,
            p[2],
        ]))
    }
    #[inline]
    pub(crate) fn near_tick(
        &self,
        p: Tick,
        pending: bool,
        tile: usize,
    ) -> Result<Option<(u16, u16)>, Error> {
        let (key, j) = address_tick(p);
        let i = if self.tiles.get(tile).is_some_and(|t| t.key == key.1) {
            tile
        } else if let Some(i) = self.lookup(key)? {
            i
        } else {
            return Ok(None);
        };
        let page = if pending { self.page(i) } else { &self.live[i] };
        let word = if let Some(&value) = page.ground.as_ref().and_then(|v| v.get(j)) {
            value
        } else {
            let Lighting::Ground(bytes) = self.tiles[i].lighting else {
                return Err(Error::Invalid);
            };
            let k = 2 * j % bytes.len();
            u16::from_le_bytes([bytes[k], bytes[k + 1]])
        };
        let id = page.ids[j % 256 + j / 512 * 256];
        let full = id != 0 && self.blocks[id as usize - 1].halves & (1 << (p[1] & 1)) != 0;
        Ok(Some((word, if full { id } else { 0 })))
    }
    fn ground_below(&self, mut p: Tick, pending: bool, tile: usize) -> Result<u16, Error> {
        for _ in 0..self.budget.steps {
            let Some((_, id)) = self.near_tick(p, pending, tile)? else {
                let Some(next) = self.below_gap(p)? else {
                    return Ok(0);
                };
                p = next;
                continue;
            };
            if id != 0 {
                return Ok(id);
            }
            p = shift(p, 2)?;
        }
        Err(Error::Capacity)
    }
    fn reflection(
        &self,
        p: Tick,
        face: usize,
        pending: bool,
        tile: usize,
        rgb: &mut [f32; 3],
        sky: u8,
    ) -> Result<(), Error> {
        let gain = 3. * sky as f32 / (255. * 5.);
        for d in 0..6 {
            if d == face ^ 1 {
                continue;
            }
            let q = shift(p, d)?;
            let id = if d == 2 {
                self.ground_below(q, pending, tile)?
            } else {
                self.near_tick(q, pending, tile)?.map_or(0, |v| v.1)
            };
            if id != 0 {
                for (v, c) in rgb
                    .iter_mut()
                    .zip(self.blocks[id as usize - 1].surface.albedo)
                {
                    *v += gain * c;
                }
            }
        }
        Ok(())
    }
    // Both half-block ticks need a clear shaft. A cold page anywhere
    // above the opening withholds sky until its cover is known.
    pub(crate) fn boundary_mask(
        &self,
        point: Tick,
        pending: bool,
        left: &mut usize,
    ) -> Result<Boundary, Error> {
        if self.outside_ground(point) {
            return Ok(Boundary::default());
        }
        let mut shapes = Vec::new();
        let column = self.sky_column(point, pending, left, true, None, Some(&mut shapes))?;
        let cold = Column::below(column.missing);
        Ok(Boundary {
            covered: column.covered
                | cold
                | Column::below(
                    shapes
                        .iter()
                        .fold(0, |bits, &(row, _)| bits | (3 << (row * 2))),
                ),
            closed: column.solid | cold,
            shapes,
        })
    }

    pub(crate) fn terrain_cover(
        &self,
        point: Tick,
        pending: bool,
        left: &mut usize,
    ) -> Result<u64, Error> {
        Ok(self
            .sky_column(point, pending, left, false, None, None)?
            .covered)
    }

    pub(crate) fn terrain_solids(
        &self,
        point: Tick,
        pending: bool,
        left: &mut usize,
    ) -> Result<u64, Error> {
        if self.terrain.is_empty() || self.outside_ground(point) {
            return Ok(0);
        }
        match self.sky_column(point, pending, left, false, None, None) {
            Ok(column) => Ok(column.solid),
            Err(Error::Unavailable) => Ok(u64::MAX),
            Err(e) => Err(e),
        }
    }

    /// Publish only overrides of the immutable layer data to a remote observer.
    pub fn environment_page(&self, i: usize, row: &mut Vec<u16>) -> Result<Cell, Error> {
        row.clear();
        let tile = self.tiles.get(i).ok_or(Error::Coordinate)?;
        if tile.base.is_none() {
            return Ok(tile.index());
        }
        let page = &self.live[i];
        match tile.lighting {
            Lighting::Ground(_) => {
                if let Some(values) = &page.ground {
                    row.extend_from_slice(values);
                }
            }
            Lighting::Structure { .. } => {
                if matches!(page.sky, alloc::borrow::Cow::Owned(_))
                    || matches!(page.light, alloc::borrow::Cow::Owned(_))
                {
                    row.extend(
                        page.sky
                            .iter()
                            .zip(page.light.iter())
                            .map(|(&s, &l)| u16::from_le_bytes([s, l])),
                    );
                }
            }
            Lighting::Unlit => {}
        }
        Ok(tile.index())
    }

    pub fn environment_light(
        &self,
        point: Tick,
        attached: impl Fn(u64) -> bool,
    ) -> Result<Option<[u8; 2]>, Error> {
        self.sample_light(
            point,
            attached,
            |i| &self.live[i].ids,
            |i, j| {
                let p = &self.live[i];
                if let Some(row) = &p.ground {
                    row.get(j).copied()
                } else {
                    Some(u16::from_le_bytes([p.sky[j], p.light[j]]))
                }
            },
        )
    }
}

impl World<'_> {
    /// Read the published diffuse and emissive channels at an air sample.
    /// Terrain is indexed by half tick. A structure uses its own translated,
    /// rotated lattice. Never run the hemisphere solve on an observer thread.
    pub fn directory_light(
        &self,
        point: Tick,
        attached: impl Fn(u64) -> bool,
        read: impl Fn(usize, usize) -> Option<u16>,
    ) -> Result<Option<[u8; 2]>, Error> {
        self.sample_light(point, attached, |i| self.ids(i), read)
    }
}

impl Directory<'_> {
    fn sample_light<'a>(
        &self,
        point: Tick,
        attached: impl Fn(u64) -> bool,
        ids: impl Fn(usize) -> &'a [u16],
        read: impl Fn(usize, usize) -> Option<u16>,
    ) -> Result<Option<[u8; 2]>, Error> {
        let [x, y, z] = point;
        let (key, offset) = address_tick(point);
        let mut placed = None;
        let ground = if let Some(i) = self.lookup(key)? {
            let Lighting::Ground(bytes) = self.tiles[i].lighting else {
                return Err(Error::Invalid);
            };
            if bytes.len() != 2 && bytes.len() != 4 * CELLS {
                return Err(Error::Length);
            }
            let value = read(i, offset).unwrap_or_else(|| {
                let k = 2 * offset % bytes.len();
                u16::from_le_bytes([bytes[k], bytes[k + 1]])
            });
            Some([value as u8, ((value >> 8) & 15) as u8])
        } else {
            None
        };
        if let Some(list) = self.occluders.placed.get(&[x >> 4, z >> 4]) {
            if list.len() > COLUMN_PAGES {
                return Err(Error::Capacity);
            }
            for &i in list {
                let t = &self.tiles[i];
                let dy =
                    i64::from(y) - i64::from(t.placement.translation[1]) - i64::from(t.key[1]) * 32;
                if !(0..32).contains(&dy) || !attached(t.placement.id) {
                    continue;
                }
                let Some(k) = local_column(t, x, z) else {
                    continue;
                };
                let Lighting::Structure {
                    size, sky: baked, ..
                } = t.lighting
                else {
                    continue;
                };
                let local = [k % 16, dy as usize / 2, k / 16];
                if (0..3).any(|a| t.key[a] * 16 + local[a] as i32 >= size[a]) {
                    continue;
                }
                if t.base.is_none() {
                    return Err(Error::Unavailable);
                }
                if baked.len() != 1 && baked.len() != CELLS {
                    return Err(Error::Length);
                }
                let j = k + 256 * local[1];
                let [diffuse, emitted] =
                    read(i, j).map_or_else(|| [baked[j % baked.len()], 0], u16::to_le_bytes);
                let [sky, block] = placed.unwrap_or([255, 0]);
                placed = Some([sky.min(diffuse), block.max(emitted)]);
            }
        }
        let Some([mut sky, block]) = placed else {
            return Ok(ground);
        };
        // A placement already shadows the ground bake. As on faces, only
        // an actual terrain roof can further darken its own air.
        let [diffuse, emitted] = ground.unwrap_or([255, 0]);
        if diffuse < sky {
            let mut left = COLUMN_PAGES;
            let column = self.column_at(point, &mut left, |i| (ids(i), false), None, None, None)?;
            if column.covered != 0 {
                sky = diffuse;
            }
        }
        Ok(Some([sky, block.max(emitted)]))
    }
}

impl Projection<'_> {
    /// Committed sky and block light at a model, including the terrain at its world cell.
    pub fn model_light(&self, cell: Cell) -> Result<u16, Error> {
        let (key, j) = cell.address();
        let i = self.lookup(key)?.ok_or(Error::Unavailable)?;
        let page = &self.live[i];
        if page.ids[j] == 0 || self.blocks[page.ids[j] as usize - 1].pose().is_none() {
            return Ok(0);
        }
        let point = self.tiles[i].placement.world_cell(cell.1)?;
        let roof = shift(shift(point, 3)?, 3)?;
        let mut left = self.budget.steps;
        // Above terrain the renderer already has the full outdoor light field.
        if self.terrain_cover(roof, false, &mut left)? == 0 {
            return Ok(255);
        }
        let ground = self.near_tick(point, false, usize::MAX)?.map_or(0, |v| v.0);
        let sky = page.sky[j].min(ground as u8);
        let block = page.light[j].max((ground >> 8) as u8 & 15);
        Ok(u16::from_le_bytes([sky, block]))
    }

    pub fn corner(&self, tile: usize, at: Tick, face: usize) -> Result<[u8; 4], Error> {
        self.sample_corner(tile, at, face, false)
    }
    fn sample_corner(
        &self,
        tile: usize,
        at: Tick,
        face: usize,
        pending: bool,
    ) -> Result<[u8; 4], Error> {
        let t = self.tiles.get(tile).ok_or(Error::Coordinate)?;
        if t.base.is_none() {
            return Err(Error::Unavailable);
        }
        if !matches!(t.lighting, Lighting::Ground(_)) || face >= 6 {
            return Err(Error::Invalid);
        }
        let mut p = [0; 3];
        for a in 0..3 {
            let size = if a == 1 { 32 } else { 16 };
            if !(0..=size).contains(&at[a]) {
                return Err(Error::Coordinate);
            }
            p[a] = t.key[a]
                .checked_mul(size)
                .and_then(|n| n.checked_add(at[a]))
                .ok_or(Error::Coordinate)?;
        }
        let mut higher = 0u8;
        let mut sky = 0u16;
        let mut rain = 0;
        let mut count = 0;
        let mut block = 0;
        let mut rgb = [0.; 3];
        let axis = face / 2;
        for i in 0..8 {
            if i >> axis & 1 != face & 1 {
                continue;
            }
            let mut q = p;
            for (a, v) in q.iter_mut().enumerate() {
                if i >> a & 1 == 0 {
                    *v = v.checked_sub(1).ok_or(Error::Coordinate)?;
                }
            }
            let (word, id) = match self.near_tick(q, pending, tile)? {
                Some(v) => v,
                None => self.air_light(q, pending)?,
            };
            if id != 0 && (face == 3 || (axis != 1 && i & 2 == 0)) {
                higher |= 1 << i;
            }
            if id != 0 {
                continue;
            }
            count += 1;
            sky += word & 255;
            rain += (word >> 12) & 1;
            block += (word >> 8) & 15;
            self.reflection(q, face, pending, tile, &mut rgb, word as u8)?;
        }
        // The two side neighbours of an exposed top corner are opposite
        // across the lattice vertex. Together they fully occlude that corner.
        let contact = if face != 3 {
            u8::from(higher != 0)
        } else if higher & 0x84 == 0x84 || higher & 0x48 == 0x48 {
            3
        } else {
            higher.count_ones() as u8
        };
        if count == 0 {
            return Ok([0, 0, contact << 6, 0]);
        }
        let [r, g, b] = rgb.map(|v| ((v / (0.175 * count as f32) + 0.5) as u8).min(2));
        Ok([
            ((sky + count / 2) / count) as u8,
            u8::from(rain * 2 >= count),
            r | (g << 2) | (b << 4) | (contact << 6),
            ((block * 2 + count / 2) / count) as u8,
        ])
    }
}
impl Draw<'_, '_> {
    pub fn corner(&self, slot: usize, at: Tick, face: usize) -> Result<[u8; 4], Error> {
        let tile = self.dirty().get(slot).ok_or(Error::Coordinate)?.tile;
        self.current().sample_corner(tile, at, face, true)
    }
}

// Keep the half-level remainder in bit 13 while a local flood is in flight.
// A changed column affects rain as far down as its next opaque tick.
fn half_level(word: u16) -> u16 {
    ((word >> 8) & 15) * 2 + ((word >> 13) & 1)
}
fn affects(old: u16, from: u16, to: u16, loss: u16) -> bool {
    let before = from.saturating_sub(loss);
    let after = to.saturating_sub(loss);
    after > old || (before == old && after < old)
}

impl SkyFootprint {
    pub(crate) fn intersects(
        &self,
        placement: crate::Placement,
        key: [i32; 3],
        size: [i32; 3],
    ) -> Result<bool, Error> {
        let low = key.map(|n| n * 16);
        let high = core::array::from_fn(|i| (low[i] + 15).min(size[i] - 1));
        let a = placement.world_cell(low)?;
        let b = placement.world_cell(high)?;
        let span = |i: usize| {
            let edge = RADIUS as i32 + 1;
            (a[i].min(b[i]).saturating_sub(edge) >> 4)..=(a[i].max(b[i]).saturating_add(edge) >> 4)
        };
        for x in span(0) {
            for z in span(2) {
                for &[_, _, y] in self.0.range([x, z, i32::MIN]..=[x, z, i32::MAX]) {
                    if i64::from(y) * 32 - 1 > i64::from(b[1]) + 1 {
                        break;
                    }
                    // Test the same discrete stencil that samples corners. The
                    // centre and ray endpoints also see every tick above them.
                    let bottom = i64::from(y) * 32 - 1;
                    let reaches = |[dx, dy, dz]: [i8; 3], shaft: bool| {
                        let overlaps = |axis: usize, origin: i32, offset: i8| {
                            let start = i64::from(origin) * 16 + i64::from(offset);
                            start - 1 <= i64::from(a[axis].max(b[axis]))
                                && start + 16 >= i64::from(a[axis].min(b[axis]))
                        };
                        let tick = bottom + i64::from(dy);
                        tick <= i64::from(b[1]) + 1
                            && (shaft || tick + 33 >= i64::from(a[1]))
                            && overlaps(0, x, dx)
                            && overlaps(2, z, dz)
                    };
                    if reaches([0; 3], true)
                        || SKY.iter().any(|dir| {
                            dir.samples[..dir.len]
                                .iter()
                                .enumerate()
                                .rev()
                                .any(|(i, &p)| reaches(p, i + 1 == dir.len))
                        })
                    {
                        return Ok(true);
                    }
                }
            }
        }
        Ok(false)
    }
}

impl SkyMask {
    /// A generation owns one immutable mask per source grid, shared by every turn.
    pub fn new(blocks: &[Block], ids: &[u16; CELLS]) -> Result<Self, Error> {
        if ids.iter().any(|&id| id as usize > blocks.len()) {
            return Err(Error::Palette);
        }
        let mut parts = Vec::new();
        let mask = core::array::from_fn(|j| {
            let mut bits = 0;
            for y in 0..16 {
                let id = ids[j + y * 256];
                if id != 0 && blocks[id as usize - 1].sky_boxes().next().is_some() {
                    parts.push(((j * 16 + y) as u16, id));
                } else {
                    bits |= Self::opaque(blocks, id) << (2 * y);
                }
            }
            bits
        });
        Ok(Self(mask, parts.into_boxed_slice()))
    }
    fn parts(&self, column: usize) -> impl Iterator<Item = (usize, u16)> + '_ {
        let start = (16 * column) as u16;
        let k = self.1.partition_point(|&(at, _)| at < start);
        self.1[k..]
            .iter()
            .take_while(move |&&(at, _)| at < start + 16)
            .map(move |&(at, id)| ((at - start) as usize, id))
    }
    fn column(blocks: &[Block], ids: &[u16], j: usize) -> u32 {
        let mut mask = 0;
        for y in 0..16 {
            mask |= Self::opaque(blocks, ids[j + 256 * y]) << (2 * y);
        }
        mask
    }
    pub(crate) fn opaque(blocks: &[Block], id: u16) -> u32 {
        if id == 0 {
            return 0;
        }
        let b = &blocks[id as usize - 1];
        // The product gives foliage partial transmission and open media unit loss.
        if b.surface.flags & 2 != 0 || b.light.loss > 1 {
            u32::from(b.halves)
        } else {
            0
        }
    }
}

// Half cells to solve in each column of a page, by layer and page. The second
// mask holds those under a changed cell, which also read the rain again.
type Marks = BTreeMap<[i32; 3], Box<[[u32; 2]; 256]>>;

fn spend(left: &mut usize, n: usize) -> Result<(), Error> {
    *left = left.checked_sub(n).ok_or(Error::Capacity)?;
    Ok(())
}

// Probe one indexed column. Even adversarial stacks are bounded. Missing
// masks and exhausted credit never certify a clear path.
const COLUMN_PAGES: usize = 128;

fn local_column(t: &Tile, x: i32, z: i32) -> Option<usize> {
    let [tx, _, tz] = t.placement.translation;
    let (mut u, mut v) = (i64::from(x) - i64::from(tx), i64::from(z) - i64::from(tz));
    for _ in 0..t.placement.yaw() {
        (u, v) = (v, !u);
    }
    if u >> 4 != i64::from(t.key[0]) || v >> 4 != i64::from(t.key[2]) {
        return None;
    }
    Some(((v & 15) * 16 + (u & 15)) as usize)
}

impl World<'_> {
    /// Conservative rain height. A cold bound alone cannot certify shelter at the eye.
    /// Pass positive infinity for the precipitation ceiling.
    pub fn rain_top(&self, at: [f64; 3], attached: impl Fn(u64) -> bool) -> Result<f64, Error> {
        let [x, z] = [query::floor(at[0])?, query::floor(at[2])?];
        let (a, b) = (x >> 4, z >> 4);
        let j = ((z & 15) * 16 + (x & 15)) as usize;
        let mut left = COLUMN_PAGES;
        let mut boxes = COLUMN_PAGES * 16;
        let mut cold = f64::NEG_INFINITY;
        let mut top = self
            .occluders
            .decks
            .get(&[x, z])
            .map_or(f64::NEG_INFINITY, |d| f64::from(d[1]) * 0.5);
        let mut visit = |i: usize, k: usize| -> Result<(), Error> {
            let tile = &self.tiles[i];
            let base =
                f64::from(tile.placement.translation[1]) * 0.5 + f64::from(tile.key[1]) * 16.;
            if base + 16. <= top {
                return Ok(());
            }
            let column: [u16; 16] = if tile.base.is_none() {
                let Lighting::Structure {
                    mask: Some(mask), ..
                } = tile.lighting
                else {
                    // A cold page can hide a roof within its extent, never above it.
                    cold = cold.max(base + 16. + self.overhang.max[1]);
                    return Ok(());
                };
                if mask.0[k] != 0 {
                    top = top.max(base + f64::from(32 - mask.0[k].leading_zeros()) * 0.5);
                }
                let mut column = [0; 16];
                for (row, id) in mask.parts(k) {
                    column[row] = id;
                }
                column
            } else {
                let ids = self.ids(i);
                core::array::from_fn(|row| ids[k + row * 256])
            };
            let (mut u, mut v) = (at[0] - f64::from(x), at[2] - f64::from(z));
            for _ in 0..tile.placement.yaw() {
                (u, v) = (v, 1. - u);
            }
            for (row, id) in column.into_iter().enumerate().rev() {
                let Some(id) = id.checked_sub(1) else {
                    continue;
                };
                let block = self.blocks.get(id as usize).ok_or(Error::Palette)?;
                if block.mask == 0 {
                    continue;
                }
                let mut index = 0;
                while let Some(b) = block.bounds(index) {
                    spend(&mut boxes, 1)?;
                    index += 1;
                    if u >= b.min[0] && u <= b.max[0] && v >= b.min[2] && v <= b.max[2] {
                        top = top.max(base + row as f64 + b.max[1]);
                    }
                }
                if top >= base + row as f64 {
                    break;
                }
            }
            Ok(())
        };
        for (_, &i) in self
            .terrain
            .range([a, b, i32::MIN]..=[a, b, i32::MAX])
            .rev()
        {
            spend(&mut left, 1)?;
            visit(i.ok_or(Error::Unavailable)?, j)?;
        }
        if let Some(list) = self.occluders.placed.get(&[a, b]) {
            spend(&mut left, list.len())?;
            for &i in list {
                let t = &self.tiles[i];
                if attached(t.placement.id)
                    && let Some(k) = local_column(t, x, z)
                {
                    visit(i, k)?;
                }
            }
        }
        if top <= at[1] && at[1] < cold {
            return Err(Error::Unavailable);
        }
        Ok(top.max(cold))
    }

    /// Authenticated bridge spans, in world columns and half-block ticks.
    pub fn with_decks(mut self, spans: &[[i32; 6]]) -> Result<Self, Error> {
        let columns = Arc::get_mut(
            &mut Arc::get_mut(&mut self.directory)
                .ok_or(Error::Stale)?
                .occluders,
        )
        .ok_or(Error::Stale)?;
        for &[x, y, z, u, v, w] in spans {
            if u <= x || w <= z || v <= y || u.abs_diff(x) > 256 || w.abs_diff(z) > 256 {
                return Err(Error::Coordinate);
            }
            for a in x..u {
                for b in z..w {
                    columns.decks.insert([a, b], [y, v]);
                }
            }
        }
        self.account()?;
        Ok(self)
    }
}

impl Projection<'_> {
    fn column_bits(&self, i: usize, j: usize, pending: bool) -> Result<u32, Error> {
        self.tiles[i].base.ok_or(Error::Unavailable)?;
        let ids = if pending {
            &self.page(i).ids
        } else {
            &self.live[i].ids
        };
        Ok(SkyMask::column(self.blocks, ids, j))
    }

    fn sky_column(
        &self,
        [x, y, z]: Tick,
        pending: bool,
        left: &mut usize,
        include_cover: bool,
        diagnose: Option<bool>,
        parts: Option<&mut Vec<(usize, aperture::Part)>>,
    ) -> Result<Column, Error> {
        self.column_at(
            [x, y, z],
            left,
            |i| {
                let row = if pending {
                    &self.page(i).ids
                } else {
                    &self.live[i].ids
                };
                (row.as_ref(), matches!(row, alloc::borrow::Cow::Owned(_)))
            },
            include_cover.then_some(&self.apertures),
            diagnose,
            parts,
        )
    }
}

impl Directory<'_> {
    fn outside_ground(&self, p: Tick) -> bool {
        !self.leaves.is_empty() && self.air_owner(address_tick(p).0).is_none()
    }

    fn column_at<'a>(
        &self,
        [x, y, z]: Tick,
        left: &mut usize,
        ids: impl Fn(usize) -> (&'a [u16], bool),
        apertures: Option<&aperture::Apertures>,
        diagnose: Option<bool>,
        mut parts: Option<&mut Vec<(usize, aperture::Part)>>,
    ) -> Result<Column, Error> {
        let (a, b) = (x >> 4, z >> 4);
        if self.outside_ground([x, y, z]) {
            return Ok(Column::new(u64::MAX, true));
        }
        let j = ((z & 15) * 16 + (x & 15)) as usize;
        let mut solid = 0u64;
        let mut above = false;
        let mut missing = 0;
        // Bit 63 also records unresolved vertical cover above the ray window.
        let mut cold = |dy: i64, end: i64, owner, brick| {
            if diagnose.is_some_and(|shaft| shaft || dy <= 0) {
                return Err(Error::MissingSky {
                    owner,
                    brick,
                    sample: [x, y, z],
                });
            }
            missing |= (u64::MAX >> (64 - end.min(64))) & (u64::MAX << dy.clamp(0, 63));
            Ok(())
        };
        let mut merge = |bits: u32, dy: i64| {
            if bits == 0 {
                return;
            }
            if dy < 0 {
                solid |= u64::from(bits) >> -dy;
            } else if dy >= 64 {
                above = true;
            } else {
                let shifted = u128::from(bits) << dy;
                solid |= shifted as u64;
                above |= shifted >> 64 != 0;
            }
        };
        for (&[_, _, layer], &i) in self.terrain.range([a, b, y >> 5]..=[a, b, i32::MAX]) {
            spend(left, 1)?;
            let dy = i64::from(layer) * 32 - i64::from(y);
            if let Some(slot) = i.filter(|&slot| self.tiles[slot].base.is_some()) {
                merge(SkyMask::column(self.blocks, ids(slot).0, j), dy);
            } else if apertures.is_some() {
                cold(dy, dy + 32, 0, [a, layer, b])?;
            } else {
                return Err(Error::Unavailable);
            }
        }
        let Some(apertures) = apertures else {
            return Ok(Column::new(solid, above));
        };
        if let Some(&[lo, hi]) = self.occluders.decks.get(&[x, z]) {
            let start = (i64::from(lo) - i64::from(y)).clamp(0, 64);
            let end = (i64::from(hi) - i64::from(y)).clamp(0, 65);
            let bits = (1u128 << end) - (1u128 << start);
            merge(bits as u32, 0);
            merge((bits >> 32) as u32, 32);
            merge((bits >> 64) as u32, 64);
        }
        if let Some(list) = self.occluders.placed.get(&[a, b]) {
            for &i in list {
                spend(left, 1)?;
                let t = self.tiles[i];
                let ty = t.placement.translation[1];
                let dy = i64::from(t.key[1]) * 32 + i64::from(ty) - i64::from(y);
                if dy <= -32 {
                    continue;
                }
                let Some(local) = local_column(&t, x, z) else {
                    continue;
                };
                let mask = match t.lighting {
                    Lighting::Structure { mask, .. } => mask,
                    _ => None,
                };
                let cells = t.base.map(|_| ids(i));
                let mut insert = |row: usize, id: u16, shape: &aperture::Aperture| {
                    let offset = dy + 2 * row as i64;
                    let Some(out) = &mut parts else {
                        return merge(u32::from(shape.cover), offset);
                    };
                    if offset >= 64 {
                        return merge(1, offset);
                    }
                    // Vertical placement is in half ticks. A shifted shape
                    // contributes to both of the receiving cells it touches.
                    for y in offset.max(0) / 2..=(offset + 1).min(63).div_euclid(2) {
                        let shift = (offset - 2 * y) as i8;
                        if shift == 0 || shape.halves & (if shift > 0 { 1 } else { 2 }) != 0 {
                            out.push((y as usize, (id, t.placement.yaw(), shift)));
                        }
                    }
                };
                if let Some(mask) = mask
                    && !matches!(cells, Some((_, true)))
                {
                    for (row, id) in mask.parts(local) {
                        insert(row, id, apertures.get(id, 0).ok_or(Error::Palette)?);
                    }
                    merge(mask.0[local], dy);
                    continue;
                }
                if t.base.is_none() {
                    // Bound a cold page by the real shell, excluding brick padding.
                    let Lighting::Structure { size, .. } = t.lighting else {
                        return Err(Error::Unavailable);
                    };
                    let roof = i64::from(ty) + 2 * i64::from(size[1]) - i64::from(y);
                    if 16 * t.key[0] + ((local % 16) as i32) < size[0]
                        && 16 * t.key[2] + ((local / 16) as i32) < size[2]
                        && roof > 0
                    {
                        cold(dy, (dy + 32).min(roof), t.placement.id, t.key)?;
                    }
                    continue;
                }
                let mut bits = 0;
                for row in 0..16 {
                    let id = cells.unwrap().0[local + 256 * row];
                    if let Some(shape) = apertures.get(id, 0) {
                        insert(row, id, shape);
                    } else {
                        bits |= SkyMask::opaque(self.blocks, id) << (2 * row);
                    }
                }
                merge(bits, dy);
            }
        }
        let mut column = Column::new(solid, above);
        column.missing = missing;
        Ok(column)
    }
}

impl Projection<'_> {
    fn sky_window(
        &self,
        [x, y, z]: Tick,
        side: usize,
        pending: bool,
        left: &mut usize,
    ) -> Result<Vec<Column>, Error> {
        spend(left, side * side)?;
        let mut cols = Vec::with_capacity(side * side);
        for dz in 0..side as i32 {
            for dx in 0..side as i32 {
                cols.push(self.sky_column(
                    [
                        x.checked_add(dx).ok_or(Error::Coordinate)?,
                        y,
                        z.checked_add(dz).ok_or(Error::Coordinate)?,
                    ],
                    pending,
                    left,
                    true,
                    None,
                    None,
                )?);
            }
        }
        Ok(cols)
    }

    // Resolve ownership only on the first unblocked ray with an unknown sample.
    fn missing_sky(&self, mut p: Tick, pending: bool, (offset, shaft): (Tick, bool)) -> Error {
        for (v, delta) in p.iter_mut().zip(offset) {
            let Some(n) = v.checked_add(delta) else {
                return Error::Coordinate;
            };
            *v = n;
        }
        let mut left = self.budget.steps;
        self.sky_column(p, pending, &mut left, true, Some(shaft), None)
            .err()
            .unwrap_or(Error::Unavailable)
    }

    fn air_light(&self, [x, y, z]: Tick, pending: bool) -> Result<(u16, u16), Error> {
        // Every direction starts in the origin column. Outside the published
        // leaves that sample is solid, so no other page can affect the result.
        if self.outside_ground([x, y, z]) {
            return Ok((0, 0));
        }
        let mut left = self.budget.steps;
        let cols = self.sky_window(
            [
                x.checked_sub(12).ok_or(Error::Coordinate)?,
                y,
                z.checked_sub(12).ok_or(Error::Coordinate)?,
            ],
            WIDTH,
            pending,
            &mut left,
        )?;
        let at = cols.len() / 2;
        let sky = visibility(&cols, WIDTH, at, 1)
            .map_err(|gap| self.missing_sky([x, y, z], pending, gap))?[0];
        Ok((
            u16::from(sky) | (u16::from(cols[at].covered & 1 == 0) << 12),
            0,
        ))
    }

    fn ground_values(&mut self, i: usize) -> Result<&mut [u16], Error> {
        let Lighting::Ground(bytes) = self.tiles[i].lighting else {
            return Err(Error::Invalid);
        };
        let values = self
            .touch(i, false)?
            .ground
            .as_mut()
            .ok_or(Error::Invalid)?;
        if values.is_empty() {
            values
                .try_reserve_exact(2 * CELLS)
                .map_err(|_| Error::Capacity)?;
            values.extend(
                bytes
                    .chunks_exact(2)
                    .cycle()
                    .take(2 * CELLS)
                    .map(|p| u16::from_le_bytes([p[0], p[1]])),
            );
        }
        Ok(values)
    }

    fn write_tick(&mut self, i: usize, j: usize, next: u16) -> Result<(), Error> {
        self.ground_values(i)?[j] = next;
        // A tick on a brick boundary contributes to the neighbouring lattice
        // on each incident axis, including diagonal edges and corners.
        let neighbours = |v: usize, end| -i32::from(v == 0)..=i32::from(v == end);
        let [x, y, z] = self.tiles[i].key;
        for dx in neighbours(j % 16, 15) {
            for dz in neighbours(j / 16 % 16, 15) {
                for dy in neighbours(j / 256, 31) {
                    if [dx, dy, dz] != [0; 3]
                        && let Some(t) = self.lookup(Cell(0, [x + dx, y + dy, z + dz]))?
                    {
                        self.touch(t, false)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn mark_band(
        &self,
        [x, y, z]: Tick,
        first: i32,
        layer: i32,
        low: i32,
        marks: &mut Marks,
        left: &mut usize,
    ) -> Result<(), Error> {
        let bottom = layer.checked_mul(32).ok_or(Error::Coordinate)?;
        // Reverse the bounded stencil for the two changed halves. Only the
        // final offsets depend on the vertical shaft below the changed cell.
        let mut dirty = [0u32; SUPPORT];
        for dir in &SKY {
            spend(left, dir.len)?;
            for (n, &[dx, dy, dz]) in dir.samples[..dir.len].iter().enumerate() {
                let at = (12 - i32::from(dx) + 25 * (12 - i32::from(dz))) as usize;
                let high = i64::from(y) + 2 - i64::from(dy) - i64::from(bottom);
                let start = if n + 1 == dir.len {
                    i64::from(low) - i64::from(dy) - i64::from(bottom)
                } else {
                    i64::from(first) - i64::from(dy) - i64::from(bottom)
                };
                dirty[at] |= ((1u64 << high.clamp(0, 32)) - (1u64 << start.clamp(0, 32))) as u32;
            }
        }
        dirty[SUPPORT / 2] |= ((1u64 << (i64::from(y) + 2 - i64::from(bottom)).clamp(0, 32))
            - (1u64 << (i64::from(low) - i64::from(bottom)).clamp(0, 32)))
            as u32;
        // A deep shaft can have just one air column. Discard buried origins
        // before requesting their halo, which may be outside the resident set.
        for (k, mut mask) in dirty.into_iter().enumerate() {
            if mask == 0 {
                continue;
            }
            let p = [
                x - 12 + (k % WIDTH) as i32,
                bottom,
                z - 12 + (k / WIDTH) as i32,
            ];
            let (key, j) = address_tick(p);
            spend(left, 1)?;
            let Some(i) = self.lookup(key)? else { continue };
            let edited = k == SUPPORT / 2;
            if !edited {
                mask &= !self.column_bits(i, j, true)?;
            }
            if mask != 0 {
                let page = marks
                    .entry([layer, key.1[0], key.1[2]])
                    .or_insert_with(|| Box::new([[0; 2]; 256]));
                page[j][0] |= mask;
                page[j][1] |= if edited { mask } else { 0 };
            }
        }
        Ok(())
    }

    // Overlapping edits share one solve of each marked column. A column read
    // for one page serves its neighbours in the same layer.
    fn solve_marks(
        &mut self,
        marks: &Marks,
        cancel: &mut dyn FnMut() -> bool,
    ) -> Result<(), Error> {
        let mut read = BTreeMap::<[i32; 3], Box<[Option<Column>; 256]>>::new();
        for (&[layer, a, b], page) in marks {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let mut left = self.budget.steps;
            read.retain(|k, _| k[0] == layer && k[1] + 1 >= a);
            let bottom = layer * 32;
            let (mut lo, mut hi) = ([15; 2], [0; 2]);
            for (j, _) in page.iter().enumerate().filter(|(_, m)| m[0] != 0) {
                for (k, v) in [j % 16, j / 16].into_iter().enumerate() {
                    lo[k] = lo[k].min(v);
                    hi[k] = hi[k].max(v);
                }
            }
            let side = hi[0] - lo[0] + WIDTH;
            let start = [a * 16 + lo[0] as i32 - 12, b * 16 + lo[1] as i32 - 12];
            let area = side * (hi[1] - lo[1] + WIDTH);
            spend(&mut left, area)?;
            let mut cols = vec![Column::default(); area];
            let end = [start[0] + side as i32, start[1] + (area / side) as i32];
            for u in start[0] >> 4..=(end[0] - 1) >> 4 {
                for v in start[1] >> 4..=(end[1] - 1) >> 4 {
                    let shared = read
                        .entry([layer, u, v])
                        .or_insert_with(|| Box::new([None; 256]));
                    for z in start[1].max(v * 16)..end[1].min(v * 16 + 16) {
                        for x in start[0].max(u * 16)..end[0].min(u * 16 + 16) {
                            let slot = &mut shared[((z & 15) * 16 + (x & 15)) as usize];
                            let col = match *slot {
                                Some(col) => col,
                                None => {
                                    let at = [x, bottom, z];
                                    self.sky_column(at, true, &mut left, true, None, None)?
                                }
                            };
                            *slot = Some(col);
                            cols[(x - start[0]) as usize + side * (z - start[1]) as usize] = col;
                        }
                    }
                }
            }
            for (j, &[mut mask, edited]) in page.iter().enumerate().filter(|(_, m)| m[0] != 0) {
                let at = j % 16 - lo[0] + RADIUS + side * (j / 16 - lo[1] + RADIUS);
                let p = [a * 16 + (j % 16) as i32, bottom, b * 16 + (j / 16) as i32];
                spend(&mut left, SKY.len() + mask.count_ones() as usize)?;
                let bytes = visibility(&cols, side, at, mask)
                    .map_err(|gap| self.missing_sky(p, true, gap))?;
                let i = self.lookup(address_tick(p).0)?.ok_or(Error::Unavailable)?;
                while mask != 0 {
                    let h = mask.trailing_zeros() as usize;
                    mask &= mask - 1;
                    let q = [p[0], bottom + h as i32, p[2]];
                    let old = self.near_tick(q, true, i)?.ok_or(Error::Unavailable)?.0;
                    let rain = if edited >> h & 1 != 0 {
                        u16::from(cols[at].covered >> h & 1 == 0) << 12
                    } else {
                        old & RAIN
                    };
                    let next = old & !ENVIRONMENT | rain | u16::from(bytes[h]);
                    if next != old {
                        self.write_tick(i, j + 256 * h, next)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn mark_sky(
        &self,
        p: Tick,
        first: i32,
        marks: &mut Marks,
        left: &mut usize,
    ) -> Result<(), Error> {
        let [x, y, z] = p;
        if x.checked_add(24).is_none()
            || x.checked_sub(24).is_none()
            || z.checked_add(24).is_none()
            || z.checked_sub(24).is_none()
        {
            return Err(Error::Coordinate);
        }
        let mut low = i32::MIN;
        for (&[_, _, layer], &i) in self
            .terrain
            .range([x >> 4, z >> 4, i32::MIN]..=[x >> 4, z >> 4, first >> 5])
            .rev()
        {
            spend(left, 1)?;
            let bottom = layer.checked_mul(32).ok_or(Error::Coordinate)?;
            let bits = self.column_bits(
                i.ok_or(Error::Unavailable)?,
                ((z & 15) * 16 + (x & 15)) as usize,
                true,
            )?;
            let below = bits & ((1u64 << (first.abs_diff(bottom).min(32))) - 1) as u32;
            if below != 0 {
                low = bottom + 32 - below.leading_zeros() as i32;
                break;
            }
        }
        let mut layers = BTreeSet::new();
        for a in (x - 12) >> 4..=(x + 12) >> 4 {
            for b in (z - 12) >> 4..=(z + 12) >> 4 {
                for (&[_, _, layer], _) in self
                    .terrain
                    .range([a, b, low.saturating_sub(24) >> 5]..=[a, b, y.saturating_add(1) >> 5])
                {
                    spend(left, 1)?;
                    layers.insert(layer);
                }
            }
        }
        for layer in layers {
            self.mark_band(p, first, layer, low, marks, left)?;
        }
        Ok(())
    }

    fn init_ground(&mut self, i: usize, left: &mut usize) -> Result<(), Error> {
        let [x, y, z] = self.tiles[i].key;
        let start = |v: i32| {
            v.checked_mul(16)
                .and_then(|a| a.checked_sub(12))
                .ok_or(Error::Coordinate)
        };
        let cols = self.sky_window([start(x)?, y * 32, start(z)?], 40, true, left)?;
        let values = self.ground_values(i)?;
        for j in 0..256 {
            spend(left, 64)?;
            let at = j % 16 + 12 + 40 * (j / 16 + 12);
            let bytes = match visibility(&cols, 40, at, u32::MAX) {
                Ok(bytes) => bytes,
                Err(gap) => {
                    let origin = [x * 16 + (j % 16) as i32, y * 32, z * 16 + (j / 16) as i32];
                    return Err(self.missing_sky(origin, true, gap));
                }
            };
            for (h, sky) in bytes.into_iter().enumerate() {
                let rain = u16::from(cols[at].covered >> h & 1 == 0) << 12;
                values[j + 256 * h] = rain | u16::from(sky);
            }
        }
        Ok(())
    }
}
impl Projection<'_> {
    fn tick_value(&self, p: Tick, id: u16) -> Result<u16, Error> {
        if id != 0 {
            return Ok(0);
        }

        let mut block = 0;
        for d in 0..6 {
            let Some((v, other)) = self.near_tick(shift(p, d)?, true, usize::MAX)? else {
                continue;
            };
            let vertical = d / 2 == 1;

            let source = if other == 0 {
                half_level(v)
            } else {
                u16::from(self.blocks[other as usize - 1].light.emission.min(15)) * 2
            };
            block = block.max(source.saturating_sub(if vertical { 1 } else { 2 }));
        }
        Ok(((block / 2) << 8) | ((block & 1) << 13))
    }

    fn relax_tick(&mut self, p: Tick, incoming: Option<(usize, u16, u16)>) -> Result<(), Error> {
        let (key, j) = address_tick(p);
        let Some(i) = self.lookup(key)? else {
            return Ok(());
        };
        let (old, id) = self.near_tick(p, true, i)?.ok_or(Error::Invalid)?;
        if let Some((d, from, to)) = incoming {
            let loss = if d / 2 == 1 { 1 } else { 2 };
            if id != 0
                || half_level(old) == 30
                || !affects(half_level(old), half_level(from), half_level(to), loss)
            {
                return Ok(());
            }
        }
        let Lighting::Ground(bytes) = self.tiles[i].lighting else {
            return Err(Error::Invalid);
        };
        let k = 2 * j % bytes.len();
        let baked = u16::from_le_bytes([bytes[k], bytes[k + 1]]);
        let mut next = self.tick_value(p, id)?;
        // Baked block light is quantized to whole levels. Recovering an odd
        // remainder within the same bin is not a change to the baked field.
        if (next ^ baked) & 0x0f00 == 0 {
            next &= !(1 << 13);
        }
        next |= old & ENVIRONMENT;
        if next == old {
            return Ok(());
        }
        self.write_tick(i, j, next)?;
        self.enqueue(Cell(0, p), old)
    }
    pub(crate) fn relight_ground(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        // The step budget bounds one page or changed column, the edit budget their number.
        for n in 0..self.provisional.len() {
            let mut left = self.budget.steps;
            self.init_ground(self.provisional[n], &mut left)?;
        }
        // A shaft dug in one transaction shares one reverse stencil per band.
        let mut shafts = BTreeMap::new();
        self.queue.clear();
        for n in 0..self.edits.len() {
            let cell = self.edits[n].cell;
            let i = self.lookup(cell.address().0)?.ok_or(Error::Unavailable)?;
            let edit = self.edits[n];
            if !self.terrain.is_empty()
                && (SkyMask::opaque(self.blocks, edit.before)
                    != SkyMask::opaque(self.blocks, edit.after)
                    || [edit.before, edit.after]
                        .iter()
                        .any(|&id| self.apertures.get(id, 0).is_some()))
                && !matches!(self.tiles[i].lighting, Lighting::Unlit)
            {
                let [x, y, z] = self.tiles[i].placement.world_cell(cell.1)?;
                let span = shafts.entry([x, z]).or_insert([y, y]);
                span[0] = span[0].min(y);
                span[1] = span[1].max(y);
            }
            if !matches!(self.tiles[i].lighting, Lighting::Ground(_)) {
                continue;
            }
            let [x, y, z] = cell.1;
            let y = y.checked_mul(2).ok_or(Error::Coordinate)?;
            for tick in [y + 1, y] {
                self.relax_tick([x, tick, z], None)?
            }
        }
        let mut marks = Marks::new();
        for ([x, z], [first, last]) in shafts {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let mut left = self.budget.steps;
            self.mark_sky([x, last, z], first, &mut marks, &mut left)?;
        }
        self.solve_marks(&marks, cancel)?;
        let mut head = 0;
        while head < self.queue.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let (Cell(_, p), from) = self.queue[head];
            let to = self
                .near_tick(p, true, usize::MAX)?
                .ok_or(Error::Unavailable)?
                .0;
            head += 1;
            for d in 0..6 {
                self.relax_tick(shift(p, d)?, Some((d, from, to)))?;
            }
        }
        Ok(())
    }
}
