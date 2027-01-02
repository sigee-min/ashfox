use crate::{light::position, *};
const STRIDE: [i32; 3] = [1, 324, 18];

fn corners(field: &[u8], p: i32, u: i32, v: i32) -> u8 {
    let occludes = |off: i32| field[(p + off) as usize] & 1;
    let corner = |x, y| {
        let a = occludes(x);
        let b = occludes(y);
        if a + b == 2 {
            3
        } else {
            a + b + occludes(x + y)
        }
    };
    corner(-u, -v) | corner(u, -v) << 2 | corner(u, v) << 4 | corner(-u, v) << 6
}

impl Projection<'_> {
    // A ground brick supplies samples to the one-cell halo of nearby shells.
    fn touch_shells(&mut self, [x, y, z]: [i32; 3]) -> Result<(), Error> {
        for bx in x - 1..=x + 1 {
            for bz in z - 1..=z + 1 {
                let key = [bx, bz];
                let Some(list) = self.occluders.placed.get(&key) else {
                    continue;
                };
                for n in 0..list.len() {
                    let i = self.occluders.placed[&key][n];
                    let Some(t) = self.tile(i).filter(|t| {
                        t.demand == crate::Demand::Draw
                            && matches!(t.lighting, Lighting::Structure { .. })
                    }) else {
                        continue;
                    };
                    let a = t.placement.world_cell(t.key.map(|v| v * 16))?;
                    let b = t.placement.world_cell(t.key.map(|v| v * 16 + 15))?;
                    if [x, y, z].into_iter().enumerate().all(|(axis, k)| {
                        let step = if axis == 1 { 2 } else { 1 };
                        let start = i64::from(k) * 16 * step;
                        i64::from(a[axis].min(b[axis])) - step < start + 16 * step
                            && i64::from(a[axis].max(b[axis])) + step >= start
                    }) {
                        self.touch(i, false)?;
                    }
                }
            }
        }
        Ok(())
    }

    pub(crate) fn touch_lattice(&mut self) -> Result<(), Error> {
        let dirty = self.dirty.len();
        for n in 0..dirty {
            let t = self.dirty[n].tile;
            if matches!(self.tiles[t].lighting, Lighting::Ground(_)) {
                self.touch_shells(self.tiles[t].key)?;
            }
            if !matches!(self.tiles[t].lighting, Lighting::Structure { .. }) {
                continue;
            }
            let key = self.tiles[t].index();
            for d in 0..6 {
                if let Some(i) = self.lookup(adjacent(key, d)?)? {
                    self.touch(i, false)?;
                }
            }
        }
        // Diagonal AO samples can cross two or three brick planes at a corner.
        for n in 0..self.edits.len() {
            let e = self.edits[n];
            if (self.flags(e.before) ^ self.flags(e.after)) & 1 == 0
                && (e.before == 0) == (e.after == 0)
            {
                continue;
            }
            for x in -1..=1 {
                for y in -1..=1 {
                    for z in -1..=1 {
                        let mut p = e.cell;
                        for (v, d) in p.1.iter_mut().zip([x, y, z]) {
                            *v = v.checked_add(d).ok_or(Error::Coordinate)?;
                        }
                        if let Some(t) = self.lookup(p.address().0)? {
                            self.touch(t, false)?;
                        }
                    }
                }
            }
        }
        Ok(())
    }

    pub fn shade(&self, tile: usize, out: &mut [[u8; 2]]) -> Result<(), Error> {
        self.face_light(tile, out, false)
    }
    /// A wall face stays dry for two cells below covered air. Cell `i` is in the
    /// halo, which ends one cell above the brick. Brick `over` holds the next row.
    fn sheltered(
        &self,
        i: usize,
        flags: &[u8],
        sky: &[u8],
        over: Option<usize>,
        pending: bool,
    ) -> bool {
        let [near, far] = [i + 324, i + 648];
        if flags[near] == 0 {
            return sky[near] & 1 == 0;
        }
        if far < flags.len() {
            return flags[far] == 0 && sky[far] & 1 == 0;
        }
        over.is_some_and(|t| {
            let page = if pending { self.page(t) } else { &self.live[t] };
            let j = 256 + i % 18 - 1 + 16 * (i / 18 % 18 - 1);
            page.ids[j] == 0 && page.sky[j] != 255
        })
    }

    fn face_light(&self, tile: usize, out: &mut [[u8; 2]], pending: bool) -> Result<(), Error> {
        let tile = self.tiles.get(tile).ok_or(Error::Coordinate)?;
        let Lighting::Structure { size, .. } = tile.lighting else {
            return Err(Error::Invalid);
        };
        let (out, extra) = out.split_at_mut_checked(6 * CELLS).ok_or(Error::Capacity)?;
        // The web player appends a bit per halo cell to the six light planes.
        let mut halo = extra.as_flattened_mut().get_mut(..729);
        if let Some(bits) = &mut halo {
            bits.fill(0);
        }
        let mut flags = [0u8; 18 * 18 * 18];
        let mut openings = alloc::collections::BTreeMap::new();
        let mut sky = [255u8; 18 * 18 * 18];
        let origin = position(tile.index(), 0);
        for k in 0..sky.len() {
            let offsets = [k % 18, k / 324, k / 18 % 18];
            let p = Cell(
                origin.0,
                core::array::from_fn(|a| origin.1[a] + (offsets[a] as i32 - 1)),
            );
            let [x, y, z] = p.1;
            if x < 0 || z < 0 || x >= size[0] || z >= size[2] || y >= size[1] {
                continue;
            }
            if y < 0 {
                sky[k] = 0;
                continue;
            }
            let (key, j) = p.address();
            if let Some(t) = self.lookup(key)? {
                let page = if pending { self.page(t) } else { &self.live[t] };
                let id = page.ids[j];
                if id != 0 {
                    flags[k] = self.flags(id) | 128;
                    if let Ok(at) = page.openings.binary_search_by_key(&(j as u16), |p| p.0) {
                        openings.insert(k, page.openings[at].1);
                    }
                    if let Some(bits) = &mut halo {
                        bits[k / 8] |= 1 << (k % 8);
                    }
                }
                // The face byte reserves bit zero for weather. Keep that seed
                // independent of the diffuse visibility sampled below.
                let access = page.sky[j];
                sky[k] = (access & 254) | u8::from(access == 255);
            }
        }
        // Exterior face samples use the same world neighbours as diffuse ingress.
        // One mask covers the whole halo column, including fractional placement heights.
        let mut indirect = alloc::vec::Vec::new();
        let mut sheltered = [0_u8; 324];
        let mut left = self.budget.steps;
        for k in 0..324 {
            // The unused tail of a short brick may reach a nonresident leaf.
            // Only a drawn cell and its immediate neighbours supply faces.
            let x = origin.1[0] + (k % 18) as i32 - 1;
            let z = origin.1[2] + (k / 18) as i32 - 1;
            if x > size[0] || z > size[2] {
                continue;
            }
            let mut point = tile.placement.world_cell([x, origin.1[1] - 1, z])?;
            let column = sky[k..]
                .iter_mut()
                .step_by(324)
                .take((size[1] - origin.1[1] + 2) as usize);
            if x < 0 || z < 0 || x == size[0] || z == size[2] {
                // Only the inward face can own an exterior sample. Its cell
                // must belong to this brick, including along the other axis.
                let (u, v) = match (x, z) {
                    (-1, _) => (1, k / 18),
                    (_, -1) => (k % 18, 1),
                    _ if x == size[0] => (k % 18 - 1, k / 18),
                    _ => (k % 18, k / 18 - 1),
                };
                let owned = (1..=16).contains(&u) && (1..=16).contains(&v);
                let mask = self.boundary_mask(point, pending, &mut left)?;
                for (row, seed) in column.enumerate() {
                    let pair = 3 << (2 * row);
                    if mask.covered & pair == pair {
                        *seed = 0;
                        let sample = k + 324 * row;
                        if mask.closed & pair != pair
                            && (1..=16).contains(&row)
                            && owned
                            && flags[u + 18 * v + 324 * row] & (128 | 64 | 8) == 128
                        {
                            indirect.push(sample);
                        }
                    }
                }
                continue;
            }
            if self.terrain.is_empty() {
                continue;
            }
            let mut cover = match self.terrain_cover(point, pending, &mut left) {
                Ok(mask) => mask,
                // A placement can cross the edge of the resident terrain.
                // Withhold sky on that column until its page is published.
                Err(Error::Unavailable) => {
                    sheltered[k] = 18;
                    for seed in column {
                        *seed &= 1;
                    }
                    continue;
                }
                Err(error) => return Err(error),
            };
            sheltered[k] = (64 - cover.leading_zeros()).div_ceil(2) as u8;
            for seed in column {
                // Cover that ends in the lower half leaves the upper one open.
                if cover <= 1 {
                    break;
                }
                if *seed > 1 {
                    let mut air = self.near_tick(point, pending, usize::MAX)?;
                    if air.is_some_and(|(_, solid)| solid != 0) {
                        let upper = point[1].checked_add(1).ok_or(Error::Coordinate)?;
                        air = self.near_tick([point[0], upper, point[2]], pending, usize::MAX)?;
                    }
                    if let Some((word, _)) = air {
                        *seed = ((*seed).min(word as u8) & 254) | (*seed & 1);
                    }
                }
                cover >>= 2;
                point[1] = point[1].checked_add(2).ok_or(Error::Coordinate)?;
            }
        }
        if !indirect.is_empty() {
            self.shade_openings(
                *tile,
                pending,
                &mut left,
                &indirect,
                &mut sky,
                &mut openings,
            )?;
        }
        let over = self.lookup(adjacent(tile.index(), 3)?)?;
        for (face, values) in out.chunks_exact_mut(CELLS).enumerate() {
            let axis = face / 2;
            let sign = if face % 2 == 0 { -1 } else { 1 };
            let normal = STRIDE[axis] * sign;
            let (u, v) = match axis {
                0 => (-18 * sign, 324),
                1 => (1, -18 * sign),
                _ => (sign, 324),
            };
            for (j, sample) in values.iter_mut().enumerate() {
                let i = 343 + (j % 16 + 18 * (j / 16 % 16) + 324 * (j / 256)) as i32;
                let state = flags[i as usize];
                let p = i + normal;
                // Only an unattenuated seed admits rain.
                let rain = face != 2
                    && sky[p as usize] & 1 != 0
                    && (face == 3 || !self.sheltered(i as usize, &flags, &sky, over, pending));
                // A downward face can never receive rain. Its weather bit
                // records cover for all six sides of an emissive cell instead.
                let k = i as usize;
                let buried = state & 64 != 0 && k / 324 < sheltered[k % 324] as usize;
                let (access, ao) = if buried {
                    (sky[k], 0)
                } else if state == 0 || state & 64 != 0 {
                    (255, 0)
                } else {
                    (
                        if state & 8 != 0 {
                            sky[k]
                        } else {
                            let j = p as usize;
                            // A solid neighbour buries the boundary plane. Only recessed
                            // facets can be visible, facing air in this cell instead.
                            if flags[j] & 2 != 0
                                && let Some(ports) = openings.get(&k)
                            {
                                ports[face].min(sky[k] | 1)
                            } else {
                                openings
                                    .get(&j)
                                    .map_or(sky[j], |ports| ports[face ^ 1].min(sky[j] | 1))
                            }
                        },
                        corners(&flags, p, u, v),
                    )
                };
                *sample = [(access & 254) | u8::from(rain || (face == 2 && buried)), ao];
            }
        }
        Ok(())
    }
}
impl Draw<'_, '_> {
    pub fn shade(&self, slot: usize, out: &mut [[u8; 2]]) -> Result<(), Error> {
        let tile = self.dirty().get(slot).ok_or(Error::Coordinate)?.tile;
        self.current().face_light(tile, out, true)
    }
}
