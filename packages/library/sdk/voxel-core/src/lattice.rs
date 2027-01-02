use crate::{CELLS, Error, Face, Lighting, Projection, Quad};

struct Span {
    face: usize,
    u: usize,
    v: usize,
    at: [i32; 3],
    end: [i32; 3],
}

fn span([a, b]: Quad) -> Result<Span, Error> {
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
    let at = point(low);
    let end = point(high);
    if end[0] > 16 || end[1] > 32 || end[2] > 16 {
        return Err(Error::Coordinate);
    }
    Ok(Span {
        face,
        u,
        v,
        at,
        end,
    })
}

/// Vertex pulling only needs the four endpoints, in low/high U and then V order.
/// A plant's card stands inside its cell, so it takes the light of the cell's own side.
pub fn ground_vertices<'a>(
    out: &'a mut [[u8; 4]],
    quads: &[Quad],
    faces: &[Face],
    mut corner: impl FnMut([i32; 3], usize) -> Result<[u8; 4], Error>,
) -> Result<&'a [[u8; 4]], Error> {
    let rows = out.get_mut(..4 * quads.len()).ok_or(Error::Capacity)?;
    for (j, vertices) in rows.chunks_exact_mut(4).enumerate() {
        let quad = crate::quad_owner(quads, j)?;
        if quads[j][0] >> 30 == 3 && crate::sprig_tier(quads[j]).is_none() {
            // The vertex decoder samples the owner and interpolates in physical units.
            vertices.fill([0; 4]);
            continue;
        }
        let Span {
            face,
            u,
            v,
            at,
            end,
        } = span(quad)?;
        let plant = faces[(quad[1] >> 21) as usize].uv & 255 == Face::CROSSED;
        for (i, sample) in vertices.iter_mut().enumerate() {
            let mut p = at;
            if i & 1 != 0 {
                p[u] = end[u];
            }
            if i & 2 != 0 {
                p[v] = end[v];
            }
            *sample = corner(p, face ^ usize::from(plant))?;
        }
    }
    Ok(rows)
}

impl Projection<'_> {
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
            let Some((page, quads, _)) = self.geometry(i) else {
                continue;
            };
            if quads.is_empty() {
                continue;
            }
            let bytes = match self.tiles[i].lighting {
                Lighting::Ground(_) => {
                    let faces = page.palette().faces();
                    ground_vertices(terrain, quads, faces, |at, face| self.corner(i, at, face))?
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
