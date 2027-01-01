//! Where the ground a coarser tile shows lies under the plants of a finest tile.

use crate::Error;
use alloc::{vec, vec::Vec};

/// Corners as columns from the shown tile's corner across and ticks up.
pub type Triangle = [[i32; 3]; 3];

#[derive(Clone, Copy, Default)]
struct Shown {
    top: Option<i32>,
    /// The column has a second top, and the fine one is neither.
    several: bool,
    /// The fine top is one of the shown ones.
    stays: bool,
    water: Option<i32>,
}

/// Calls `hit` with every column of the finest tile at `at` whose centre the triangle covers.
fn columns(side: usize, at: [i32; 2], t: &Triangle, mut hit: impl FnMut(usize)) {
    // Doubled coordinates put the column centres on odd integers.
    let p = t.map(|[x, _, z]| [2 * i64::from(x - at[0]), 2 * i64::from(z - at[1])]);
    let span = |axis: usize| {
        let low = p.iter().map(|c| c[axis]).min().unwrap_or(0) / 2;
        let high = p.iter().map(|c| c[axis]).max().unwrap_or(0) / 2;
        low.clamp(0, side as i64)..high.clamp(0, side as i64)
    };
    for z in span(1) {
        for x in span(0) {
            let c = [2 * x + 1, 2 * z + 1];
            let edge = |i: usize| {
                let (a, b) = (p[i], p[(i + 1) % 3]);
                (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
            };
            let e = [edge(0), edge(1), edge(2)];
            if e.iter().all(|&v| v >= 0) || e.iter().all(|&v| v <= 0) {
                hit(z as usize * side + x as usize);
            }
        }
    }
}

/// One word a column of the finest tile at column `at` of the shown tile: the fine top in the
/// low half, the tick a plant standing there has its root on in the high half. A plant keeps its
/// own height where the shown ground does not settle it: water over it, or several other tops.
/// A tile whose plants all stay where their cells put them has no table.
pub fn shown_feet(
    side: usize,
    at: [i32; 2],
    fine: &[i16],
    ground: impl IntoIterator<Item = Triangle>,
    water: impl IntoIterator<Item = Triangle>,
) -> Result<Vec<u32>, Error> {
    if fine.len() != side * side {
        return Err(Error::Length);
    }
    let mut shown = vec![Shown::default(); fine.len()];
    for t in ground {
        let [a, b, c] = t;
        // Flat and facing up.
        let up = i64::from(b[2] - a[2]) * i64::from(c[0] - a[0])
            - i64::from(b[0] - a[0]) * i64::from(c[2] - a[2]);
        if a[1] != b[1] || a[1] != c[1] || up <= 0 {
            continue;
        }
        columns(side, at, &t, |i| {
            let column = &mut shown[i];
            column.stays |= a[1] == i32::from(fine[i]);
            column.several |= column.top.is_some_and(|top| top != a[1]);
            column.top = Some(a[1]);
        });
    }
    for t in water {
        let level = t.iter().map(|c| c[1]).max();
        columns(side, at, &t, |i| shown[i].water = shown[i].water.max(level));
    }
    let mut moved = false;
    let table = shown
        .iter()
        .zip(fine)
        .map(|(column, &fine)| {
            let cell = (i32::from(fine) + 1) & !1;
            let root = match column.top {
                _ if column.stays => i32::from(fine),
                Some(top) if !column.several && column.water.is_none_or(|w| w <= top) => top,
                _ => cell,
            };
            moved |= root != cell;
            u32::from(fine as u16) | u32::from(root as u16) << 16
        })
        .collect();
    Ok(if moved { table } else { Vec::new() })
}
