use crate::{CELLS, Error, Lighting, Quad, World};

const LATTICE: usize = 17 * 33 * 17;
pub const GROUND_CORNERS: usize = 6 * LATTICE;

/// Fill only the lattice points addressed by this brick's exposed face spans.
pub fn ground_lattice<'a>(
    out: &'a mut [[u8; 4]],
    quads: &[Quad],
    mut corner: impl FnMut([i32; 3], usize) -> Result<[u8; 4], Error>,
) -> Result<&'a [[u8; 4]], Error> {
    let out = out.get_mut(..GROUND_CORNERS).ok_or(Error::Capacity)?;
    if quads.is_empty() {
        return Ok(&[]);
    }
    // Unreferenced points are never sampled. A bit per corner costs 7 KiB
    // and avoids clearing the entire caller-owned RGBA page for sparse spans.
    let mut seen = [0u64; GROUND_CORNERS.div_ceil(64)];
    for &[a, b] in quads {
        let axis = (a >> 30) as usize;
        if axis > 2 {
            return Err(Error::Coordinate);
        }
        let u = if axis == 0 { 2 } else { 0 };
        let v = 3 - axis - u;
        let positive = (b >> 20) & 1;
        let face = axis * 2 + positive as usize;
        let mut low = [a, a >> 10, a >> 20].map(|n| n & 1023);
        low[axis] += positive;
        let mut high = low;
        high[u] += (b & 1023) + 1;
        high[v] += ((b >> 10) & 1023) + 1;
        let point = |p: [u32; 3]| {
            [
                (p[0] >> 6) as i32,
                ((p[1] >> 6) * 2 + u32::from(p[1] & 63 != 0)) as i32,
                (p[2] >> 6) as i32,
            ]
        };
        let mut at = point(low);
        let end = point(high);
        if end[0] > 16 || end[1] > 32 || end[2] > 16 {
            return Err(Error::Coordinate);
        }
        for x in at[u]..=end[u] {
            at[u] = x;
            for y in point(low)[v]..=end[v] {
                at[v] = y;
                let i = face * LATTICE + (at[0] + 17 * at[2] + 289 * at[1]) as usize;
                let row = out.get_mut(i).ok_or(Error::Coordinate)?;
                let mask = 1u64 << (i & 63);
                if seen[i >> 6] & mask == 0 {
                    seen[i >> 6] |= mask;
                    *row = corner(at, face)?
                }
            }
        }
    }
    Ok(out)
}

impl World<'_> {
    /// Resolve a section against the entire resident generation. Each worker
    /// lends its own scratch and consumes the borrowed bytes before returning.
    pub fn light_section(
        &self,
        indices: &[usize],
        shell: &mut [[u8; 2]],
        terrain: &mut [[u8; 4]],
        mut emit: impl FnMut(usize, &[u8]) -> Result<(), Error>,
    ) -> Result<(), Error> {
        for &i in indices {
            let Some((_, quads)) = self.geometry(i) else {
                continue;
            };
            if quads.is_empty() {
                continue;
            }
            let bytes = match self.tiles[i].lighting {
                Lighting::Ground(_) => {
                    ground_lattice(terrain, quads, |at, face| self.corner(i, at, face))?
                        .as_flattened()
                }
                Lighting::Structure { .. } => {
                    self.shade(i, shell)?;
                    shell[..6 * CELLS].as_flattened()
                }
                Lighting::Unlit => &[],
            };
            emit(i, bytes)?;
        }
        Ok(())
    }
}
