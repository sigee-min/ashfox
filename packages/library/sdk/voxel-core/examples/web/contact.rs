//! One spatial lane per WASM instance. Only owned numbers cross the instance boundary.
use super::STATE;
use ashfox_voxel_core::contact::*;
use glam::{DMat3, DVec3 as V};

const MAX: usize = 128;
pub(super) struct Lane {
    words: [f64; 3 * MAX],
    origin: V,
    cast: Option<Cast>,
    vertices: Vec<Vertex>,
    topology: Topology,
}
impl Default for Lane {
    fn default() -> Self {
        Self {
            words: [0.; 3 * MAX],
            origin: V::ZERO,
            cast: None,
            vertices: Vec::with_capacity(MAX),
            topology: Topology::default(),
        }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn spatial_input() -> usize {
    STATE.with_borrow_mut(|s| s.spatial.words.as_mut_ptr() as usize)
}

#[unsafe(no_mangle)]
pub extern "C" fn spatial_prepare() -> bool {
    STATE.with_borrow_mut(|state| {
        let s = &mut state.spatial;
        let w = &mut s.words;
        s.origin = V::from_slice(w);
        s.cast = Cast::prepare(
            s.origin,
            V::from_slice(&w[3..]),
            w[6],
            V::from_slice(&w[7..]),
            w[10],
        );
        let Some(c) = s.cast else { return false };
        c.min.write_to_slice(w);
        c.max.write_to_slice(&mut w[3..]);
        w[6] = c.count as f64;
        w[7] = f64::from(c.count != 2 || c.offsets[0].cmpne(V::ZERO).bitmask().count_ones() <= 1);
        true
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn spatial_tiles(side: f64) -> bool {
    STATE.with_borrow_mut(|state| {
        let s = &mut state.spatial;
        let Some((lo, hi)) = s.cast.and_then(|c| c.tiles(side)) else {
            return false;
        };
        s.words[..4].copy_from_slice(&[lo.x, lo.z, hi.x, hi.z]);
        true
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn spatial_contact(n: usize) -> i32 {
    STATE.with_borrow_mut(|state| {
        let s = &mut state.spatial;
        let Some(c) = s.cast else { return -1 };
        let w = &mut s.words;
        if n > MAX / c.count {
            return -1;
        }
        let origin = s.origin;
        let hit = if n == 0 {
            let min = V::from_slice(w) - origin;
            let max = V::from_slice(&w[3..]) - origin;
            if c.count == 2 && c.offsets[0].cmpne(V::ZERO).bitmask().count_ones() > 1 {
                hull(corners(min, max).into_iter(), &c, &mut s.vertices)
            } else {
                box_contact(min, max, &c)
            }
        } else {
            let points = w[..3 * n]
                .chunks_exact(3)
                .map(|p| V::from_slice(p) - origin);
            if c.count == 8 && n > 1 {
                let mut storage = [V::ZERO; MAX / 8];
                for (out, p) in storage.iter_mut().zip(points) {
                    *out = p;
                }
                let shape = &storage[..n];
                convex_box(shape, s.topology.build(shape), DMat3::IDENTITY, V::ZERO, &c)
            } else {
                hull(points, &c, &mut s.vertices)
            }
        };
        let Some(h) = hit else { return 0 };
        w[0] = h.distance;
        (h.point + origin).write_to_slice(&mut w[1..]);
        h.normal.write_to_slice(&mut w[4..]);
        1
    })
}
