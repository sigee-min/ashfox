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
        if let Some(sample) = self.near_tick(p, pending, usize::MAX)? {
            return Ok(sample);
        }
        self.air_light(p, pending)
    }
    // Called only inside a verified gap. Direct sky crosses it without
    // attenuation. A whole missing brick extinguishes local block light.
    fn across_gap(&self, p: Tick, up: bool) -> Result<Option<Tick>, Error> {
        let [x, y, z] = address_tick(p).0.1;
        let next = if up {
            self.terrain.range([x, z, y]..=[x, z, i32::MAX]).next()
        } else {
            self.terrain.range([x, z, i32::MIN]..=[x, z, y]).next_back()
        };
        let Some((&[_, _, key], _)) = next else {
            return Ok(None);
        };
        let bottom = key.checked_mul(32).ok_or(Error::Coordinate)?;
        Ok(Some([p[0], if up { bottom } else { bottom + 31 }, p[2]]))
    }
    fn air_light(&self, p: Tick, pending: bool) -> Result<(u16, u16), Error> {
        if let Some(q) = self.across_gap(p, true)? {
            let (word, id) = self
                .near_tick(q, pending, usize::MAX)?
                .ok_or(Error::Unavailable)?;
            if id != 0 || word & 4096 == 0 {
                return Ok((56, 0));
            }
        }
        Ok((0x10ff, 0))
    }
    #[inline]
    fn near_tick(&self, p: Tick, pending: bool, tile: usize) -> Result<Option<(u16, u16)>, Error> {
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
                let Some(next) = self.across_gap(p, false)? else {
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
            if id != 0 || word & 255 == 0 {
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
// The baker maps fifteen sky levels into two different byte ranges.
// Excavation under the original terrain keeps 8, covered air above it keeps 56.
// Keep the distinction for newly excavated ticks, even at the shared byte 189.
const EXCAVATED: u16 = 1 << 14;
fn sky_byte(level: u16, floor: u16) -> u16 {
    floor + (level * (255 - floor) + 7) / 15
}
fn sky_floor(word: u16) -> u16 {
    let sky = word & 255;
    let level = (sky.saturating_sub(56) * 15 + 99) / 199;
    if word & EXCAVATED == 0 && sky_byte(level, 56) == sky {
        56
    } else {
        8
    }
}
fn affects(old: u16, from: u16, to: u16, loss: u16) -> bool {
    let before = from.saturating_sub(loss);
    let after = to.saturating_sub(loss);
    after > old || (before == old && after < old)
}
fn sky_level(word: u16) -> u16 {
    let floor = sky_floor(word);
    let span = 255 - floor;
    ((word & 255).saturating_sub(floor) * 15 + span / 2) / span
}
impl World<'_> {
    fn tick_value(&self, p: Tick, id: u16, floor: u16) -> Result<u16, Error> {
        if id != 0 {
            return Ok(0);
        }
        let open = self.tick(shift(p, 3)?, true)?.0 & 4096 != 0;
        let mut sky = 0;
        let mut block = 0;
        for d in 0..6 {
            let Some((v, other)) = self.near_tick(shift(p, d)?, true, usize::MAX)? else {
                continue;
            };
            let vertical = d / 2 == 1;
            sky = sky.max(sky_level(v).saturating_sub(if vertical { 1 } else { 2 }));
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
            sky_byte(sky, floor) | if floor == 8 { EXCAVATED } else { 0 }
        };
        Ok(light | ((block / 2) << 8) | ((block & 1) << 13))
    }

    fn relax_tick(&mut self, p: Tick, incoming: Option<(usize, u16, u16)>) -> Result<(), Error> {
        let (key, j) = address_tick(p);
        let Some(i) = self.lookup(key)? else {
            if let Some((2, from, to)) = incoming
                && (from ^ to) & 4096 != 0
                && let Some(q) = self.across_gap(p, false)?
            {
                return self.relax_tick(q, Some((2, from & 0x10ff, to & 0x10ff)));
            }
            return Ok(());
        };
        let (old, id) = self.near_tick(p, true, i)?.ok_or(Error::Invalid)?;
        if incoming.is_some() && (id != 0 || old & 255 == 0 || half_level(old) == 30) {
            return Ok(());
        }
        // A surviving stronger source stops that channel at the frontier.
        let mut mask = u16::MAX;
        if let Some((d, from, to)) = incoming {
            mask = 0;
            let loss = if d / 2 == 1 { 1 } else { 2 };
            if d == 2 && (from ^ to) & 4096 != 0
                || affects(sky_level(old), sky_level(from), sky_level(to), loss)
            {
                mask |= 0x50ff;
            }
            if affects(half_level(old), half_level(from), half_level(to), loss) {
                mask |= 0x2f00;
            }
            if mask == 0 {
                return Ok(());
            }
        }
        let Lighting::Ground(bytes) = self.tiles[i].lighting else {
            return Err(Error::Invalid);
        };
        let k = 2 * j % bytes.len();
        let baked = u16::from_le_bytes([bytes[k], bytes[k + 1]]);
        let mut next = self.tick_value(p, id, sky_floor(baked))?;
        // Baked block light is quantized to whole levels. Recovering an odd
        // remainder within the same bin is not a change to the baked field.
        if (next ^ baked) & 0x0f00 == 0 && baked & 255 != 0 {
            next &= !(1 << 13);
        }
        if (next ^ baked) & 0x10ff == 0 {
            next &= !EXCAVATED;
        }
        next = (next & mask) | (old & !mask);
        if old == next {
            return Ok(());
        }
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
        values[j] = next;
        self.enqueue(Cell(0, p), old)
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
                self.relax_tick([x, tick, z], None)?
            }
        }
        let mut head = 0;
        while head < self.queue.len() {
            if cancel() {
                return Err(Error::Cancelled);
            }
            let (Cell(_, p), from) = self.queue[head];
            let to = self.tick(p, true)?.0;
            head += 1;
            for d in 0..6 {
                self.relax_tick(shift(p, d)?, Some((d, from, to)))?;
            }
        }
        Ok(())
    }
}
