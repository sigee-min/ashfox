use crate::aperture::{Aperture, Opening, Part};
use crate::*;
use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec,
    vec::Vec,
};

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

// Apertures are measured in quarter faces. Count each connected interface
// once, including when several disjoint windows meet on the other side.
const fn transmit(light: u8, quarters: u8) -> u8 {
    let area = quarters as u16;
    ((light as u16 * area / (area + 1)) as u8).saturating_sub(16)
}
const REACH: i32 = {
    let mut light = u8::MAX;
    let mut steps = 0;
    while transmit(light, 24) > 0 {
        light = transmit(light, 24);
        steps += 1;
    }
    steps
};

pub(super) fn neighbours(i: usize, [w, h, d]: [usize; 3]) -> [Option<usize>; 6] {
    let layer = w * d;
    [
        (!i.is_multiple_of(w)).then(|| i - 1),
        (i % w + 1 < w).then_some(i + 1),
        (i >= layer).then(|| i - layer),
        (i + layer < layer * h).then_some(i + layer),
        (!((i / w).is_multiple_of(d))).then(|| i - w),
        (i / w % d + 1 < d).then_some(i + w),
    ]
}

const PARTIAL: u8 = 255;
struct Openings<'a> {
    size: [usize; 3],
    cells: usize,
    ranges: BTreeMap<usize, core::ops::Range<usize>>,
    ports: Vec<(usize, &'a Opening)>,
}

impl Openings<'_> {
    fn part(&self, i: usize) -> Option<(usize, &Opening)> {
        self.ports.get(i.checked_sub(self.cells)?).copied()
    }
    fn edges(&self, i: usize, area: &[u8], mut visit: impl FnMut(usize)) -> u8 {
        let part = self.part(i);
        let cell = part.map_or(i, |p| p.0);
        let mut quarters = 0;
        for (face, next) in neighbours(cell, self.size).into_iter().enumerate() {
            let own = part.map_or(1., |(_, p)| p.area(face));
            if own == 0. {
                continue;
            }
            let Some(j) = next else {
                continue;
            };
            if area[j] == 0 {
                continue;
            }
            let mut amount = own;
            if area[j] == PARTIAL {
                amount = 0.;
                for k in self.ranges[&j].clone() {
                    let (_, other) = self.part(k).unwrap();
                    let shared =
                        part.map_or_else(|| other.area(face ^ 1), |(_, p)| p.overlap(face, other));
                    if shared > 0. {
                        amount += shared;
                        visit(k);
                    }
                }
            } else {
                visit(j);
            }
            quarters += if amount > 0. {
                ((4. * amount + 0.5) as u8).clamp(1, 4)
            } else {
                0
            };
        }
        quarters
    }
}

// Ordinary cells use one byte of admission. Only partial states need extra
// flood nodes. Their cell slot never transports light between components.
struct Sky<'a> {
    graph: Openings<'a>,
    area: Vec<u8>,
    values: Vec<u8>,
    levels: [Vec<u32>; 256],
    limit: usize,
}
impl<'a> Sky<'a> {
    fn new(size: [usize; 3], limit: usize) -> Result<Self, Error> {
        let n = size.iter().product();
        if n > limit {
            return Err(Error::Capacity);
        }
        Ok(Self {
            graph: Openings {
                size,
                cells: n,
                ranges: BTreeMap::new(),
                ports: Vec::new(),
            },
            area: vec![0; n],
            values: vec![0; n],
            levels: core::array::from_fn(|_| Vec::new()),
            limit,
        })
    }

    // Only the top layer has no cell above it to hand its light down.
    fn partial(&mut self, i: usize, shape: &'a Aperture, above: u8) -> Result<(), Error> {
        let [w, _, d] = self.graph.size;
        let top = if i + w * d < self.graph.cells {
            0
        } else {
            above
        };
        let start = self.area.len();
        if shape.openings.len() > self.limit - start {
            return Err(Error::Capacity);
        }
        self.area[i] = PARTIAL;
        self.values[i] = 0;
        for p in &shape.openings {
            self.graph.ports.push((i, p));
            self.area.push(1);
            self.values.push(if p.area(3) > 0. { top } else { 0 });
        }
        self.graph.ranges.insert(i, start..self.area.len());
        Ok(())
    }

    fn exterior(
        &mut self,
        world: &'a Projection,
        parts: &mut BTreeMap<usize, Vec<Part>>,
        cache: &'a mut BTreeMap<Vec<Part>, Aperture>,
        left: &mut usize,
    ) -> Result<(), Error> {
        // Only split or overlapping placement cells need a new union.
        // Reuse equal assemblies across the entire solve window.
        for row in parts.values_mut() {
            row.sort_unstable();
            row.dedup();
            if !matches!(row.as_slice(), [(_, _, 0)]) && !cache.contains_key(row) {
                cache.insert(row.clone(), Aperture::combine(world.blocks, row, left)?);
            }
        }
        for (&at, row) in parts.iter() {
            let shape = match row.as_slice() {
                &[(id, yaw, 0)] => world.apertures.get(id, yaw).ok_or(Error::Palette)?,
                _ => &cache[row],
            };
            self.partial(at, shape, self.values[at])?;
        }
        Ok(())
    }
    fn faces(&self, i: usize) -> [u8; 6] {
        let mut result = [0; 6];
        for j in self.graph.ranges[&i].clone() {
            let (_, p) = self.graph.part(j).unwrap();
            for (f, value) in result.iter_mut().enumerate() {
                if p.area(f) > 0. {
                    *value = (*value).max(self.values[j]);
                }
            }
        }
        result
    }
    fn solve(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        let mut left = self.limit;
        for i in 0..self.area.len() {
            if matches!(self.area[i], 0 | PARTIAL)
                || (i < self.graph.cells && self.values[i] == 255)
            {
                continue;
            }
            let mut beam = 0;
            let mut area = self.graph.edges(i, &self.area, |j| {
                if j < self.graph.cells && self.values[j] == 255 {
                    beam = 255;
                }
            });
            if i >= self.graph.cells && self.values[i] != 0 {
                beam = beam.max(self.values[i]);
                self.values[i] = 0;
                let top = self.graph.part(i).unwrap().1.area(3);
                area += ((top * 4. + 0.5) as u8).clamp(1, 4);
            }
            self.area[i] = area;
            self.values[i] = self.values[i].max(transmit(beam, area));
            if self.values[i] > 0 {
                self.levels[self.values[i] as usize].push(i as u32);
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
                self.graph.edges(i, &self.area, |j| {
                    if self.values[j] >= level as u8 {
                        return;
                    }
                    let next = transmit(level as u8, self.area[j]);
                    if next > self.values[j] {
                        self.values[j] = next;
                        self.levels[next as usize].push(j as u32);
                    }
                });
            }
        }
        for (&i, range) in &self.graph.ranges {
            self.values[i] = self.values[range.clone()]
                .iter()
                .copied()
                .max()
                .unwrap_or(0);
        }
        Ok(())
    }
    fn seed(
        &mut self,
        world: &'a Projection,
        id: u64,
        origin: [i32; 3],
        levels: &BTreeSet<i32>,
        sides: &[(bool, u64)],
        parts: &mut BTreeMap<usize, Vec<Part>>,
    ) -> Result<(), Error> {
        let [w, h, d] = self.graph.size;
        // Skip absent storeys above the solve window. Within it, air still
        // transmits sideways and must participate in the flood.
        let top = origin[1] + h as i32;
        let above = levels.range(top / 16..).flat_map(|&layer| {
            let y = layer * 16;
            y.max(top)..y.saturating_add(16)
        });
        for (column, &(exterior, closed)) in sides.iter().enumerate() {
            if exterior {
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
                let row = (y - origin[1]) as usize;
                if row < h && closed & (1 << row) != 0 {
                    light = 0;
                    continue;
                }
                let id = match source {
                    Ok(Some(t)) => world.page(t).ids[j],
                    Ok(None) => 0,
                    Err(Error::Unavailable) => {
                        light = 0;
                        continue;
                    }
                    Err(e) => return Err(e),
                };
                let shape = world.apertures.get(id, 0);
                let flags = world.flags(id);
                let above = light;
                if shape.is_some() || flags & 2 != 0 {
                    light = 0;
                }
                if light > 0 && flags & 4 != 0 {
                    light = light.saturating_sub(56).max(64);
                }
                if row >= h {
                    continue;
                }
                let i = column + row * w * d;
                // Terrain fills half of this cell. Its own shape shares the rest.
                if let Some(part) = parts.get_mut(&i) {
                    light = 0;
                    if shape.is_some() {
                        part.push((id, 0, 0));
                    } else if flags & 2 != 0 {
                        parts.remove(&i);
                        continue;
                    }
                    self.values[i] = above;
                    continue;
                }
                if let Some(shape) = shape {
                    self.partial(i, shape, above)?;
                    continue;
                }
                self.area[i] = u8::from(flags & 2 == 0);
                self.values[i] = light;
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
        openings: &mut BTreeMap<usize, [u8; 6]>,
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
        let mut light = Sky::new(dim, *left)?;
        let mut parts = BTreeMap::<_, Vec<_>>::new();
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
                    light.area[i] = u8::from(mask.closed & pair != pair);
                    light.values[i] = 255 * u8::from(mask.covered & pair != pair);
                }
                for (row, (id, turn, shift)) in mask.parts() {
                    let i = column + (start + row) * w * d;
                    if start + row < h && light.area[i] != 0 {
                        let yaw = turn.wrapping_sub(tile.placement.yaw()) & 3;
                        parts.entry(i).or_default().push((id, yaw, shift));
                    }
                }
            }
        }
        let mut cache = BTreeMap::new();
        light.exterior(self, &mut parts, &mut cache, left)?;
        light.solve(&mut || false)?;
        for &sample in samples {
            let [x, y, z] = [0, 1, 2].map(|a| coords(sample)[a] - lo[a] + REACH as usize);
            let at = x + w * (z + d * y);
            sky[sample] = light.values[at] & 254;
            if light.area[at] == PARTIAL {
                openings.insert(sample, light.faces(at));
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
            let partial = [e.before, e.after]
                .iter()
                .any(|&id| self.apertures.get(id, 0).is_some());
            let changed = partial || (self.flags(e.before) ^ self.flags(e.after)) & 6 != 0;
            let obstruction = partial
                || SkyMask::opaque(self.blocks, e.before) != SkyMask::opaque(self.blocks, e.after);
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
            let mut sides = vec![(false, 0); w * d];
            let mut parts = BTreeMap::<_, Vec<_>>::new();
            let mut blocked = false;
            let mut left = self.budget.steps;
            for (col, side) in sides.iter_mut().enumerate() {
                let x = origin[0] + (col % w) as i32;
                let z = origin[2] + (col / w) as i32;
                let exterior = match ((0..size[0]).contains(&x), (0..size[2]).contains(&z)) {
                    (true, true) => false,
                    (false, false) => {
                        // A diagonal exterior column owns no face.
                        *side = (true, u64::MAX);
                        continue;
                    }
                    _ => true,
                };
                let mut closed = 0;
                for row in (0..h).step_by(32) {
                    let point = t.placement.world_cell([x, origin[1] + row as i32, z])?;
                    // Inside the placement only occupied terrain cells close air paths.
                    // Outside it the whole sky shaft must be clear to supply daylight.
                    let boundary = if exterior {
                        self.boundary_mask(point, !initial, &mut left)?
                    } else {
                        let solid = self.terrain_solids(point, !initial, &mut left)?;
                        crate::ground::Boundary {
                            covered: solid,
                            closed: solid,
                            ..Default::default()
                        }
                    };
                    let (mask, full) = (boundary.covered, boundary.closed);
                    for (j, (id, turn, shift)) in boundary.parts() {
                        if row + j < h && full >> (j * 2) & 3 != 3 {
                            let at = col + (row + j) * w * d;
                            parts.entry(at).or_default().push((
                                id,
                                turn.wrapping_sub(t.placement.yaw()) & 3,
                                shift,
                            ));
                        }
                    }
                    for j in 0..32.min(h - row) {
                        let pair = mask >> (j * 2) & 3;
                        closed |= u64::from(pair == 3) << (row + j);
                        blocked |= pair != 0;
                    }
                }
                *side = (exterior, closed);
            }
            if initial
                && !blocked
                && !self.live[i]
                    .mapping
                    .iter()
                    .any(|&(id, _)| self.apertures.get(id, 0).is_some())
            {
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
            let mut s = Sky::new(dim, self.budget.steps)?;
            s.seed(self, id, origin, &levels, &sides, &mut parts)?;
            let mut cache = BTreeMap::new();
            s.exterior(self, &mut parts, &mut cache, &mut left)?;
            s.solve(cancel)?;
            let mut openings = Vec::new();
            for &k in s.graph.ranges.keys() {
                let p = [k % w, k / (w * d), k / w % d];
                let at = [0, 1, 2].map(|a| origin[a] + p[a] as i32);
                let (key, j) = Cell(id, at).address();
                if key == t.index() {
                    openings.push((j as u16, s.faces(k)));
                }
            }
            let values = s.values;
            let page = if initial {
                &mut self.live[i]
            } else {
                self.touch(i, false)?
            };
            page.openings = openings;
            for y in start[1]..end[1] {
                for z in start[2]..end[2] {
                    for x in start[0]..end[0] {
                        let j = Cell(id, [x, y, z]).address().1;
                        let [a, b, c] =
                            [0, 1, 2].map(|axis| ([x, y, z][axis] - origin[axis]) as usize);
                        let k = a + w * (c + d * b);
                        if page.sky[j] != values[k] {
                            page.sky.to_mut()[j] = values[k];
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

// Build-only entry. Shape rows and solve windows share the caller's scratch.
// An index always names resolved geometry, independent of material or collision.
#[derive(Default)]
pub struct SkyBake(Vec<Aperture>);
impl SkyBake {
    pub fn coverage(&mut self, data: &mut [u8], size: [usize; 3]) -> Result<usize, Error> {
        if size == [0; 3] {
            if data.is_empty() {
                return Ok(REACH as usize);
            }
            let (rows, tail) = data.as_chunks::<24>();
            if rows.is_empty() || !tail.is_empty() || rows.len() > 64 {
                return Err(Error::Length);
            }
            let mut boxes = Vec::with_capacity(rows.len());
            for row in rows {
                let values = row
                    .as_chunks::<4>()
                    .0
                    .first_chunk::<6>()
                    .unwrap()
                    .map(f32::from_le_bytes);
                if !values.iter().all(|n| n.is_finite())
                    || (0..3).any(|a| values[a] >= values[a + 3])
                {
                    return Err(Error::Coordinate);
                }
                // Mesh details can cross a cell boundary. Only their intersection
                // with this cell contributes to the local air components.
                let low = [0, 1, 2].map(|a| values[a].max(0.));
                let high = [3, 4, 5].map(|a| values[a].min(1.));
                if (0..3).all(|a| low[a] < high[a]) {
                    boxes.push([low, high]);
                }
            }
            let shape = Aperture::resolve(&boxes, &mut (1 << 24))?;
            data[0] = shape.closed();
            data[1] = shape.halves;
            data[2] = shape.filled;
            data[3] = shape.cover;
            data[4..8].copy_from_slice(&shape.transmission().to_le_bytes());
            if boxes.is_empty() {
                return Ok(0);
            }
            if shape.openings.is_empty() {
                return Ok(1);
            }
            self.0.push(shape);
            return Ok(self.0.len() + 1);
        }
        let n = size
            .into_iter()
            .try_fold(1usize, usize::checked_mul)
            .ok_or(Error::Capacity)?;
        if n == 0 || n != data.len() / 8 || !data.len().is_multiple_of(8) {
            return Err(Error::Length);
        }
        let mut light = Sky::new(size, 1 << 24)?;
        for (i, cell) in data.chunks_exact(8).enumerate() {
            let state = u32::from_le_bytes(*cell.first_chunk().unwrap()) as usize;
            match state {
                0 => {
                    light.area[i] = 1;
                    light.values[i] = cell[4];
                }
                1 => (),
                _ => light.partial(i, self.0.get(state - 2).ok_or(Error::Palette)?, cell[4])?,
            }
        }
        light.solve(&mut || false)?;
        for (i, cell) in data.chunks_exact_mut(8).enumerate() {
            cell[0] = light.values[i];
            if light.area[i] == PARTIAL {
                cell[1..7].copy_from_slice(&light.faces(i));
            }
        }
        Ok(0)
    }
}
