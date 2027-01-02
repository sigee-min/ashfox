use crate::*;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cell(pub u64, pub [i32; 3]);
impl Cell {
    pub(crate) fn address(self) -> (Self, usize) {
        let (k, i) = address(self.1);
        (Cell(self.0, k), i)
    }
}
impl Tile<'_> {
    pub(crate) fn index(&self) -> Cell {
        Cell(self.placement.id, self.key)
    }
}

impl Placement {
    pub(super) fn inverse_vector(self, [mut x, y, mut z]: Point) -> Point {
        for _ in 0..self.yaw() {
            (x, z) = (z, -x);
        }
        [x, y, z]
    }
    pub(super) fn local(self, p: Point) -> Point {
        let [x, y, z] = self.translation.map(f64::from);
        self.inverse_vector([p[0] - x, p[1] - y * 0.5, p[2] - z])
    }
    pub(super) fn rotate(self, [mut x, y, mut z]: [i8; 3]) -> [i8; 3] {
        for _ in 0..self.yaw() {
            (x, z) = (-z, x);
        }
        [x, y, z]
    }
    fn project(self, p: Cell, other: Self, d: usize) -> Result<([i32; 3], bool, usize), Error> {
        let world = self.world_cell(p.1)?;
        let [mut x, dy, mut z] =
            [0, 1, 2].map(|a| i64::from(world[a]) - i64::from(other.translation[a]));
        let mut normal = [0; 3];
        normal[d / 2] = if d.is_multiple_of(2) { 1 } else { -1 };
        let [mut nx, ny, mut nz] = self.rotate(normal);
        for _ in 0..other.yaw() {
            (x, z) = (z, !x);
            (nx, nz) = (nz, -nx);
        }
        let back =
            [nx, ny, nz].iter().position(|n| *n != 0).unwrap() * 2 + usize::from(nx + ny + nz > 0);
        let xyz = [x, dy.div_euclid(2), z].map(i32::try_from);
        let [Ok(x), Ok(y), Ok(z)] = xyz else {
            return Err(Error::Coordinate);
        };
        Ok(([x, y, z], dy % 2 != 0, back))
    }
}
impl Directory<'_> {
    pub(crate) fn locate(&self, p: Cell, initial: bool) -> Result<Option<(usize, usize)>, Error> {
        let (k, j) = p.address();
        match self.lookup(k) {
            Err(Error::Unavailable) if initial => Ok(None),
            r => Ok(r?.map(|i| (i, j))),
        }
    }

    pub(crate) fn frame(&self, id: u64) -> Result<Placement, Error> {
        self.frames
            .binary_search_by_key(&id, |f| f.id)
            .map(|i| self.frames[i])
            .map_err(|_| Error::Unavailable)
    }

    pub(crate) fn neighbors(&self, p: Cell, d: usize, initial: bool) -> Result<Neighbors, Error> {
        let q = adjacent(p, d)?;
        let direct = self.locate(q, initial)?.is_some();
        Ok(Neighbors {
            q,
            d,
            initial,
            direct,
            cursor: 0,
        })
    }
}

// A horizontal face can touch two different rows on an offset grid.
// Keep only a cursor so propagation can edit its candidate between visits.
pub(crate) struct Neighbors {
    q: Cell,
    d: usize,
    initial: bool,
    direct: bool,
    cursor: usize,
}
impl Neighbors {
    pub fn next(&mut self, w: &Directory) -> Result<Option<(Cell, usize)>, Error> {
        if self.direct {
            let first = self.cursor == 0;
            self.cursor = 1;
            return Ok(first.then_some((self.q, self.d ^ 1)));
        }
        let frame = w.frame(self.q.0)?;
        // Only the terrain and the placements with a brick over this column can own the face.
        let Ok([x, _, z]) = frame.world_cell(self.q.1) else {
            return Ok(None);
        };
        let listed = w.occluders.placed.get(&[x >> 4, z >> 4]);
        let listed = listed.map_or(&[][..], |list| list.as_slice());
        let ground = usize::from(w.frames.first().is_some_and(|f| f.id == 0));
        while self.cursor / 2 < ground + listed.len() {
            let (n, row) = (self.cursor / 2, self.cursor % 2);
            self.cursor += 1;
            let other = if n < ground {
                w.frames[n]
            } else {
                let at = n - ground;
                let placement = w.tiles[listed[at]].placement;
                // The bricks of one placement are neighbors in the list.
                if at > 0 && w.tiles[listed[at - 1]].placement.id == placement.id {
                    continue;
                }
                placement
            };
            if other.id == frame.id {
                continue;
            }
            let Ok((xyz, half, back)) = frame.project(self.q, other, self.d) else {
                continue;
            };
            if (half && self.d / 2 == 1) || (!half && row == 1) {
                continue;
            }
            let mut target = Cell(other.id, xyz);
            target.1[1] = target.1[1]
                .checked_add(row as i32)
                .ok_or(Error::Coordinate)?;
            if w.locate(target, self.initial)?.is_some()
                && w.locate(adjacent(target, back)?, self.initial)?.is_none()
            {
                return Ok(Some((target, back)));
            }
        }
        Ok(None)
    }
}
