use crate::{subscriber::Page, *};
use alloc::vec::Vec;

impl Block<'_> {
    pub(crate) fn crown(&self, p: &Palette, state: &State) -> bool {
        self.surface.flags & 4 != 0
            && matches!(state.boxes(), [b] if b.low == [0; 3] && b.high == [64; 3]
                && b.faces.iter().all(|&key| p.faces[key as usize].rule == 1))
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
pub(super) fn rank(p: &Palette, dict: &[f32], r: u8) -> u8 {
    if r == 0 || r == 64 {
        return r;
    }
    1 + dict
        .binary_search_by(|x| x.total_cmp(&fraction(p, r)))
        .unwrap() as u8
}
fn face_index(out: &mut Palette, row: Face) -> Result<u16, Error> {
    if let Some(i) = out.faces.iter().position(|f| *f == row) {
        return Ok(i as u16);
    }
    let i = out.faces.len();
    if i == 2048 {
        return Err(Error::Palette);
    }
    out.faces.push(row);
    Ok(i as u16)
}
fn intern(out: &mut Palette, p: &Palette, s: &State) -> Result<u16, Error> {
    let mut boxes = s.boxes.clone();
    boxes.sort_unstable_by_key(|b| (b.low, b.high));
    for b in &mut boxes {
        b.low = b.low.map(|r| rank(p, &out.fractions, r));
        b.high = b.high.map(|r| rank(p, &out.fractions, r));
        for key in &mut b.faces {
            *key = face_index(out, p.faces[*key as usize])?;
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
        covered: s.covered,
    });
    Ok(out.states.len() as u16)
}
fn plane(d: usize) -> impl Iterator<Item = usize> {
    let stride = [1, 256, 16][d / 2];
    (0..CELLS).filter(move |i| i / stride % 16 == if d.is_multiple_of(2) { 15 } else { 0 })
}
impl Page<'_> {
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
            fractions: Vec::with_capacity(63),
            faces: Vec::new(),
            states: Vec::new(),
        };
        out.fractions.extend_from_slice(extra);
        for &id in self.ids.iter() {
            if !self.mapping.iter().any(|p| p.0 == id) {
                let b = blocks[id as usize - 1];
                if let Some(palette) = b.palette {
                    let state = palette.state(b.state).unwrap();
                    collect(&mut out.fractions, palette, state)?;
                    // Link only full crowns into the paired prefix. Ordinary cutouts
                    // and crossed plants keep their own independent face keys.
                    if b.crown(palette, state) {
                        for key in state.boxes[0].faces {
                            let open = palette.faces[key as usize];
                            let closed =
                                *palette.faces.get(key as usize + 1).ok_or(Error::Palette)?;
                            if closed.rule != 0
                                || face_index(&mut out, open)? + 1 != face_index(&mut out, closed)?
                            {
                                return Err(Error::Palette);
                            }
                        }
                    }
                }
                self.mapping.push((id, 0));
            }
        }
        let ranks = if let Some(base) = self.section_state.checked_sub(1) {
            blocks[base as usize]
                .palette
                .ok_or(Error::Palette)?
                .fractions()
        } else if self.ground.is_some() {
            &[0.5][..]
        } else {
            &[]
        };
        for &x in ranks {
            if let Err(i) = out.fractions.binary_search_by(|v| v.total_cmp(&x)) {
                if out.fractions.len() == 63 {
                    return Err(Error::Palette);
                }
                out.fractions.insert(i, x);
            }
        }
        let crown_faces = out.faces.len() as u16;
        for (id, key) in self.mapping.iter_mut().skip(1) {
            let b = blocks[*id as usize - 1];
            if let Some(palette) = b.palette {
                *key = intern(&mut out, palette, palette.state(b.state).unwrap())?;
            }
        }
        self.brick = Brick::empty(Arc::new(out));
        Arc::make_mut(&mut self.brick.grid).crown_faces = crown_faces;
        for (i, &id) in self.ids.iter().enumerate() {
            let key = self.mapping.iter().find(|p| p.0 == id).unwrap().1;
            self.brick.set(i, key)?;
        }
        Ok(())
    }
    pub(super) fn mesh(
        &mut self,
        blocks: &[Block],
        halos: [Option<Brick>; 6],
        mesher: &mut Mesher,
        cuts: &[f32],
    ) -> Result<(), Error> {
        if !cuts.is_empty()
            || halos
                .iter()
                .flatten()
                .any(|b| b.palette.fractions != self.brick.palette.fractions)
        {
            let extra = &mut mesher.fractions;
            extra.clear();
            if cuts.len() > 63 {
                return Err(Error::Palette);
            }
            extra.extend_from_slice(cuts);
            for (d, b) in halos.iter().enumerate() {
                if let Some(b) = b {
                    for i in plane(d) {
                        if let Some(s) = b.at(i) {
                            collect(extra, b.palette(), s)?;
                        }
                    }
                }
            }
            if extra
                .iter()
                .any(|x| !self.brick.palette.fractions.contains(x))
            {
                self.repack(blocks, extra)?;
            }
        }
        self.ends = mesher.page(
            &self.brick,
            halos.each_ref().map(Option::as_ref),
            &mut self.quads,
        )?;
        if self.ground.is_some() {
            self.ground_sides(halos[3].as_ref())?;
        }
        Ok(())
    }

    // A one-block lip can straddle two cells, even across a brick boundary.
    // Only its two half faces share the cap's phase. Soil and rock below keep
    // their world origin. Resolve after clipping, against the live upper halo.
    fn ground_sides(&mut self, above: Option<&Brick>) -> Result<(), Error> {
        for [lo, hi] in &mut self.quads {
            let axis = *lo >> 30;
            if axis == 1 || axis == 3 {
                continue;
            }
            let y = (*lo >> 10) & 1023;
            let end = y + ((*hi >> 10) & 1023) + 1;
            let half = |r: u32| fraction(self.brick.palette(), (r & 63) as u8) == 0.5;
            if end - y >= 64 || !(y & 63 == 0 && half(end) || end & 63 == 0 && half(y)) {
                continue;
            }
            let i = ((*lo >> 6 & 15) + (*lo >> 26 & 15) * 16 + (end >> 6) * 256) as usize;
            let (cap, j) = if i < CELLS {
                (Some(&self.brick), i)
            } else {
                (above, i - CELLS)
            };
            let Some(cap) = cap else { continue };
            let Some(state) = cap.at(j) else { continue };
            let [top] = state.boxes() else { continue };
            let face = (axis * 2 + (*hi >> 20 & 1)) as usize;
            let mut row = self.brick.palette.faces[(*hi >> 21) as usize];
            if fraction(cap.palette(), top.high[1]) != 0.5
                || cap.palette.faces[top.faces[face] as usize] != row
            {
                continue;
            }
            row.uv = 128;
            let key = face_index(Arc::make_mut(&mut self.brick.palette), row)?;
            *hi = (*hi & 0x1f_ffff) | u32::from(key) << 21;
        }
        Ok(())
    }
}
