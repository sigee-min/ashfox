use crate::{Cell, Error, transaction::adjacent};
use alloc::{
    collections::{BTreeMap, BTreeSet},
    vec,
    vec::Vec,
};

/// The index certifies solid interiors. Requests include draw coverage and
/// independent interaction/physics reach. Output follows directory order.
#[derive(Clone, Copy)]
pub struct Coverage {
    pub key: [i32; 3],
    pub solid: bool,
    pub edited: bool,
    pub visible: bool,
    pub reachable: bool,
    pub pinned: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u8)]
pub enum Demand {
    Absent,
    Simulation,
    Halo,
    Draw,
}

fn column([x, y, z]: [i32; 3]) -> [i32; 3] {
    [x, z, y]
}

pub struct TerrainPlan {
    pub baked: Vec<Demand>,
    pub replay: BTreeSet<[i32; 3]>,
}

/// Insertions follow authenticated directory rows. They need neighbours during
/// replay but can never name a grid or light range in the base product.
pub fn terrain_demand(
    rows: &[Coverage],
    real: usize,
    eyes: &[[i32; 3]],
) -> Result<TerrainPlan, Error> {
    if real > rows.len() || rows[real..].iter().any(|r| !r.edited) {
        return Err(Error::Invalid);
    }
    let mut directory = BTreeMap::new();
    for (i, r) in rows.iter().enumerate() {
        if r.key.iter().any(|v| v.checked_mul(16).is_none())
            || directory.insert(column(r.key), i).is_some()
        {
            return Err(Error::Invalid);
        }
    }
    let mut demand = vec![Demand::Absent; rows.len()];
    let mut stop: Vec<_> = rows.iter().map(|r| r.solid && !r.edited).collect();
    for (i, r) in rows.iter().enumerate() {
        // The nearest potential support below a spawn or fall can be many
        // empty bricks away. No intermediate air keys enter the cover.
        let [x, y, z] = r.key;
        let support = eyes.iter().any(|eye| {
            x.abs_diff(eye[0]) <= 1
                && z.abs_diff(eye[2]) <= 1
                && y <= eye[1]
                && directory
                    .range([x, z, y]..=[x, z, eye[1]])
                    .next_back()
                    .is_some_and(|(_, j)| *j == i)
        });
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
                    eyes.iter().any(|eye| {
                        if d % 2 == 0 {
                            eye[a] < r.key[a]
                        } else {
                            eye[a] > r.key[a]
                        }
                    })
                },
                |&j| !rows[j].solid || rows[j].edited,
            );
        }
        if !surface {
            continue;
        }
        demand[i] = Demand::Draw;
        halo(&directory, &mut demand, &mut stop, r.key, 1);
    }
    // A falling body can request several contacts in one sweep. Keep the
    // depth of its brick column queryable without drawing buried interiors.
    for eye in eyes {
        for (_, &i) in directory.range([eye[0], eye[2], i32::MIN]..=column(*eye)) {
            demand[i] = demand[i].max(Demand::Halo);
        }
    }
    // An edited halo is a live light source. Replay can dirty a neighbour,
    // whose lattice in turn samples the next page. Never seed it from the bake.
    let edits: Vec<_> = rows
        .iter()
        .zip(&demand)
        .filter(|(r, d)| r.edited && **d != Demand::Absent)
        .map(|(r, _)| r.key)
        .collect();
    for key in edits {
        halo(&directory, &mut demand, &mut stop, key, 2);
    }
    // Draw halos win over physics. Simulation never seeds a projection.
    for (row, level) in rows.iter().zip(&mut demand) {
        if row.pinned {
            *level = (*level).max(Demand::Simulation);
        }
    }
    let replay = rows[real..]
        .iter()
        .zip(&demand[real..])
        .filter(|(_, d)| **d >= Demand::Halo)
        .map(|(r, _)| r.key)
        .collect();
    demand.truncate(real);
    Ok(TerrainPlan {
        baked: demand,
        replay,
    })
}
fn halo(
    directory: &BTreeMap<[i32; 3], usize>,
    demand: &mut [Demand],
    stop: &mut [bool],
    [x, y, z]: [i32; 3],
    radius: i32,
) {
    for dx in -radius..=radius {
        for dz in -radius..=radius {
            let (a, b) = (x + dx, z + dz);
            // Direct sky is baked into the next page. Reflected ground can
            // pass through partial pages until an intact solid stops every
            // column. Mark completed descents so each page is visited once.
            if let Some((_, &j)) = directory.range([a, b, y + 1]..=[a, b, i32::MAX]).next() {
                demand[j] = demand[j].max(Demand::Halo);
            }
            for (_, &j) in directory.range([a, b, i32::MIN]..[a, b, y]).rev() {
                demand[j] = demand[j].max(Demand::Halo);
                if core::mem::replace(&mut stop[j], true) {
                    break;
                }
            }
            for dy in -radius..=radius {
                if let Some(&j) = directory.get(&[a, b, y + dy]) {
                    demand[j] = demand[j].max(Demand::Halo);
                }
            }
        }
    }
}

/// Direct sky can cross an arbitrary air gap. A local edit needs the columns
/// around it, including one page for the flood and one for lattice samples.
pub fn structure_demand(rows: &[Coverage], eyes: &[[i32; 3]]) -> Result<TerrainPlan, Error> {
    let mut plan = terrain_demand(rows, rows.len(), eyes)?;
    let mut columns = BTreeSet::new();
    for (r, demand) in rows.iter().zip(&plan.baked) {
        if !(r.reachable || r.edited && *demand >= Demand::Halo) {
            continue;
        }
        let [x, _, z] = r.key;
        for a in x - 2..=x + 2 {
            for b in z - 2..=z + 2 {
                columns.insert([a, b]);
            }
        }
    }
    for (r, demand) in rows.iter().zip(&mut plan.baked) {
        if columns.contains(&[r.key[0], r.key[2]]) {
            *demand = (*demand).max(Demand::Halo);
        }
    }
    Ok(plan)
}

/// Signed, level-zero regional identity, in absolute tile coordinates.
pub type RegionId = [i32; 2];

/// A candidate is independent of its caller. Old and new leaves coexist until publication.
#[derive(Clone, Default, PartialEq, Eq)]
pub struct PinPlan {
    pub requested: BTreeSet<RegionId>,
    pub retained: BTreeSet<RegionId>,
    pub bytes: u64,
    pub concurrency: usize,
}

impl PinPlan {
    /// Charge verified packs, decoded grids and the regional decoder's section reservation.
    pub fn charge(sections: u64, bricks: usize, packs: u64) -> u64 {
        sections
            .saturating_mul(4)
            .saturating_add((bricks as u64).saturating_mul(size_of::<[u16; crate::CELLS]>() as u64))
            .saturating_add(packs)
    }

    /// Each row is an authenticated leaf and its resident payload cost.
    /// The one-leaf margin covers cross-boundary collision and placement data.
    pub fn union(
        directory: &BTreeMap<RegionId, u64>,
        interests: impl IntoIterator<Item = RegionId>,
        previous: &BTreeSet<RegionId>,
        bytes: u64,
        concurrency: usize,
    ) -> Result<Self, Error> {
        let mut plan = Self::default();
        for at in interests {
            if !directory.contains_key(&at) {
                return Err(Error::Unavailable);
            }
            if !plan.requested.insert(at) {
                continue;
            }
            let [x, z] = at;
            for i in x.saturating_sub(1)..=x.saturating_add(1) {
                for j in z.saturating_sub(1)..=z.saturating_add(1) {
                    if directory.contains_key(&[i, j]) {
                        plan.retained.insert([i, j]);
                    }
                }
            }
        }
        for id in plan.retained.union(previous) {
            plan.bytes = plan
                .bytes
                .checked_add(*directory.get(id).ok_or(Error::Unavailable)?)
                .ok_or(Error::Capacity)?;
        }
        plan.concurrency = concurrency.min(plan.retained.difference(previous).count());
        if plan.bytes > bytes
            || (concurrency == 0 && plan.retained.difference(previous).next().is_some())
        {
            return Err(Error::Capacity);
        }
        Ok(plan)
    }
}
