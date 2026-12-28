use crate::{compact::fraction, *};

pub type Point = [f64; 3];
#[derive(Clone, Copy, Debug)]
pub struct Bounds {
    pub min: Point,
    pub max: Point,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Hit {
    pub cell: Cell,
    pub time: f64,
    pub normal: [i8; 3],
    pub material: u16,
}

fn floor(v: f64) -> Result<i32, Error> {
    if !(i32::MIN as f64..i32::MAX as f64 + 1.).contains(&v) {
        return Err(Error::Coordinate);
    }
    let n = v as i32;
    Ok(n - i32::from((n as f64) > v))
}
fn start(p: Point) -> Result<[i32; 3], Error> {
    Ok([floor(p[0])?, floor(p[1])?, floor(p[2])?])
}

impl Bounds {
    fn local(self, f: Placement) -> Self {
        let a = f.local(self.min);
        let b = f.local(self.max);
        Self {
            min: core::array::from_fn(|i| a[i].min(b[i])),
            max: core::array::from_fn(|i| a[i].max(b[i])),
        }
    }
    fn check(self) -> Result<(), Error> {
        if (0..3).all(|a| {
            self.min[a].is_finite() && self.min[a] < self.max[a] && self.max[a].is_finite()
        }) {
            Ok(())
        } else {
            Err(Error::Coordinate)
        }
    }
    fn contact(self, v: Point, b: Self) -> Option<(f64, [i8; 3])> {
        let (mut enter, mut leave) = (f64::NEG_INFINITY, f64::INFINITY);
        let mut normal = [0; 3];
        for a in 0..3 {
            if v[a] == 0. {
                if self.max[a] < b.min[a]
                    || (self.max[a] == b.min[a] && self.min[a] != self.max[a])
                    || self.min[a] >= b.max[a]
                {
                    return None;
                }
                continue;
            }
            let t = (b.min[a] - self.max[a]) / v[a];
            let u = (b.max[a] - self.min[a]) / v[a];
            if t.min(u) > enter {
                enter = t.min(u);
                normal = [0; 3];
                normal[a] = if v[a] > 0. { -1 } else { 1 };
            }
            leave = leave.min(t.max(u));
        }
        (leave > enter.max(0.) && enter <= 1.)
            .then_some((enter.max(0.), if enter < 0. { [0; 3] } else { normal }))
    }
}
impl Block<'_> {
    fn bounds(&self, index: usize) -> Option<Bounds> {
        if !self.boxes.is_empty() {
            let b = self.boxes.get(index)?;
            return Some(Bounds {
                min: core::array::from_fn(|i| b[i] / 16.),
                max: core::array::from_fn(|i| b[i + 3] / 16.),
            });
        }
        let shape = self.palette.state(self.state)?.boxes().get(index)?;
        let point = |r: [u8; 3]| r.map(|rank| f64::from(fraction(self.palette, rank)));
        Some(Bounds {
            min: point(shape.low),
            max: point(shape.high),
        })
    }
}
impl World<'_> {
    /// Local solid bounds for exact shape queries in an engine's spatial index.
    pub fn cell_box(&self, cell: Cell, index: usize) -> Result<Option<Bounds>, Error> {
        let Some(i) = self.cell(cell)?.checked_sub(1) else {
            return Ok(None);
        };
        let block = self.blocks[i as usize];
        if block.mask == 0 {
            return Ok(None);
        }
        Ok(block.bounds(index))
    }
    fn intersect(
        &self,
        id: u16,
        p: Cell,
        bounds: Bounds,
        v: Point,
        mask: u32,
        best: &mut Option<Hit>,
    ) {
        if id == 0 {
            return;
        }
        let b = self.blocks[id as usize - 1];
        if b.mask & mask == 0 {
            return;
        }
        let mut index = 0;
        while let Some(mut solid) = b.bounds(index) {
            index += 1;
            for a in 0..3 {
                solid.min[a] += f64::from(p.1[a]);
                solid.max[a] += f64::from(p.1[a]);
            }
            if b.surface.flags & 32 != 0 && bounds.min != bounds.max {
                solid.max[1] = p.1[1] as f64 + 1.5;
            }
            if let Some((time, normal)) = bounds.contact(v, solid)
                && best.is_none_or(|h| {
                    // Equal contacts follow the exhaustive sweep's row order.
                    let row = |Cell(_, [x, y, z])| (y, z, x);
                    time < h.time || (time == h.time && row(p) < row(h.cell))
                })
            {
                *best = Some(Hit {
                    cell: p,
                    time,
                    normal,
                    material: id,
                });
            }
        }
    }
    pub(super) fn clear(&self, occupants: &[Bounds]) -> Result<(), Error> {
        for &bounds in occupants {
            bounds.check()?;
            for e in &self.edits {
                let mut hit = None;
                self.intersect(
                    e.after,
                    e.cell,
                    bounds.local(self.frame(e.cell.0)?),
                    [0.; 3],
                    u32::MAX,
                    &mut hit,
                );
                if hit.is_some() {
                    return Err(Error::Obstructed);
                }
            }
        }
        Ok(())
    }
    /// Zero displacement tests overlap. Time is a fraction of the displacement.
    pub fn sweep(&self, bounds: Bounds, v: Point, mask: u32) -> Result<Option<Hit>, Error> {
        bounds.check()?;
        if !v.iter().all(|x| x.is_finite()) {
            return Err(Error::Coordinate);
        }
        self.closest(|f| self.sweep_local(f.id, bounds.local(f), f.inverse_vector(v), mask))
    }
    fn closest(
        &self,
        mut query: impl FnMut(Placement) -> Result<Option<Hit>, Error>,
    ) -> Result<Option<Hit>, Error> {
        let mut best = None;
        for &f in &self.frames {
            if let Some(mut hit) = query(f)?
                && best.is_none_or(|h: Hit| hit.time < h.time)
            {
                hit.normal = f.rotate(hit.normal);
                best = Some(hit);
            }
        }
        Ok(best)
    }
    fn sweep_local(
        &self,
        id: u64,
        bounds: Bounds,
        v: Point,
        mask: u32,
    ) -> Result<Option<Hit>, Error> {
        let mut lo = start(core::array::from_fn(|a| bounds.min[a] + v[a].min(0.)))?;
        let mut hi = start(core::array::from_fn(|a| bounds.max[a] + v[a].max(0.)))?;
        for a in 0..3 {
            if v[a] < 0. && lo[a] as f64 == bounds.min[a] + v[a] {
                lo[a] = lo[a].checked_sub(1).ok_or(Error::Coordinate)?;
            }
            if hi[a] as f64 == bounds.max[a] + v[a].max(0.) && v[a] == 0. {
                hi[a] -= 1;
            }
            lo[a] = lo[a].saturating_sub(self.overhang[a]);
            hi[a] = hi[a].saturating_add(self.overhang[a]);
        }
        let mut best = None;
        let mut credit = self.budget.steps;
        for y in lo[1].saturating_sub(1)..=hi[1] {
            for z in lo[2]..=hi[2] {
                let mut x = lo[0];
                loop {
                    credit = credit.checked_sub(1).ok_or(Error::Capacity)?;
                    let (key, i) = address([x, y, z]);
                    let end = (x | 15).min(hi[0]);
                    if let Some(t) = self.lookup(Cell(id, key))? {
                        let page = &self.live[t];
                        let mut bits =
                            page.brick.occupancy()[i / 64] >> (i % 64) & ((1 << (end - x + 1)) - 1);
                        while bits != 0 {
                            let j = bits.trailing_zeros() as usize;
                            bits &= bits - 1;
                            self.intersect(
                                page.ids[i + j],
                                Cell(id, [x + j as i32, y, z]),
                                bounds,
                                v,
                                mask,
                                &mut best,
                            );
                        }
                    }
                    if end == hi[0] {
                        break;
                    }
                    x = end + 1;
                }
            }
        }
        Ok(best)
    }
    pub fn ray(&self, origin: Point, v: Point, mask: u32) -> Result<Option<Hit>, Error> {
        if !v.iter().all(|x| x.is_finite()) || v == [0.; 3] {
            return Err(Error::Coordinate);
        }
        self.closest(|f| self.ray_local(f.id, f.local(origin), f.inverse_vector(v), mask))
    }
    fn ray_local(&self, id: u64, origin: Point, v: Point, mask: u32) -> Result<Option<Hit>, Error> {
        let point = Bounds {
            min: origin,
            max: origin,
        };
        let mut hit = None;
        let mut credit = self.budget.steps;
        let mut cell = start(origin)?;
        let step = v.map(|x| if x > 0. { 1 } else { -1 });
        let entry = |a: usize, coordinate: i32| {
            if v[a] == 0. {
                return f64::INFINITY;
            }
            (f64::from(coordinate) + if step[a] > 0 { 1. } else { 0. } - origin[a]) / v[a]
        };
        let mut next: Point = core::array::from_fn(|a| entry(a, cell[a]));
        while credit > 0 {
            credit -= 1;
            let owner = Cell(id, cell);
            let block = self.cell(owner)?;
            if block != 0 {
                self.intersect(block, owner, point, v, mask, &mut hit);
            }
            if self.overhang != [0; 3] {
                let range = |a: usize| {
                    cell[a].saturating_sub(self.overhang[a])
                        ..=cell[a].saturating_add(self.overhang[a])
                };
                for y in range(1) {
                    for z in range(2) {
                        for x in range(0) {
                            let p = Cell(id, [x, y, z]);
                            if p == owner {
                                continue;
                            }
                            credit = credit.checked_sub(1).ok_or(Error::Capacity)?;
                            let block = self.cell(p)?;
                            if block != 0 && !self.blocks[block as usize - 1].boxes.is_empty() {
                                self.intersect(block, p, point, v, mask, &mut hit);
                            }
                        }
                    }
                }
            }
            // The neighbourhood already covers the full reach at this entry.
            // A proxy may hit beyond the cell, where a closer solid can still win.
            let t = next[0].min(next[1]).min(next[2]);
            if t > 1. || hit.is_some_and(|h| t > h.time) {
                return Ok(hit);
            }
            for a in 0..3 {
                if next[a] == t {
                    cell[a] = cell[a].checked_add(step[a]).ok_or(Error::Coordinate)?;
                    next[a] = entry(a, cell[a]);
                }
            }
        }
        Err(Error::Capacity)
    }
}
