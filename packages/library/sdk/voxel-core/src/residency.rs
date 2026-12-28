use crate::{Cell, Error, transaction::adjacent};
use alloc::{collections::BTreeMap, vec, vec::Vec};

/// The index certifies solid interiors. Requests include draw coverage and
/// independent interaction/physics reach. Output follows directory order.
#[derive(Clone, Copy)]
pub struct Coverage {
    pub key: [i32; 3],
    pub solid: bool,
    pub edited: bool,
    pub visible: bool,
    pub reachable: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Demand {
    Absent,
    Halo,
    Draw,
}

pub fn terrain_demand(rows: &[Coverage], eye: [i32; 3]) -> Result<Vec<Demand>, Error> {
    let mut directory = BTreeMap::new();
    for (i, r) in rows.iter().enumerate() {
        if r.key.iter().any(|v| v.checked_mul(16).is_none()) || directory.insert(r.key, i).is_some()
        {
            return Err(Error::Invalid);
        }
    }
    let mut demand = vec![Demand::Absent; rows.len()];
    for (i, r) in rows.iter().enumerate() {
        if !r.reachable && !r.visible {
            continue;
        }
        let mut surface = !r.solid || r.edited || r.reachable;
        for d in 0..6 {
            let n = adjacent(Cell(0, r.key), d)?.1;
            let a = d / 2;
            // A back-facing external wall cannot be seen from inside the extent.
            surface |= directory.get(&n).map_or_else(
                || {
                    if d % 2 == 0 {
                        eye[a] < r.key[a]
                    } else {
                        eye[a] > r.key[a]
                    }
                },
                |&j| !rows[j].solid || rows[j].edited,
            );
        }
        if !surface {
            continue;
        }
        demand[i] = Demand::Draw;
        halo(&directory, &mut demand, r.key, 1);
    }
    // An edited halo is a live light source. Replay can dirty a neighbour,
    // whose lattice in turn samples the next page. Never seed it from the bake.
    for (i, r) in rows.iter().enumerate() {
        if r.edited && demand[i] != Demand::Absent {
            halo(&directory, &mut demand, r.key, 2);
        }
    }
    Ok(demand)
}
fn halo(
    directory: &BTreeMap<[i32; 3], usize>,
    demand: &mut [Demand],
    [x, y, z]: [i32; 3],
    radius: i32,
) {
    for dx in -radius..=radius {
        for dz in -radius..=radius {
            for dy in -radius..=radius {
                if let Some(&j) = directory.get(&[x + dx, y + dy, z + dz]) {
                    demand[j] = demand[j].max(Demand::Halo);
                }
            }
        }
    }
}
