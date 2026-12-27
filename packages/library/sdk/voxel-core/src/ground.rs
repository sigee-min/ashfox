use crate::*;

type Tick = [i32; 3];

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
impl World<'_> {
    fn tick(&self, p: Tick, pending: bool) -> Result<(u16, u16), Error> {
        let (key, j) = address_tick(p);
        let Some(i) = self.lookup(key)? else {
            return Ok((0x10ff, 0));
        };
        let page = if pending { self.page(i) } else { &self.live[i] };
        let word = *page.ground.get(j).ok_or(Error::Invalid)?;
        let id = page.ids[j % 256 + j / 512 * 256];
        if id == 0 {
            return Ok((word, 0));
        }
        let b = self.blocks[id as usize - 1];
        let h = if p[1] & 1 == 0 { 0.25 } else { 0.75 };
        let filled = b
            .palette
            .state(b.state)
            .unwrap()
            .boxes()
            .iter()
            .any(|shape| {
                compact::fraction(b.palette, shape.low[1]) <= h
                    && compact::fraction(b.palette, shape.high[1]) > h
            });
        Ok((word, if filled { id } else { 0 }))
    }
    fn ground_below(&self, mut p: Tick, pending: bool) -> Result<u16, Error> {
        for _ in 0..self.budget.steps {
            let (key, _) = address_tick(p);
            if self.lookup(key)?.is_none() {
                return Ok(0);
            }
            let (_, id) = self.tick(p, pending)?;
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
                self.ground_below(q, pending)?
            } else {
                self.tick(q, pending)?.1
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
            let (word, id) = self.tick(q, pending)?;
            if id != 0 && (face == 3 || (axis != 1 && i & 2 == 0)) {
                higher |= 1 << i;
            }
            if id != 0 || word & 255 == 0 {
                continue;
            }
            count += 1;
            sky += word & 255;
            rain += (word >> 12) & 1;
            block += (word >> 8) & 15;
            self.reflection(q, face, pending, &mut rgb, word as u8)?;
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
impl Pending<'_, '_> {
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
fn sky_level(word: u16) -> u16 {
    let sky = word & 255;
    if sky == 255 {
        30
    } else {
        sky.saturating_sub(8) * 30 / 247
    }
}
impl World<'_> {
    fn tick_value(&self, p: Tick, id: u16) -> Result<u16, Error> {
        if id != 0 {
            return Ok(0);
        }
        let open = self.tick(shift(p, 3)?, true)?.0 & 4096 != 0;
        let mut sky = 0;
        let mut block = 0;
        for d in 0..6 {
            let (v, other) = self.tick(shift(p, d)?, true)?;
            let vertical = d / 2 == 1;
            sky = sky.max(sky_level(v).saturating_sub(if vertical { 2 } else { 4 }));
            let source = if other == 0 {
                half_level(v)
            } else {
                u16::from(self.blocks[other as usize - 1].light.emission.min(15)) * 2
            };
            block = block.max(source.saturating_sub(if vertical { 1 } else { 2 }));
        }
        let light = if open {
            0x10ff
        } else {
            8 + (sky / 2 * 247 + 7) / 15
        };
        Ok(light | ((block / 2) << 8) | ((block & 1) << 13))
    }
    pub(crate) fn relight_ground(&mut self, cancel: &mut dyn FnMut() -> bool) -> Result<(), Error> {
        self.queue.clear();
        for n in 0..self.edits.len() {
            let cell = self.edits[n].cell;
            let i = self.lookup(cell.address().0)?.ok_or(Error::Unavailable)?;
            if !matches!(self.tiles[i].lighting, Lighting::Ground(_)) {
                continue;
            }
            let [x, y, z] = cell.1;
            let y = y.checked_mul(2).ok_or(Error::Coordinate)?;
            for tick in [y + 1, y] {
                self.enqueue(Cell(0, [x, tick, z]), 1)?
            }
        }
        let mut head = 0;
        while head < self.queue.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let (cell, edited) = self.queue[head];
            head += 1;
            let p = cell.1;
            let (key, j) = address_tick(p);
            let Some(i) = self.lookup(key)? else { continue };
            let (old, id) = self.tick(p, true)?;
            // Preserve non-editable cover and external sources from the baked field.
            if edited == 0 && ((id == 0 && old & 255 == 0) || half_level(old) == 30) {
                continue;
            }
            let next = self.tick_value(p, id)?;
            if next == old && edited == 0 {
                continue;
            }
            self.touch(i, false)?.ground[j] = next;
            for d in 0..6 {
                self.enqueue(Cell(0, shift(p, d)?), 0)?;
            }
        }
        Ok(())
    }
}
