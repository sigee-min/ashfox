use crate::{transaction::Page, *};
use alloc::vec::Vec;

pub(crate) fn fraction(p: &Palette, r: u8) -> f32 {
    match r {
        0 => 0.,
        64 => 1.,
        _ => p.fractions[r as usize - 1],
    }
}
fn collect(out: &mut Vec<f32>, p: &Palette, s: &State) -> Result<(), Error> {
    for b in s.boxes() {
        for r in b.low.into_iter().chain(b.high) {
            if r == 0 || r == 64 {
                continue;
            }
            let v = fraction(p, r);
            if let Err(i) = out.binary_search_by(|x| x.total_cmp(&v)) {
                if out.len() == 63 {
                    return Err(Error::Palette);
                }
                out.insert(i, v);
            }
        }
    }
    Ok(())
}
fn rank(p: &Palette, dict: &[f32], r: u8) -> u8 {
    if r == 0 || r == 64 {
        return r;
    }
    1 + dict
        .binary_search_by(|x| x.total_cmp(&fraction(p, r)))
        .unwrap() as u8
}
fn intern(out: &mut Palette, p: &Palette, s: &State) -> Result<u16, Error> {
    let mut boxes = s.boxes.clone();
    boxes.sort_unstable_by_key(|b| (b.low, b.high));
    for b in &mut boxes {
        b.low = b.low.map(|r| rank(p, &out.fractions, r));
        b.high = b.high.map(|r| rank(p, &out.fractions, r));
        for key in &mut b.faces {
            let row = p.faces[*key as usize];
            let i = out
                .faces
                .iter()
                .position(|f| *f == row)
                .unwrap_or(out.faces.len());
            if i == 2048 {
                return Err(Error::Palette);
            }
            if i == out.faces.len() {
                out.faces.push(row)
            }
            *key = i as u16;
        }
    }
    if let Some(i) = out.states.iter().position(|o| {
        o.collision == s.collision && o.transmission == s.transmission && o.boxes == boxes
    }) {
        return Ok(i as u16 + 1);
    }
    out.states.push(State {
        boxes,
        collision: s.collision,
        transmission: s.transmission,
        opaque: s.opaque,
    });
    Ok(out.states.len() as u16)
}
fn plane(d: usize) -> impl Iterator<Item = usize> {
    let stride = [1, 256, 16][d / 2];
    (0..CELLS).filter(move |i| i / stride % 16 == if d.is_multiple_of(2) { 15 } else { 0 })
}
fn align(b: &Brick, d: usize, dict: &[f32]) -> Result<Brick, Error> {
    let mut out = Palette {
        fractions: dict.to_vec(),
        faces: Vec::new(),
        states: Vec::new(),
    };
    let mut cells = Vec::new();
    let mut ids = Vec::new();
    for i in plane(d) {
        if let Some(s) = b.at(i) {
            let id = b.cells()[i];
            let key = if let Some(&(_, key)) = ids.iter().find(|(k, _)| *k == id) {
                key
            } else {
                let key = intern(&mut out, b.palette(), s)?;
                ids.push((id, key));
                key
            };
            cells.push((i, key));
        }
    }
    let mut layer = Brick::empty(Arc::new(out));
    for (i, v) in cells {
        layer.set(i, v)?;
    }
    Ok(layer)
}
impl Page {
    pub(super) fn update(&mut self, edits: &[Edit], key: Cell) -> Result<bool, Error> {
        for e in edits {
            let (k, j) = e.cell.address();
            if k != key {
                continue;
            }
            let Some(&(_, v)) = self.mapping.iter().find(|(id, _)| *id == e.after) else {
                return Ok(false);
            };
            self.brick.set(j, v)?;
        }
        Ok(true)
    }
    pub(super) fn repack(&mut self, blocks: &[Block], extra: &[f32]) -> Result<(), Error> {
        self.mapping.clear();
        self.mapping.push((0, 0));
        let mut out = Palette {
            fractions: extra.to_vec(),
            faces: Vec::new(),
            states: Vec::new(),
        };
        for &id in &self.ids {
            if !self.mapping.iter().any(|p| p.0 == id) {
                let b = blocks[id as usize - 1];
                collect(
                    &mut out.fractions,
                    b.palette,
                    b.palette.state(b.state).unwrap(),
                )?;
                self.mapping.push((id, 0));
            }
        }
        for (id, key) in self.mapping.iter_mut().skip(1) {
            let b = blocks[*id as usize - 1];
            *key = intern(&mut out, b.palette, b.palette.state(b.state).unwrap())?;
        }
        self.brick = Brick::empty(Arc::new(out));
        for (i, &id) in self.ids.iter().enumerate() {
            let key = self.mapping.iter().find(|p| p.0 == id).unwrap().1;
            self.brick.set(i, key)?;
        }
        Ok(())
    }
    pub(super) fn mesh(
        &mut self,
        blocks: &[Block],
        mut halos: [Option<Brick>; 6],
        mesher: &mut Mesher,
    ) -> Result<(), Error> {
        if halos
            .iter()
            .flatten()
            .any(|b| b.palette.fractions != self.brick.palette.fractions)
        {
            let mut extra = Vec::new();
            for (d, b) in halos.iter().enumerate() {
                if let Some(b) = b {
                    for i in plane(d) {
                        if let Some(s) = b.at(i) {
                            collect(&mut extra, b.palette(), s)?;
                        }
                    }
                }
            }
            if extra
                .iter()
                .any(|x| !self.brick.palette.fractions.contains(x))
            {
                self.repack(blocks, &extra)?;
            }
            for (d, b) in halos.iter_mut().enumerate() {
                if let Some(b) = b
                    && b.palette.fractions != self.brick.palette.fractions
                {
                    *b = align(b, d, &self.brick.palette.fractions)?;
                }
            }
        }
        let quads = mesher.build(&self.brick, halos.each_ref().map(Option::as_ref))?;
        self.quads.clear();
        self.quads.extend_from_slice(quads);
        Ok(())
    }
}
