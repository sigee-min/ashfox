//! ARAY 2, as specified by spec/voxelGi/ray.ts. Validate the borrowed section once.
//! The renderer can skip this range, and a reader can sample a brick without expanding its peers.

use ashfox_spatial::{RegionalError, fail};

const CELLS: usize = 512;
const SIDE: i32 = 8;
const PART_BYTES: usize = 16 * 1024 * 1024;

/// A checked ray section of a finest tile, with inclusive vertical bounds.
pub struct RaySection<'a> {
    /// Signed tile coordinates, x then z.
    tile: [i32; 2],
    /// Lowest and highest brick y. An absent brick in this interval is empty.
    pub bounds: [i32; 2],
    records: &'a [u8],
}

/// A single independently addressable 8 m brick.
pub struct RayBrick<'a> {
    /// Signed brick coordinates in x, y, z order.
    pub position: [i32; 3],
    /// Bit 0 is matter, bit 1 emission.
    pub flags: u8,
    palette: &'a [u8],
    bits: usize,
    data: &'a [u8],
}

impl RayBrick<'_> {
    fn index(&self, cell: usize) -> usize {
        if self.bits == 0 {
            return 0;
        }
        let bit = self.bits * cell;
        let bytes = &self.data[bit / 8..];
        let code = u16::from_le_bytes([bytes[0], bytes.get(1).copied().unwrap_or(0)]);
        (usize::from(code) >> (bit % 8)) & ((1 << self.bits) - 1)
    }

    /// Albedo/occupancy followed by emission/radius, x fastest, then y, then z.
    pub fn cell(&self, cell: usize) -> Option<[u8; 8]> {
        if cell >= CELLS {
            return None;
        }
        if self.palette.is_empty() {
            let at = cell * 4;
            let mut pair = [0; 8];
            pair[..4].copy_from_slice(&self.data[at..at + 4]);
            pair[4..].copy_from_slice(&self.data[at + CELLS * 4..at + CELLS * 4 + 4]);
            return Some(pair);
        }
        let at = self.index(cell) * 8;
        self.palette[at..at + 8].try_into().ok()
    }

    fn canonical(&self) -> bool {
        if self.bits == 0 {
            return true;
        }
        for (i, tuple) in self.palette.chunks_exact(8).enumerate() {
            if self.palette[..i * 8].chunks_exact(8).any(|t| t == tuple) {
                return false;
            }
        }
        let mut next = 0;
        for i in 0..CELLS {
            let index = self.index(i);
            if index > next || index >= self.palette.len() / 8 {
                return false;
            }
            next += usize::from(index == next);
        }
        next == self.palette.len() / 8
    }
}

fn record<'a>(data: &mut &'a [u8], tile: [i32; 2]) -> Option<RayBrick<'a>> {
    let [a, b, c, d, local, flags, lo, hi]: [u8; 8] = data.split_off(..8)?.try_into().ok()?;
    let n = usize::from(u16::from_le_bytes([lo, hi]));
    if n > 32 || local >= 64 || !(1..=3).contains(&flags) {
        return None;
    }
    let bits = n.next_power_of_two().ilog2() as usize;
    let length = if n == 0 { CELLS * 8 } else { bits * CELLS / 8 };
    let local = i32::from(local);
    Some(RayBrick {
        position: [
            tile[0] * SIDE + local % SIDE,
            i32::from_le_bytes([a, b, c, d]),
            tile[1] * SIDE + local / SIDE,
        ],
        flags,
        palette: data.split_off(..n * 8)?,
        bits,
        data: data.split_off(..length)?,
    })
}

impl RaySection<'_> {
    /// Bricks in strict y, z, x order. No heap storage is needed.
    pub fn bricks(&self) -> impl Iterator<Item = RayBrick<'_>> {
        let mut data = self.records;
        std::iter::from_fn(move || record(&mut data, self.tile))
    }
}

/// Checks an entire ray range against its owning tile before exposing any brick.
pub fn read_ray_section(bytes: &[u8], tile: [i32; 2]) -> Result<RaySection<'_>, RegionalError> {
    let Some((header, records)) = bytes.split_first_chunk::<32>() else {
        return fail("short ray section");
    };
    let word =
        |i: usize| i32::from_le_bytes([header[i], header[i + 1], header[i + 2], header[i + 3]]);
    let bounds = [word(20), word(24)];
    let count = word(28) as usize;
    if &header[..8] != b"ARAY\x02\0\x08\0"
        || word(8) as usize != bytes.len()
        || tile != [word(12), word(16)]
        || tile.iter().any(|v| v.checked_mul(SIDE).is_none())
        || bounds[0] > bounds[1]
        || count > records.len() / 16
        || bytes.len() > PART_BYTES
        || count > PART_BYTES / (CELLS * 8)
    {
        return fail("invalid ray header");
    }
    let mut data = records;
    let mut previous = None;
    for _ in 0..count {
        let Some(brick) = record(&mut data, tile) else {
            return fail("invalid ray record");
        };
        let [x, y, z] = brick.position;
        let key = (y, z, x);
        if previous.is_some_and(|p| p >= key)
            || !(bounds[0]..=bounds[1]).contains(&y)
            || !brick.canonical()
        {
            return fail("invalid ray coordinates, order or palette");
        }
        previous = Some(key);
    }
    if !data.is_empty() {
        return fail("trailing ray bytes");
    }
    Ok(RaySection {
        tile,
        bounds,
        records,
    })
}
