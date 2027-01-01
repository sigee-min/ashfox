use crate::*;
use alloc::{collections::BTreeMap, vec, vec::Vec};

type Box3 = [[f32; 3]; 2];
type Patch = [f32; 4];
#[derive(Default)]
pub(crate) struct Opening {
    faces: [Vec<Patch>; 6],
    area: [f32; 6],
}

impl Opening {
    pub fn area(&self, face: usize) -> f32 {
        self.area[face]
    }
    pub fn overlap(&self, face: usize, other: &Self) -> f32 {
        let mut area = 0.;
        for &[x, y, u, v] in &self.faces[face] {
            for &[a, b, c, d] in &other.faces[face ^ 1] {
                area += (u.min(c) - x.max(a)).max(0.) * (v.min(d) - y.max(b)).max(0.);
            }
        }
        area
    }
    fn add(&mut self, face: usize, patch: Patch) {
        let [x, y, u, v] = patch;
        self.area[face] += (u - x) * (v - y);
        self.faces[face].push(patch);
    }
    // Collapse the coplanar strips left by unrelated box edges before
    // intersecting neighbours. Patches in each face are disjoint.
    fn compact(&mut self) {
        for patches in &mut self.faces {
            for axis in 0..2 {
                let other = axis ^ 1;
                patches.sort_unstable_by(|a, b| {
                    a[other]
                        .total_cmp(&b[other])
                        .then(a[other + 2].total_cmp(&b[other + 2]))
                        .then(a[axis].total_cmp(&b[axis]))
                });
                patches.dedup_by(|next, last| {
                    if next[other] != last[other]
                        || next[other + 2] != last[other + 2]
                        || next[axis] != last[axis + 2]
                    {
                        return false;
                    }
                    last[axis + 2] = next[axis + 2];
                    true
                });
            }
            patches.shrink_to_fit();
        }
    }
    fn rotate(&self) -> Self {
        let mut out = Self::default();
        for (f, patches) in self.faces.iter().enumerate() {
            for &[a, b, c, d] in patches {
                let rect = match f / 2 {
                    0 => [1. - d, a, 1. - b, c],
                    1 => [b, 1. - c, d, 1. - a],
                    _ => [b, a, d, c],
                };
                out.add([4, 5, 2, 3, 1, 0][f], rect);
            }
        }
        out
    }
}

pub(crate) struct Aperture {
    pub openings: Vec<Opening>,
    pub halves: u8,
    pub filled: u8,
    pub cover: u8,
}

impl Aperture {
    // Cut only at real planes. Flood the spaces between them, retaining
    // disjoint rectangles on the boundary of each reachable air component.
    pub fn resolve(boxes: &[Box3], budget: &mut usize) -> Result<Self, Error> {
        let planes = [0, 1, 2].map(|a| {
            let mut p = vec![0., 1.];
            if a == 1 {
                p.push(0.5);
            }
            for [lo, hi] in boxes {
                p.extend([lo[a], hi[a]]);
            }
            p.sort_unstable_by(f32::total_cmp);
            p.dedup();
            p
        });
        let size = [0, 1, 2].map(|a| planes[a].len() - 1);
        let [w, _, d] = size;
        let n = size
            .into_iter()
            .try_fold(1usize, usize::checked_mul)
            .ok_or(Error::Capacity)?;
        *budget = budget.checked_sub(n).ok_or(Error::Capacity)?;
        let mut used = vec![false; n];
        let rank = |p: &[f32; 3]| [0, 1, 2].map(|a| planes[a].partition_point(|&x| x < p[a]));
        let mut halves = 0;
        for [lo, hi] in boxes {
            halves |= u8::from(lo[1] < 0.5) | (u8::from(hi[1] > 0.5) << 1);
            let [x, y, z] = rank(lo);
            let [u, v, t] = rank(hi);
            for j in y..v {
                for k in z..t {
                    let at = (j * d + k) * w;
                    used[at + x..at + u].fill(true);
                }
            }
        }
        let mut cover = 0;
        for (y, layer) in used.chunks_exact(w * d).enumerate() {
            if layer.iter().all(|&solid| solid) {
                cover |= 1 << usize::from(planes[1][y] >= 0.5);
            }
        }
        let mut filled = 3;
        let mut openings = Vec::new();
        let mut stack = Vec::new();
        for start in 0..used.len() {
            if used[start] {
                continue;
            }
            let mut open = Opening::default();
            used[start] = true;
            stack.push(start);
            while let Some(i) = stack.pop() {
                let p = [i % w, i / (w * d), i / w % d];
                filled &= !(1 << usize::from(planes[1][p[1]] >= 0.5));
                for (face, next) in sky::neighbours(i, size).into_iter().enumerate() {
                    if let Some(j) = next {
                        if !core::mem::replace(&mut used[j], true) {
                            stack.push(j);
                        }
                        continue;
                    }
                    let u = (face / 2 + 1) % 3;
                    let v = (face / 2 + 2) % 3;
                    open.add(
                        face,
                        [
                            planes[u][p[u]],
                            planes[v][p[v]],
                            planes[u][p[u] + 1],
                            planes[v][p[v] + 1],
                        ],
                    );
                }
            }
            if open.area.iter().any(|&v| v > 0.) {
                open.compact();
                openings.push(open);
            }
        }
        if cover == 0 && !openings.iter().any(|o| o.area(2) > 0. && o.area(3) > 0.) {
            cover = halves;
        }
        Ok(Self {
            openings,
            halves,
            filled,
            cover,
        })
    }
    pub fn closed(&self) -> u8 {
        if self.openings.is_empty() {
            return 1;
        }
        let mut mask = 0;
        for f in 0..6 {
            if self.openings.iter().all(|o| o.area(f) == 0.) {
                mask |= 2 << f;
            }
        }
        mask
    }
    pub fn transmission(&self) -> f32 {
        (self
            .openings
            .iter()
            .map(|o| o.area.iter().sum::<f32>())
            .sum::<f32>()
            / 6.)
            .min(1.)
    }
}

impl Block<'_> {
    pub(crate) fn sky_boxes(&self) -> impl Iterator<Item = Box3> + '_ {
        self.palette.into_iter().flat_map(move |p| {
            p.state(self.state)
                .unwrap()
                .boxes()
                .iter()
                .filter(move |b| {
                    self.surface.flags & 4 == 0
                        && b.faces.iter().all(|&f| p.faces[f as usize].rule == 0)
                })
                .filter(|b| b.low != [0; 3] || b.high != [64; 3])
                .map(move |b| [b.low, b.high].map(|a| a.map(|r| fraction(p, r))))
        })
    }
}

// State, quarter-turn relative to the receiver and vertical offset in half ticks.
// State zero is a solid cell, so its offset names the filled half.
pub(crate) type Part = (u16, u8, i8);

impl Aperture {
    pub fn combine(blocks: &[Block], parts: &[Part], budget: &mut usize) -> Result<Self, Error> {
        let mut boxes = Vec::new();
        for &(id, yaw, shift) in parts {
            let block = id.checked_sub(1).map(|i| &blocks[i as usize]);
            let solid = block.is_none().then_some([[0.; 3], [1.; 3]]);
            let shape = block.into_iter().flat_map(Block::sky_boxes);
            for [mut lo, mut hi] in solid.into_iter().chain(shape) {
                for _ in 0..yaw {
                    [lo, hi] = [[1. - hi[2], lo[1], lo[0]], [1. - lo[2], hi[1], hi[0]]];
                }
                lo[1] = (lo[1] + f32::from(shift) * 0.5).max(0.);
                hi[1] = (hi[1] + f32::from(shift) * 0.5).min(1.);
                if lo[1] < hi[1] {
                    boxes.push([lo, hi]);
                }
            }
        }
        Self::resolve(&boxes, budget)
    }
}

pub(crate) struct Apertures {
    states: Vec<u16>,
    shapes: Vec<[Aperture; 4]>,
}
impl Apertures {
    pub fn index(blocks: &[Block]) -> Result<Self, Error> {
        let mut remaining = usize::MAX;
        let mut cache = BTreeMap::new();
        let mut shapes = Vec::new();
        let mut states = vec![0; blocks.len() + 1];
        for (index, b) in blocks.iter().enumerate() {
            let boxes: Vec<_> = b.sky_boxes().collect();
            if boxes.is_empty() {
                continue;
            }
            let key: Vec<_> = boxes
                .iter()
                .map(|b| b.map(|p| p.map(f32::to_bits)))
                .collect();
            states[index + 1] = if let Some(&prior) = cache.get(&key) {
                prior
            } else {
                let mut turn = Some(Aperture::resolve(&boxes, &mut remaining)?);
                shapes.push(core::array::from_fn(|yaw| {
                    let current = turn.take().unwrap();
                    if yaw < 3 {
                        turn = Some(Aperture {
                            openings: current.openings.iter().map(Opening::rotate).collect(),
                            ..current
                        });
                    }
                    current
                }));
                let id = u16::try_from(shapes.len()).map_err(|_| Error::Capacity)?;
                cache.insert(key, id);
                id
            };
        }
        Ok(Self { states, shapes })
    }
    pub fn get(&self, id: u16, yaw: u8) -> Option<&Aperture> {
        let index = *self.states.get(id as usize)?;
        (index > 0).then(|| &self.shapes[index as usize - 1][yaw as usize])
    }
    pub fn bytes(&self) -> usize {
        self.states.capacity() * size_of::<u16>()
            + self.shapes.capacity() * size_of::<[Aperture; 4]>()
            + self
                .shapes
                .iter()
                .flatten()
                .map(|shape| {
                    shape.openings.capacity() * size_of::<Opening>()
                        + shape
                            .openings
                            .iter()
                            .flat_map(|p| &p.faces)
                            .map(|patches| patches.capacity() * size_of::<Patch>())
                            .sum::<usize>()
                })
                .sum::<usize>()
    }
}
