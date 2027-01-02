use crate::*;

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

pub(crate) fn floor(v: f64) -> Result<i32, Error> {
    if !(i32::MIN as f64..i32::MAX as f64 + 1.).contains(&v) {
        return Err(Error::Coordinate);
    }
    let n = v as i32;
    Ok(n - i32::from((n as f64) > v))
}

impl Bounds {
    /// Recover the initial probe from the broad phase's swept envelope.
    pub fn initial(mut self, delta: Point) -> Self {
        for (i, d) in delta.into_iter().enumerate() {
            self.min[i] -= d.min(0.);
            self.max[i] -= d.max(0.);
        }
        self
    }
    /// The envelope of the probe at both ends of the displacement.
    fn swept(mut self, delta: Point) -> Self {
        for (i, d) in delta.into_iter().enumerate() {
            self.min[i] += d.min(0.);
            self.max[i] += d.max(0.);
        }
        self
    }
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
    pub(crate) fn bounds(&self, index: usize) -> Option<Bounds> {
        if !self.boxes.is_empty() {
            let mut b = *self.boxes.get(index)?;
            if self.palette.is_none() {
                for _ in 0..self.state & 3 {
                    b = [16. - b[5], b[1], b[0], 16. - b[2], b[4], b[3]];
                }
            }
            return Some(Bounds {
                min: core::array::from_fn(|i| b[i] / 16.),
                max: core::array::from_fn(|i| b[i + 3] / 16.),
            });
        }
        let palette = self.palette?;
        let shape = palette.state(self.state)?.boxes().get(index)?;
        let point = |r: [u8; 3]| r.map(|rank| f64::from(fraction(palette, rank)));
        Some(Bounds {
            min: point(shape.low),
            max: point(shape.high),
        })
    }
}
impl Block<'_> {
    pub(crate) fn plant(&self) -> bool {
        self.palette
            .is_some_and(|p| p.crossed(p.state(self.state).unwrap()))
    }
    /// The solid boxes that reach the top of the cell: what a plant above stands on.
    fn tops(&self) -> impl Iterator<Item = Bounds> {
        let count = if self.mask == 0 { 0 } else { usize::MAX };
        (0..count)
            .map_while(|i| self.bounds(i))
            .filter(|b| b.max[1] == 1.)
    }
}
impl World<'_> {
    /// Whether `after` still covers all of the top face that `before` offers.
    pub(crate) fn holds(&self, before: u16, after: u16) -> bool {
        let block = |id: u16| id.checked_sub(1).map(|i| &self.blocks[i as usize]);
        block(before).into_iter().flat_map(Block::tops).all(|a| {
            let shared =
                |b: &Bounds, i: usize| (a.max[i].min(b.max[i]) - a.min[i].max(b.min[i])).max(0.);
            let kept: f64 = block(after)
                .into_iter()
                .flat_map(Block::tops)
                .map(|b| shared(&b, 0) * shared(&b, 2))
                .sum();
            kept >= shared(&a, 0) * shared(&a, 2) - 1e-9
        })
    }
    /// The lowest and highest `[x, z]` column of 16 by 16 blocks whose bricks can reach `bounds`.
    fn columns(&self, bounds: Bounds) -> Result<[[i32; 2]; 2], Error> {
        let reach = self.overhang;
        let margin = reach.max[0]
            .max(reach.max[2])
            .max(-reach.min[0])
            .max(-reach.min[2]);
        let low =
            |axis: usize| Ok::<_, Error>(floor(bounds.min[axis] - margin)?.saturating_sub(1) >> 4);
        let high = |axis: usize| Ok::<_, Error>(floor(bounds.max[axis] + margin)? >> 4);
        Ok([[low(0)?, low(2)?], [high(0)?, high(2)?]])
    }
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
        // The full selection ray includes passable crossed blocks. A sweep
        // or collision ray still sees only the requested physical masks.
        if b.mask & mask == 0 && !(mask == u32::MAX && bounds.min == bounds.max && b.plant()) {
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
    pub(super) fn clear(&self, edits: &[Edit], occupants: &[Bounds]) -> Result<(), Error> {
        for &bounds in occupants {
            bounds.check()?;
            for e in edits {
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
        self.cast(bounds.min, Some(bounds.max), v, mask, |_| true)
    }
    pub fn ray(&self, origin: Point, v: Point, mask: u32) -> Result<Option<Hit>, Error> {
        self.cast(origin, None, v, mask, |_| true)
    }
    /// A ray or box sweep through the placements present at a simulation cut.
    ///
    /// Only the terrain and the placements whose columns meet the swept envelope are walked,
    /// each with the whole step budget. Passing over another placement compares four numbers
    /// and spends no step, so the choice costs the number of placements and allocates nothing.
    pub fn cast(
        &self,
        min: Point,
        max: Option<Point>,
        v: Point,
        mask: u32,
        attached: impl Fn(u64) -> bool,
    ) -> Result<Option<Hit>, Error> {
        let bounds = Bounds {
            min,
            max: max.unwrap_or(min),
        };
        if max.is_some() {
            bounds.check()?;
        } else if v == [0.; 3] {
            return Err(Error::Coordinate);
        }
        if !v.iter().all(|x| x.is_finite()) {
            return Err(Error::Coordinate);
        }
        let mut best = None;
        let mut path = Traversal::new(f64::INFINITY, bounds.min != bounds.max, self.budget.steps);
        let [low, high] = self.columns(bounds.swept(v))?;
        let ground = self.frames.first().filter(|f| f.id == 0).copied();
        let near = self
            .occluders
            .spans
            .iter()
            .filter(|(_, [a, b])| (0..2).all(|i| a[i] <= high[i] && b[i] >= low[i]));
        for f in ground.into_iter().chain(near.map(|&(f, _)| f)) {
            if !attached(f.id) {
                continue;
            }
            let b = bounds.local(f);
            let d = f.inverse_vector(v);
            let mut hit = None;
            path.remaining = self.budget.steps;
            path.visit(self, f.id, b, d, None, |p, id| {
                self.intersect(id, p, b, d, mask, &mut hit);
                Ok(hit.map_or(f64::INFINITY, |h| h.time))
            })?;
            if let Some(mut h) = hit
                && best.is_none_or(|old: Hit| h.time < old.time)
            {
                h.normal = f.rotate(h.normal);
                best = Some(h);
            }
        }
        if path.unknown() <= 1. {
            Err(Error::Unavailable)
        } else {
            Ok(best)
        }
    }
}

/// Fractions along one displacement, shared by all placements and contact sources.
pub struct Traversal {
    stop: f64,
    missing: f64,
    movement: bool,
    remaining: usize,
}
impl Traversal {
    pub fn new(stop: f64, movement: bool, remaining: usize) -> Self {
        Self {
            stop,
            missing: f64::INFINITY,
            movement,
            remaining,
        }
    }
    pub fn remaining(&self) -> usize {
        self.remaining
    }
    /// Collect the distinct frames in a swept world envelope, in owner order.
    /// Charge empty columns as well as candidates before entering the narrow phase.
    pub fn placements(
        &mut self,
        world: &World<'_>,
        bounds: Bounds,
    ) -> Result<impl Iterator<Item = (Placement, Option<[i32; 3]>)> + use<>, Error> {
        let [low, high] = world.columns(bounds)?;
        let mut frames = alloc::collections::BTreeMap::new();
        if let Some(&p) = world.frames.first().filter(|f| f.id == 0) {
            frames.insert(0, (p, None));
        }
        for x in low[0]..=high[0] {
            for z in low[1]..=high[1] {
                self.remaining = self.remaining.checked_sub(1).ok_or(Error::Capacity)?;
                let Some(list) = world.occluders.placed.get(&[x, z]) else {
                    continue;
                };
                self.remaining = self
                    .remaining
                    .checked_sub(list.len())
                    .ok_or(Error::Capacity)?;
                for &i in list {
                    let t = &world.tiles[i];
                    let size = match t.lighting {
                        Lighting::Structure { size, .. } => Some(size),
                        _ => None,
                    };
                    frames.insert(t.placement.id, (t.placement, size));
                }
            }
        }
        Ok(frames.into_values())
    }
    /// Only contacts strictly before this fraction are certain.
    pub fn unknown(&self) -> f64 {
        if self.missing <= self.stop {
            self.missing
        } else {
            f64::INFINITY
        }
    }
    /// Visit local owners in leading-face order. The callback narrows the search
    /// after an exact contact. A missing owner can still tie a known contact.
    pub fn visit(
        &mut self,
        world: &World<'_>,
        id: u64,
        b: Bounds,
        d: Point,
        size: Option<[i32; 3]>,
        mut visit: impl FnMut(Cell, u16) -> Result<f64, Error>,
    ) -> Result<(), Error> {
        let mut cells = world.reader();
        self.walk(world, b, d, size, (1., id), |cell| {
            let p = Cell(id, cell);
            match cells.cell(p)? {
                0 => Ok(f64::INFINITY),
                block => visit(p, block),
            }
        })
    }
    /// The web spatial index already has exact contacts. Only visit terrain brick keys.
    pub fn terrain(&mut self, world: &World<'_>, b: Bounds, d: Point) -> Result<(), Error> {
        self.walk(world, b, d, None, (16., 0), |key| {
            world.lookup(Cell(0, key))?;
            Ok(f64::INFINITY)
        })
    }
    fn walk(
        &mut self,
        world: &World<'_>,
        mut b: Bounds,
        d: Point,
        size: Option<[i32; 3]>,
        (side, owner): (f64, u64),
        mut visit: impl FnMut([i32; 3]) -> Result<f64, Error>,
    ) -> Result<(), Error> {
        let reach = if owner == 0 {
            world.terrain_reach
        } else {
            world.overhang
        };
        for i in 0..3 {
            b.min[i] -= reach.max[i];
            b.max[i] -= reach.min[i];
        }
        if self.movement {
            b.min[1] -= (world.fence - reach.max[1]).max(0.);
        }
        let d = d.map(|x| x / side);
        b.min = b.min.map(|x| x / side);
        b.max = b.max.map(|x| x / side);
        let axis = (0..3)
            .max_by(|&i, &j| d[i].abs().total_cmp(&d[j].abs()))
            .unwrap();
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        let range = |i: usize, enter: f64, leave: f64| -> Result<_, Error> {
            let first = b.min[i] + d[i] * if d[i] < 0. { leave } else { enter };
            let last = b.max[i] + d[i] * if d[i] < 0. { enter } else { leave };
            let mut lo = floor(first)?;
            if f64::from(lo) == first {
                lo = lo.saturating_sub(1);
            }
            let mut hi = floor(last)?;
            if let Some(s) = size {
                lo = lo.max(0);
                hi = hi.min(s[i] - 1);
            }
            Ok(lo..=hi)
        };
        let interval = |i: usize, n: i32| {
            if d[i] == 0. {
                return (0., 1.);
            }
            let a = (f64::from(n) - b.max[i]) / d[i];
            let z = (f64::from(n) + 1. - b.min[i]) / d[i];
            (a.min(z).max(0.), a.max(z).min(1.))
        };
        let end = self.stop.min(self.missing).min(1.);
        for i in 0..3 {
            if range(i, 0., end)?.is_empty() {
                return Ok(());
            }
        }
        let span = range(axis, 0., end)?;
        // Keep cold owners in the walk. Only gaps in the directory are air.
        let mut levels = alloc::vec::Vec::new();
        let stride = if side == 1. { 16 } else { 1 };
        let sparse =
            owner == 0 && axis == 1 && span.end().saturating_sub(*span.start()) > 2 * stride;
        if sparse {
            let pages = |r: &core::ops::RangeInclusive<i32>| {
                r.start().div_euclid(stride)..=r.end().div_euclid(stride)
            };
            let y = pages(&span);
            let z = pages(&range(2, 0., end)?);
            for x in pages(&range(0, 0., end)?) {
                for z in z.clone() {
                    self.remaining = self.remaining.checked_sub(1).ok_or(Error::Capacity)?;
                    for (&[_, _, level], _) in
                        world.terrain.range([x, z, *y.start()]..=[x, z, *y.end()])
                    {
                        self.remaining = self.remaining.checked_sub(1).ok_or(Error::Capacity)?;
                        levels.push(level);
                    }
                }
            }
            levels.sort_unstable();
            levels.dedup();
        }
        let mut slabs = (!sparse)
            .then_some(span.clone())
            .into_iter()
            .flatten()
            .chain(levels.into_iter().flat_map(|y| {
                let low = y * stride;
                low.max(*span.start())..=(low + (stride - 1)).min(*span.end())
            }));
        let mut cell = [0; 3];
        while let Some(n) = if d[axis] < 0. {
            slabs.next_back()
        } else {
            slabs.next()
        } {
            let (enter, leave) = interval(axis, n);
            if enter > self.stop.min(self.missing) {
                break;
            }
            cell[axis] = n;
            for row in range(u, enter, leave)? {
                cell[u] = row;
                let (a, z) = interval(u, row);
                let (first, last) = (a.max(enter), z.min(leave));
                if first > last {
                    continue;
                }
                for col in range(v, first, last)? {
                    self.remaining = self.remaining.checked_sub(1).ok_or(Error::Capacity)?;
                    cell[v] = col;
                    let (a, z) = interval(v, col);
                    let t = first.max(a);
                    if t > last.min(z).min(self.stop).min(self.missing) {
                        continue;
                    }
                    match visit(cell) {
                        Err(Error::Unavailable) => self.missing = self.missing.min(t),
                        Err(e) => return Err(e),
                        Ok(stop) => self.stop = self.stop.min(stop),
                    }
                }
            }
        }
        Ok(())
    }
}
