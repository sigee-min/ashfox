//! Where the ground a coarser tile shows lies under the plants of a finest tile.

use crate::Error;
use alloc::{vec, vec::Vec};

/// Corners as columns from the shown tile's corner across and ticks up.
pub type Triangle = [[i32; 3]; 3];

#[derive(Clone, Copy)]
struct Shown {
    /// The two lowest tops the column shows.
    tops: [i32; 2],
    /// The lowest underside over the fine top: what lies higher is another floor.
    ceiling: i32,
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
/// own height where the shown ground does not settle it: water over it, no top below what hangs
/// over the plant, or several other tops there.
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
    // No underside stands below `MAX - 1`, so a column without a second top passes.
    let none = Shown {
        tops: [i32::MAX; 2],
        ceiling: i32::MAX - 1,
        stays: false,
        water: None,
    };
    let mut shown = vec![none; fine.len()];
    for t in ground {
        let [a, b, c] = t;
        // Flat, facing up or down.
        let up = i64::from(b[2] - a[2]) * i64::from(c[0] - a[0])
            - i64::from(b[0] - a[0]) * i64::from(c[2] - a[2]);
        if a[1] != b[1] || a[1] != c[1] || up == 0 {
            continue;
        }
        let y = a[1];
        columns(side, at, &t, |i| {
            let column = &mut shown[i];
            let [low, next] = column.tops;
            if up < 0 {
                if y > i32::from(fine[i]) {
                    column.ceiling = column.ceiling.min(y);
                }
                return;
            }
            column.stays |= y == i32::from(fine[i]);
            if y < low {
                column.tops = [y, low];
            } else if y > low && y < next {
                column.tops[1] = y;
            }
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
            let [top, next] = column.tops;
            let root = if column.stays {
                i32::from(fine)
            } else if top <= column.ceiling
                && next > column.ceiling
                && column.water.is_none_or(|w| w <= top)
            {
                top
            } else {
                cell
            };
            moved |= root != cell;
            u32::from(fine as u16) | u32::from(root as u16) << 16
        })
        .collect();
    Ok(if moved { table } else { Vec::new() })
}
