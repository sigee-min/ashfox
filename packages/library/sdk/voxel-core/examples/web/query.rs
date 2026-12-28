use super::*;

impl Runtime {
    fn output_cell(&mut self, cell: Cell) -> Result<(), Error> {
        let i = self.tiles.partition_point(|t| t.placement.id < cell.0);
        if self.tiles.get(i).is_none_or(|t| t.placement.id != cell.0) {
            return Err(Error::Coordinate);
        }
        self.output[0] = i as f64;
        self.output[1..4].copy_from_slice(&cell.1.map(f64::from));
        Ok(())
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn known(x: i32, y: i32, z: i32, a: i32, b: i32, c: i32) -> i32 {
    run(|s| {
        let w = s.world()?;
        let mut credit = s.visits.len();
        let range = |lo: i32, hi: i32, extra| {
            lo.saturating_sub(extra).div_euclid(16)..=hi.saturating_add(extra).div_euclid(16)
        };
        for i in range(x, a, w.overhang[0]) {
            for j in range(y, b, w.overhang[1]) {
                for k in range(z, c, w.overhang[2]) {
                    credit = credit.checked_sub(1).ok_or(Error::Capacity)?;
                    let mut p = [i, j, k];
                    for v in &mut p {
                        *v = v.checked_mul(16).ok_or(Error::Coordinate)?;
                    }
                    w.cell(Cell(0, p))?;
                }
            }
        }
        Ok(1)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn inspect(tile: usize, x: i32, y: i32, z: i32) -> i32 {
    run(|s| {
        let cell = s.cell(tile, x, y, z)?;
        let w = s.world()?;
        let id = w.cell(cell)?;
        let values = [
            w.light(cell)?,
            w.links(cell, Network::Openings)?,
            w.links(cell, Network::Navigation)?,
        ];
        s.output[..3].copy_from_slice(&values.map(f64::from));
        Ok(id as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn cell_box(tile: usize, x: i32, y: i32, z: i32, index: usize) -> i32 {
    run(|s| {
        let cell = s.cell(tile, x, y, z)?;
        let Some(b) = s.world()?.cell_box(cell, index)? else {
            return Ok(0);
        };
        s.output[..3].copy_from_slice(&b.min);
        s.output[3..6].copy_from_slice(&b.max);
        Ok(1)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn trace(
    ray: bool,
    x: f64,
    y: f64,
    z: f64,
    a: f64,
    b: f64,
    c: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    mask: u32,
) -> i32 {
    run(|s| {
        let w = s.world()?;
        let v = [dx, dy, dz];
        let min = [x, y, z];
        let Some(hit) = (if ray {
            w.ray(min, v, mask)?
        } else {
            w.sweep(
                Bounds {
                    min,
                    max: [a, b, c],
                },
                v,
                mask,
            )?
        }) else {
            return Ok(0);
        };
        s.output_cell(hit.cell)?;
        s.output[4] = hit.time;
        s.output[5..8].copy_from_slice(&hit.normal.map(f64::from));
        Ok(hit.material as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn route(
    tile: usize,
    x: i32,
    y: i32,
    z: i32,
    end: usize,
    a: i32,
    b: i32,
    c: i32,
    openings: bool,
) -> i32 {
    run(|s| {
        let from = s.cell(tile, x, y, z)?;
        let to = s.cell(end, a, b, c)?;
        let network = if openings {
            Network::Openings
        } else {
            Network::Navigation
        };
        let w = s.world.as_ref().ok_or(Error::Unavailable)?;
        Ok(w.route(from, to, network, &mut s.seen, &mut s.visits)?
            .map_or(0, |i| i + 1))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn visit(index: usize) -> i32 {
    run(|s| {
        let v = *s.visits.get(index).ok_or(Error::Coordinate)?;
        s.output_cell(v.cell)?;
        Ok(v.parent.map_or(0, |i| i + 1))
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn save(index: usize) -> i32 {
    run(|s| {
        let w = s.world()?;
        let count = w.delta().len();
        let cut = w.cut();
        let row = w.changes().get(index).copied();
        if let Some(row) = row {
            let ids = [row.before, row.after];
            s.output_cell(row.cell)?;
            s.output[4..6].copy_from_slice(&ids.map(|n| n as f64));
        }
        s.output[6] = cut as f64;
        Ok(count)
    })
}
