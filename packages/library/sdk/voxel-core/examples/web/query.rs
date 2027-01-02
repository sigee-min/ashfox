use super::*;

#[unsafe(no_mangle)]
pub extern "C" fn rain_top(x: f64, y: f64, z: f64, exterior: u64) -> f64 {
    STATE.with_borrow(|s| {
        s.world()
            .and_then(|w| w.rain_top([x, y, z], |id| id != exterior && !s.lost.contains(&id)))
            .unwrap_or(f64::INFINITY)
    })
}

// Only projection overrides travel. The simulation already owns the immutable
// layer data, and sparse pages can have different ordinals after a coalesced cut.
#[unsafe(no_mangle)]
pub extern "C" fn field_page(slot: usize) -> i32 {
    run(|s| {
        let Some(&i) = s.field_changes.get(slot) else {
            return Ok(0);
        };
        let p = s.projection.as_ref().ok_or(Error::Unavailable)?;
        let Cell(id, [x, y, z]) = p.environment_page(i, &mut s.field_data)?;
        s.output[..6].copy_from_slice(&[
            id as u32 as f64,
            (id >> 32) as f64,
            x as f64,
            y as f64,
            z as f64,
            s.field_data.len() as f64,
        ]);
        Ok(s.field_data.as_ptr() as usize)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn clear_fields() {
    STATE.with_borrow_mut(|s| s.fields.clear());
}

#[unsafe(no_mangle)]
pub extern "C" fn field_target(lo: u32, hi: u32, x: i32, y: i32, z: i32, n: usize) -> i32 {
    run(|s| {
        let key = Cell(u64::from(lo) | (u64::from(hi) << 32), [x, y, z]);
        if n == 0 {
            s.fields.remove(&key);
            return Ok(0);
        }
        if (n != CELLS && n != 2 * CELLS)
            || s.fields.len() >= s.world()?.tile_count() && !s.fields.contains_key(&key)
        {
            return Err(Error::Capacity);
        }
        let values = s.fields.entry(key).or_default();
        values.resize(n, 0);
        Ok(values.as_mut_ptr() as usize)
    })
}

// -1 is a verified empty cell. -2 means the reader cannot answer.
#[unsafe(no_mangle)]
pub extern "C" fn environment_light(x: i32, y: i32, z: i32) -> i32 {
    STATE.with_borrow(|s| {
        let Ok(world) = s.world() else { return -2 };
        world
            .directory_light(
                [x, y, z],
                |id| !s.lost.contains(&id),
                |i, j| {
                    let t = world.tile(i)?;
                    s.fields.get(&Cell(t.placement.id, t.key))?.get(j).copied()
                },
            )
            .map_or(-2, |light| {
                light.map_or(-1, |pair| i32::from(u16::from_le_bytes(pair)))
            })
    })
}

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
pub extern "C" fn known(
    pin: usize,
    x: f64,
    y: f64,
    z: f64,
    a: f64,
    b: f64,
    c: f64,
    dx: f64,
    dy: f64,
    dz: f64,
    movement: bool,
    stop: f64,
) -> f64 {
    STATE.with_borrow(|s| {
        let Some(world) = (if pin == 0 {
            s.world.as_ref()
        } else {
            s.pins.get(&pin)
        }) else {
            return 0.;
        };
        let mut path = Traversal::new(stop, movement, s.visits.len());
        let d = [dx, dy, dz];
        let bounds = Bounds {
            min: [x, y, z],
            max: [a, b, c],
        }
        .initial(d);
        if path.terrain(world, bounds, d).is_err() {
            0.
        } else {
            path.unknown()
        }
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn inspect(tile: usize, x: i32, y: i32, z: i32) -> i32 {
    run(|s| {
        let cell = s.cell(tile, x, y, z)?;
        // The links below ask for the cells beside it, which a cover need not hold.
        let light = s
            .projection
            .as_ref()
            .and_then(|v| v.model_light(cell).ok())
            .unwrap_or_default();
        s.output[4] = f64::from(light);
        let w = s.world()?;
        let id = w.cell(cell)?;
        let values = [
            s.projection
                .as_ref()
                .and_then(|v| v.light(cell).ok())
                .unwrap_or_default(),
            w.links(cell, Network::Openings)?,
            w.links(cell, Network::Navigation)?,
        ];
        let state = w.value(id)?.state;
        s.output[3] = f64::from(state);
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
pub extern "C" fn attachment(id: u64, present: bool) {
    STATE.with_borrow_mut(|s| {
        if present {
            s.lost.remove(&id);
        } else {
            s.lost.insert(id);
        }
    });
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
        let Some(hit) = w.cast(min, (!ray).then_some([a, b, c]), v, mask, |id| {
            !s.lost.contains(&id)
        })?
        else {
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
pub extern "C" fn save(index: usize, diff: bool) -> i32 {
    run(|s| {
        let w = s.world()?;
        let cut = w.cut();
        let (count, row) = if diff {
            let rows = &s.diff.as_ref().ok_or(Error::Stale)?.cells;
            (rows.len(), rows.get(index).copied())
        } else {
            (w.change_count(), w.change(index).copied())
        };
        if let Some(row) = row {
            let value = w.value(row.after)?;
            let ids = [if diff { w.base(row.cell)? } else { row.before }, row.after];
            let bits = value.packed()?;
            s.output[7] = value.block_id as f64;
            s.output[8] = bits as f64;
            s.output_cell(row.cell)?;
            s.output[4..6].copy_from_slice(&ids.map(|n| n as f64));
        }
        s.output[6] = cut as f64;
        Ok(count)
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn room_view(tile: usize, x: f64, y: f64, z: f64) -> bool {
    STATE.with_borrow_mut(|s| {
        s.view = s
            .world
            .as_ref()
            .and_then(|w| w.room_view(s.cell(tile, 0, 0, 0).ok()?.0, [x, y, z]));
        s.view.is_some()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn in_view(x: f64, y: f64, z: f64, a: f64, b: f64, c: f64) -> bool {
    STATE.with_borrow(|s| {
        s.view.as_ref().is_none_or(|view| {
            view.intersects(Bounds {
                min: [x, y, z],
                max: [a, b, c],
            })
        })
    })
}
