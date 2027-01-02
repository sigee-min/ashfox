use crate::Error;
use alloc::vec::Vec;

struct Reader<'a>(&'a [u8]);
impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Result<[u8; N], Error> {
        let (bytes, tail) = self.0.split_first_chunk().ok_or(Error::Length)?;
        self.0 = tail;
        Ok(*bytes)
    }
    fn byte(&mut self) -> Result<u8, Error> {
        Ok(self.take::<1>()?[0])
    }
    fn short(&mut self) -> Result<u16, Error> {
        Ok(u16::from_le_bytes(self.take()?))
    }
    fn word(&mut self) -> Result<u32, Error> {
        Ok(u32::from_le_bytes(self.take()?))
    }
    fn finish(self) -> Result<(), Error> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Error::Length)
        }
    }
}

/// Rotate placement-local blocks by yaw, then translate into regional world coordinates.
#[derive(Debug, Clone, Copy)]
pub struct Placement {
    pub id: u64,
    /// X and Z count whole blocks. Y counts half-block ticks.
    pub translation: [i32; 3],
    yaw: u8,
}
impl Placement {
    pub fn decode(bytes: &[u8]) -> Result<Self, Error> {
        let mut r = Reader(bytes);
        let id = u64::from_le_bytes(r.take()?);
        let mut translation = [0; 3];
        for t in &mut translation {
            *t = i32::from_le_bytes(r.take()?);
        }
        let yaw = r.byte()?;
        r.finish()?;
        if yaw > 3 {
            return Err(Error::Coordinate);
        }
        Ok(Self {
            id,
            translation,
            yaw,
        })
    }
    pub fn yaw(&self) -> u8 {
        self.yaw
    }
    /// World minimum corner of a local cell, in the same units as `translation`.
    pub fn world_cell(&self, cell: [i32; 3]) -> Result<[i32; 3], Error> {
        let [mut x, y, mut z] = cell;
        for _ in 0..self.yaw {
            (x, z) = (!z, x);
        }
        let [tx, ty, tz] = self.translation;
        let ticks = 2 * i64::from(y) + i64::from(ty);
        Ok([
            x.checked_add(tx).ok_or(Error::Coordinate)?,
            ticks.try_into().map_err(|_| Error::Coordinate)?,
            z.checked_add(tz).ok_or(Error::Coordinate)?,
        ])
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Face {
    pub material: u32,
    pub uv: u32,
    pub rule: u32,
}

impl Face {
    /// Linked diagonal UV basis, distinct from rotation and the ground lip.
    /// A resident crossed row also names its support material, plus one, above
    /// the low byte.
    pub const CROSSED: u32 = 64;
    /// In memory only: the recessed closed wall behind the sprigs of a crown.
    pub const BACKING: u32 = 32;
    /// Wire only: a side that overhangs the bottom face.
    const CAPPED: u32 = 2;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cuboid {
    pub low: [u8; 3],
    pub high: [u8; 3],
    pub faces: [u16; 6],
}

impl Cuboid {
    fn read(r: &mut Reader, fractions: u8, faces: usize) -> Result<Self, Error> {
        let mut b = Self {
            low: r.take()?,
            high: r.take()?,
            faces: [0; 6],
        };
        for (l, h) in b.low.into_iter().zip(b.high) {
            if l >= h || l > fractions || (h != 64 && h > fractions) {
                return Err(Error::Palette);
            }
        }
        for f in &mut b.faces {
            *f = r.short()?;
            if *f as usize >= faces {
                return Err(Error::Palette);
            }
        }
        Ok(b)
    }
    fn overlaps(&self, b: &Self) -> bool {
        (0..3).all(|a| self.low[a] < b.high[a] && b.low[a] < self.high[a])
    }
}

#[derive(Clone)]
pub struct State {
    pub collision: u32,
    pub transmission: u32,
    pub(crate) boxes: Vec<Cuboid>,
    pub(crate) opaque: bool,
    pub(crate) crown: bool,
    /// Under an opaque cube the sides show the bottom face.
    pub(crate) capped: bool,
    pub(crate) covered: bool,
}

impl State {
    pub fn boxes(&self) -> &[Cuboid] {
        &self.boxes
    }
    fn read(r: &mut Reader, fractions: u8, faces: &[Face]) -> Result<Self, Error> {
        let collision = r.word()?;
        let transmission = r.word()?;
        let n = r.byte()?;
        // A zero-cuboid entry names a pack definition in the section dictionary.
        if n == 0 {
            if collision > u16::MAX as u32 || transmission >= 64 {
                return Err(Error::Palette);
            }
            return Ok(Self {
                collision,
                transmission,
                boxes: Vec::new(),
                opaque: false,
                crown: false,
                capped: false,
                covered: false,
            });
        }
        if n > 64 {
            return Err(Error::Palette);
        }
        let mut boxes = Vec::with_capacity(n as usize);
        for _ in 0..n {
            let b = Cuboid::read(r, fractions, faces.len())?;
            if boxes.iter().any(|other| b.overlaps(other)) {
                return Err(Error::Palette);
            }
            boxes.push(b);
        }
        let b = boxes[0];
        let covered = faces[b.faces[0] as usize].rule == u32::MAX;
        if boxes
            .iter()
            .flat_map(|b| b.faces)
            .any(|k| (faces[k as usize].rule == u32::MAX) != covered)
        {
            return Err(Error::Palette);
        }
        let opaque = n == 1
            && b.low == [0; 3]
            && b.high == [64; 3]
            && b.faces.iter().all(|&key| faces[key as usize].rule == 0);
        Ok(Self {
            collision,
            transmission,
            boxes,
            opaque,
            crown: false,
            capped: opaque && faces[b.faces[0] as usize].uv == Face::CAPPED,
            covered,
        })
    }
}

#[derive(Clone)]
pub struct Palette {
    pub(crate) fractions: Vec<f32>,
    pub(crate) faces: Vec<Face>,
    pub(crate) states: Vec<State>,
}

impl Palette {
    /// A masked terrain layer is a pair of diagonal planes. Mark the resident
    /// UV basis only after validating the section's ordinary wire references.
    pub fn link_ground(&mut self) -> Result<(), Error> {
        for state in &self.states {
            if state
                .boxes
                .iter()
                .flat_map(|b| b.faces)
                .any(|k| self.faces[k as usize].rule == 1)
            {
                let [b] = state.boxes.as_slice() else {
                    return Err(Error::Palette);
                };
                if b.low != [0; 3] || b.high != [64; 3] || b.faces != [b.faces[0]; 6] {
                    return Err(Error::Palette);
                }
            }
        }
        for face in &mut self.faces {
            if face.rule == 1 {
                if face.uv != 0 {
                    return Err(Error::Palette);
                }
                face.uv = Face::CROSSED;
            }
        }
        Ok(())
    }

    pub(crate) fn crossed(&self, state: &State) -> bool {
        state
            .boxes
            .first()
            .is_some_and(|b| self.faces[b.faces[0] as usize].uv == Face::CROSSED)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, Error> {
        let mut r = Reader(bytes);
        let count = r.byte()?;
        if count > 63 {
            return Err(Error::Palette);
        }
        let mut fractions = Vec::with_capacity(count as usize);
        let mut previous = 0.;
        for _ in 0..count {
            let f = f32::from_bits(r.word()?);
            if !(previous < f && f < 1.) {
                return Err(Error::Palette);
            }
            fractions.push(f);
            previous = f;
        }
        let n = r.short()?;
        if n > 2048 {
            return Err(Error::Palette);
        }
        let mut faces = Vec::with_capacity(n as usize);
        for _ in 0..n {
            faces.push(Face {
                material: r.word()?,
                uv: r.word()?,
                rule: r.word()?,
            });
        }
        let n = r.short()?;
        let mut states = Vec::new();
        for _ in 0..n {
            states.push(State::read(&mut r, count, &faces)?);
        }
        r.finish()?;
        for f in faces.iter_mut().filter(|f| f.uv == Face::CAPPED) {
            f.uv = 0;
        }
        Ok(Self {
            fractions,
            faces,
            states,
        })
    }
    /// Link section-local material rows to a single resident table.
    pub fn offset_materials(&mut self, base: u32) -> Result<(), Error> {
        for f in &mut self.faces {
            f.material = f.material.checked_add(base).ok_or(Error::Palette)?;
        }
        Ok(())
    }
    pub fn fractions(&self) -> &[f32] {
        &self.fractions
    }
    pub fn faces(&self) -> &[Face] {
        &self.faces
    }
    pub fn state(&self, id: u16) -> Option<&State> {
        self.states.get(id.checked_sub(1)? as usize)
    }
}
