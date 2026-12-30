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

// Match the bake. Count the connected aperture in quarter faces.
// One share is absorbed before the path pays its step loss.
const fn transmit(light: u8, open_faces: u8) -> u8 {
    const STEP_LOSS: u8 = 16;
    let area = 4 * open_faces as u16;
    ((light as u16 * area / (area + 1)) as u8).saturating_sub(STEP_LOSS)
}

const REACH: i32 = {
    let mut light = u8::MAX;
    let mut steps = 0;
    while transmit(light, 6) > 0 {
        light = transmit(light, 6);
        steps += 1;
    }
    steps
};

fn neighbours(i: usize, [w, h, d]: [usize; 3]) -> impl Iterator<Item = usize> {
    let layer = w * d;
    let x = i % w;
    let z = i / w % d;
    [
        (x > 0).then(|| i - 1),
        (x + 1 < w).then_some(i + 1),
        (z > 0).then(|| i - w),
        (z + 1 < d).then_some(i + w),
        (i >= layer).then(|| i - layer),
        (i + layer < layer * h).then_some(i + layer),
    ]
    .into_iter()
    .flatten()
}

// One bounded local solve per affected brick. Only direct shafts and
// currently open world neighbours are sources, never the previous flood.
struct Sky {
    area: Vec<u8>,
    values: Vec<u8>,
    levels: [Vec<u16>; 256],
    limit: usize,
}
impl Sky {
    fn new(n: usize, limit: usize) -> Result<Self, Error> {
        if n > limit || n > u16::MAX as usize {
            return Err(Error::Capacity);
        }
        Ok(Self {
            area: vec![0; n],
            values: vec![0; n],
            levels: core::array::from_fn(|_| Vec::new()),
            limit,
        })
    }
    fn seed(
        &mut self,
        world: &Projection,
        id: u64,
        origin: [i32; 3],
        [w, h, d]: [usize; 3],
        levels: &BTreeSet<i32>,
        sides: &[Option<u64>],
    ) -> Result<(), Error> {
        // Skip absent storeys above the solve window. Within it, air still
        // transmits sideways and must participate in the flood.
        let top = origin[1] + h as i32;
        let above = levels.range(top / 16..).flat_map(|&layer| {
            let y = layer * 16;
            y.max(top)..y.saturating_add(16)
        });
        for (column, &open) in sides.iter().enumerate() {
            if let Some(closed) = open {
                for row in 0..h {
                    let i = column + row * w * d;
                    self.area[i] = u8::from(closed & (1 << row) == 0);
                    self.values[i] = self.area[i] * 255;
                }
                continue;
            }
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
                self.area[i] = u8::from(flags & 2 == 0);
                self.values[i] = light;
            }
        }
        Ok(())
    }
    fn solve(&mut self, size: [usize; 3], cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        // Start at full-sky transitions and filtered direct beams. Diffuse
        // values never seed the scan, so it cannot race the descending flood.
        let mut left = self.limit;
        for i in 0..size.iter().product() {
            if self.area[i] == 0 || self.values[i] == 255 {
                continue;
            }
            let mut area = 0;
            let mut shaft = false;
            for j in neighbours(i, size) {
                area += u8::from(self.area[j] != 0);
                shaft |= self.values[j] == 255;
            }
            self.area[i] = area;
            if shaft {
                self.values[i] = self.values[i].max(transmit(255, area));
            }
            if self.values[i] != 0 {
                self.levels[self.values[i] as usize].push(i as u16);
            }
        }
        for level in (1..256).rev() {
            while let Some(index) = self.levels[level].pop() {
                left = left.checked_sub(1).ok_or(Error::Capacity)?;
                if left.is_multiple_of(256) && cancel() {
                    return Err(Error::Cancelled);
                }
                let i = index as usize;
                if self.values[i] as usize != level {
                    continue;
                }
                for j in neighbours(i, size) {
                    if self.area[j] == 0 || self.values[j] >= level as u8 {
                        continue;
                    }
                    let next = transmit(level as u8, self.area[j]);
                    if next > self.values[j] {
                        self.values[j] = next;
                        self.levels[next as usize].push(j as u16);
                    }
                }
            }
        }
        Ok(())
    }
}

impl Projection<'_> {
    pub(crate) fn flags(&self, id: u16) -> u8 {
        if id == 0 {
            0
        } else {
            self.blocks[id as usize - 1].surface.flags
        }
    }
    // Bound the world solve by the requested faces, including paths
    // above and below an eave. Each mask describes 32 whole cells.
    pub(crate) fn shade_openings(
        &self,
        tile: Tile,
        pending: bool,
        left: &mut usize,
        samples: &[usize],
        sky: &mut [u8],
    ) -> Result<(), Error> {
        let coords = |k: usize| [k % 18, k / 324, k / 18 % 18];
        let mut lo = [18; 3];
        let mut hi = [0; 3];
        for &sample in samples {
            for (a, n) in coords(sample).into_iter().enumerate() {
                lo[a] = lo[a].min(n);
                hi[a] = hi[a].max(n);
            }
        }
        let dim = [0, 1, 2].map(|a| hi[a] - lo[a] + 1 + 2 * REACH as usize);
        let [w, h, d] = dim;
        let mut light = Sky::new(w * h * d, *left)?;
        *left -= w * h * d;
        let base = [0, 1, 2].map(|a| tile.key[a] * 16 + lo[a] as i32 - 1 - REACH);
        for column in 0..w * d {
            for start in (0..h).step_by(32) {
                let local = [column % w, start, column / w];
                let mut p = base;
                for a in 0..3 {
                    p[a] = p[a].checked_add(local[a] as i32).ok_or(Error::Coordinate)?;
                }
                let mask = self.boundary_mask(tile.placement.world_cell(p)?, pending, left)?;
                for row in 0..32.min(h - start) {
                    let pair = 3 << (2 * row);
                    let i = column + (start + row) * w * d;
                    light.area[i] = u8::from(mask.closed & pair == 0);
                    light.values[i] = 255 * u8::from(mask.covered & pair == 0);
                }
            }
        }
        light.solve(dim, &mut || false)?;
        for &sample in samples {
            let [x, y, z] = [0, 1, 2].map(|a| coords(sample)[a] - lo[a] + REACH as usize);
            sky[sample] = light.values[x + w * (z + d * y)] & 254;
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
                        if p[1] > y.saturating_add(2 * (REACH + 1) + 1) {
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
            // Include one real exterior source column on each open side.
            let origin = [0, 1, 2].map(|a| (start[a] - REACH).max(if a == 1 { 0 } else { -1 }));
            let dim = [0, 1, 2].map(|a| {
                let bound = size[a].saturating_add(i32::from(a != 1));
                (end[a].saturating_add(REACH).min(bound) - origin[a]) as usize
            });
            let [w, h, d] = dim;
            let mut sides = vec![None; w * d];
            let mut blocked = false;
            let mut left = self.budget.steps;
            for (col, side) in sides.iter_mut().enumerate() {
                let x = origin[0] + (col % w) as i32;
                let z = origin[2] + (col / w) as i32;
                match ((0..size[0]).contains(&x), (0..size[2]).contains(&z)) {
                    (true, true) => continue,
                    (false, false) => {
                        // A diagonal exterior column owns no face.
                        *side = Some(u64::MAX);
                        continue;
                    }
                    _ => {}
                }
                let mut closed = 0;
                for row in (0..h).step_by(32) {
                    let point = t.placement.world_cell([x, origin[1] + row as i32, z])?;
                    let mask = self.boundary_mask(point, !initial, &mut left)?.covered;
                    for j in 0..32.min(h - row) {
                        if mask & (3 << (j * 2)) != 0 {
                            closed |= 1 << (row + j);
                        }
                    }
                }
                blocked |= closed != 0;
                *side = Some(closed);
            }
            if initial && !blocked {
                continue;
            }
            let id = t.placement.id;
            let first = self.tiles[..self.baked].partition_point(|p| p.placement.id < id);
            let levels = self.tiles[first..self.baked]
                .iter()
                .take_while(|p| p.placement.id == id)
                .filter(|p| {
                    [0, 2].into_iter().all(|a| {
                        (origin[a] >> 4..=(origin[a] + dim[a] as i32 - 1) >> 4).contains(&p.key[a])
                    })
                })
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
