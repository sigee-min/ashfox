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
pub enum Demand {
    Absent,
    /// Grid opacity only. No simulation cells, baked light or geometry.
    Sky,
    Simulation,
    Halo,
    Draw,
}

fn column([x, y, z]: [i32; 3]) -> [i32; 3] {
    [x, z, y]
}

/// Whole blockers in X/Z column order and sparse (column * 16 + row, state)
/// entries for cells whose openings depend on the placement's orientation.
pub struct SkyMask(
    #[cfg(feature = "projection")] pub(crate) [u32; 256],
    #[cfg(feature = "projection")] pub(crate) alloc::boxed::Box<[(u16, u16)]>,
);

/// Draw and edit origins indexed in signed world brick coordinates, X/Z/Y.
/// Multiple exposed surfaces may share a horizontal column.
#[derive(Default)]
pub struct SkyFootprint(pub(crate) BTreeSet<[i32; 3]>);

pub struct TerrainPlan {
    pub sky: SkyFootprint,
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
    let mut demand = PinPlan::pages(rows, eyes, |_| Ok(false))?;
    let replay = rows[real..]
        .iter()
        .zip(&demand[real..])
        .filter(|(_, d)| **d >= Demand::Halo)
        .map(|(r, _)| r.key)
        .collect();
    demand.truncate(real);
    let mut plan = TerrainPlan {
        sky: SkyFootprint::default(),
        baked: demand,
        replay,
    };

    let edits: BTreeSet<_> = rows
        .iter()
        .zip(&plan.baked)
        .filter(|(r, d)| r.edited && **d >= Demand::Halo)
        .map(|(r, _)| r.key)
        .chain(plan.replay.iter().copied())
        .flat_map(|[x, _, z]| PinPlan::columns([x, z], 1))
        .collect();
    for (r, d) in rows.iter().zip(&plan.baked) {
        if *d == Demand::Draw || *d == Demand::Halo && edits.contains(&[r.key[0], r.key[2]]) {
            plan.sky.0.insert(column(r.key));
        }
    }
    plan.sky.0.extend(plan.replay.iter().copied().map(column));
    Ok(plan)
}

impl PinPlan {
    // A projection requests signed brick columns inside the same pin cover.
    // Resolve simulation, sky and draw into a single demand before any reads.
    fn pages(
        rows: &[Coverage],
        eyes: &[[i32; 3]],
        needs_mask: impl Fn([i32; 3]) -> Result<bool, Error>,
    ) -> Result<Vec<Demand>, Error> {
        let mut directory = BTreeMap::new();
        for (i, r) in rows.iter().enumerate() {
            if r.key.iter().any(|v| v.checked_mul(16).is_none())
                || directory.insert(column(r.key), i).is_some()
            {
                return Err(Error::Invalid);
            }
        }
        let mut demand = vec![Demand::Absent; rows.len()];
        let mut sky = vec![false; rows.len()];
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
            halo(&directory, &mut demand, &mut stop, &mut sky, r.key, 1);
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
            halo(&directory, &mut demand, &mut stop, &mut sky, key, 2);
        }
        for (row, level) in rows.iter().zip(&mut demand) {
            if *level >= Demand::Halo {
                continue;
            }
            if needs_mask(row.key)? {
                // An edit replays onto an instance grid. A pin already needs that
                // grid for simulation, so make it available to the projection too.
                *level = if row.edited || row.pinned {
                    Demand::Halo
                } else {
                    Demand::Sky
                };
            } else if row.pinned {
                *level = Demand::Simulation;
            }
        }
        Ok(demand)
    }
}
fn halo(
    directory: &BTreeMap<[i32; 3], usize>,
    demand: &mut [Demand],
    stop: &mut [bool],
    sky: &mut [bool],
    [x, y, z]: [i32; 3],
    radius: i32,
) {
    for [a, b] in PinPlan::columns([x, z], radius) {
        // A clear endpoint tests every higher page, even beyond an air gap.
        // Each traversal stops where an earlier traversal finished the column.
        for (_, &j) in directory.range([a, b, y + 1]..=[a, b, i32::MAX]) {
            if core::mem::replace(&mut sky[j], true) {
                break;
            }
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

/// Direct sky can cross an arbitrary air gap. A local edit needs the columns
/// around it, including one page for the flood and one for lattice samples.
pub fn structure_demand(
    rows: &[Coverage],
    eyes: &[[i32; 3]],
    sky: &SkyFootprint,
    placement: crate::Placement,
    size: [i32; 3],
) -> Result<Vec<Demand>, Error> {
    if size.iter().any(|&n| n <= 0) {
        return Err(Error::Coordinate);
    }
    #[cfg(not(feature = "projection"))]
    let needs_mask = {
        let _ = (sky, placement);
        |_| Ok(false)
    };
    #[cfg(feature = "projection")]
    let needs_mask = |key| sky.intersects(placement, key, size);
    let mut plan = PinPlan::pages(rows, eyes, needs_mask)?;
    let mut columns = BTreeSet::new();
    for (r, demand) in rows.iter().zip(&plan) {
        if !(r.reachable || r.edited && *demand >= Demand::Halo) {
            continue;
        }
        let [x, _, z] = r.key;
        columns.extend(PinPlan::columns([x, z], 2));
    }
    for (r, demand) in rows.iter().zip(&mut plan) {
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
    // Expand signed interests at the caller's resolution. Only directory
    // hits are retained, and a data halo never becomes a draw interest.
    fn columns([x, z]: RegionId, radius: i32) -> impl Iterator<Item = RegionId> {
        let span = move |n: i32| n.saturating_sub(radius)..=n.saturating_add(radius);
        span(x).flat_map(move |a| span(z).map(move |b| [a, b]))
    }

    pub fn grid_bytes(bricks: usize, masks: usize) -> usize {
        bricks
            .saturating_mul(size_of::<[u16; crate::CELLS]>())
            .saturating_add(masks.saturating_mul(size_of::<SkyMask>()))
    }

    /// Charge verified packs, decoded grids and the regional decoder's section reservation.
    pub fn charge(sections: u64, bricks: usize, packs: u64) -> u64 {
        sections
            .saturating_mul(4)
            .saturating_add(Self::grid_bytes(bricks, 0) as u64)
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
            plan.retained
                .extend(Self::columns(at, 1).filter(|key| directory.contains_key(key)));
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
