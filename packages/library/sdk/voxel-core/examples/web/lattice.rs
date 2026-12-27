use super::*;

const LATTICE: usize = 17 * 33 * 17;

/// Fill only the lattice points addressed by this brick's exposed face spans.
pub fn ground<'a>(
    out: &'a mut Vec<[u8; 4]>,
    quads: &[Quad],
    mut corner: impl FnMut([i32; 3], usize) -> Result<[u8; 4], Error>,
) -> Result<&'a [[u8; 4]], Error> {
    out.clear();
    out.resize(LATTICE * 6, [0, 255, 0, 0]);
    for &[a, b] in quads {
        let axis = (a >> 30) as usize;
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
        for x in at[u]..=end[u] {
            at[u] = x;
            for y in point(low)[v]..=end[v] {
                at[v] = y;
                let i = face * LATTICE + (at[0] + 17 * at[2] + 289 * at[1]) as usize;
                let row = out.get_mut(i).ok_or(Error::Coordinate)?;
                if row[1] == 255 {
                    *row = corner(at, face)?
                }
            }
        }
    }
    Ok(out)
}
