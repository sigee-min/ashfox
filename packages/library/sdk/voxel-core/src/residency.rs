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

fn column([x, y, z]: [i32; 3]) -> [i32; 3] {
    [x, z, y]
}

pub fn terrain_demand(rows: &[Coverage], eye: [i32; 3]) -> Result<Vec<Demand>, Error> {
    let mut directory = BTreeMap::new();
    for (i, r) in rows.iter().enumerate() {
        if r.key.iter().any(|v| v.checked_mul(16).is_none())
            || directory.insert(column(r.key), i).is_some()
        {
            return Err(Error::Invalid);
        }
    }
    let mut demand = vec![Demand::Absent; rows.len()];
    for (i, r) in rows.iter().enumerate() {
        // The nearest potential support below a spawn or fall can be many
        // empty bricks away. No intermediate air keys enter the cover.
        let [x, y, z] = r.key;
        let support = x.abs_diff(eye[0]) <= 1
            && z.abs_diff(eye[2]) <= 1
            && y <= eye[1]
            && directory
                .range([x, z, y]..=[x, z, eye[1]])
                .next_back()
                .is_some_and(|(_, j)| *j == i);
        if !support && !r.reachable && !r.visible {
            continue;
        }
        let mut surface = support || !r.solid || r.edited || r.reachable;
        for d in 0..6 {
            let n = adjacent(Cell(0, r.key), d)?.1;
            let a = d / 2;
            // A back-facing external wall cannot be seen from inside the extent.
            surface |= directory.get(&column(n)).map_or_else(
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
            let (a, b) = (x + dx, z + dz);
            // Corner shading reads direct sky above and reflected ground
            // below, even when the closest occupied page is across a gap.
            for (_, &j) in directory
                .range([a, b, i32::MIN]..[a, b, y])
                .next_back()
                .into_iter()
                .chain(directory.range([a, b, y + 1]..=[a, b, i32::MAX]).next())
            {
                demand[j] = demand[j].max(Demand::Halo);
            }
            for dy in -radius..=radius {
                if let Some(&j) = directory.get(&[a, b, y + dy]) {
                    demand[j] = demand[j].max(Demand::Halo);
                }
            }
        }
    }
}
