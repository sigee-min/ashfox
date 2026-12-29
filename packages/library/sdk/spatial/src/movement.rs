//! Bounded path search over host-supplied ground and crossings.
use std::collections::HashMap;
const CLIMB_TICKS: i32 = 2;
const SEARCH_CELLS: usize = 65_536;
const STEPS: [(i64, i64); 4] = [(1, 0), (0, 1), (-1, 0), (0, -1)];

/// A column and the tick of its ground.
pub type RegionalCell = (i64, i64, i32);

/// The tick of walkable ground in a column: `Some(None)` where nobody stands, as everywhere outside
/// the world, `None` where a tile of the world is not loaded.
pub trait RegionalGroundFn: Fn(i64, i64) -> Option<Option<i32>> {}
impl<T: Fn(i64, i64) -> Option<Option<i32>>> RegionalGroundFn for T {}

/// The answer to a search, written as every host writes it: a `status` and the `cells` found.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(tag = "status", content = "cells", rename_all = "kebab-case")]
pub enum RegionalWay {
    /// The cells walked, from start to end.
    Found(Vec<RegionalCell>),
    /// There is no way.
    NoPath,
    /// The loaded ground or the bound of the search does not tell.
    Unavailable,
}

/// Cells reached in deterministic search order.
pub struct Flood {
    pub order: Vec<RegionalCell>,
    from: HashMap<RegionalCell, Option<RegionalCell>>,
    cut: bool,
}

impl Flood {
    pub fn way_to(&self, end: RegionalCell) -> Option<Vec<RegionalCell>> {
        self.from.get(&end)?;
        let mut way = vec![end];
        while let Some(Some(before)) = way.last().and_then(|c| self.from.get(c)) {
            way.push(*before);
        }
        way.reverse();
        Some(way)
    }
}

/// Breadth first from `start`, over the cells `within` allows, until `goal` is reached.
pub fn flood(
    ground: &impl RegionalGroundFn,
    start: RegionalCell,
    within: impl Fn(i64, i64) -> bool,
    goal: Option<RegionalCell>,
    floors: impl Fn(i64, i64) -> Vec<i32>,
    cross: impl Fn(RegionalCell, RegionalCell) -> Option<bool>,
) -> Flood {
    let mut order = vec![start];
    let mut from = HashMap::from([(start, None)]);
    let mut unloaded = false;
    let mut at = 0;
    while at < order.len() && order.len() < SEARCH_CELLS {
        let cell = order[at];
        if goal == Some(cell) {
            break;
        }
        for (dx, dz) in STEPS {
            let (x, z) = (cell.0 + dx, cell.1 + dz);
            if !within(x, z) {
                continue;
            }
            let Some(road) = ground(x, z) else {
                unloaded = true;
                continue;
            };
            for tick in road.into_iter().chain(floors(x, z)) {
                let next = (x, z, tick);
                if order.len() < SEARCH_CELLS
                    && tick.abs_diff(cell.2) <= CLIMB_TICKS as u32
                    && let std::collections::hash_map::Entry::Vacant(entry) = from.entry(next)
                {
                    match cross(cell, next) {
                        None => unloaded = true,
                        Some(false) => (),
                        Some(true) => {
                            entry.insert(Some(cell));
                            order.push(next);
                        }
                    }
                }
            }
        }
        at += 1;
    }
    let cut = unloaded || order.len() >= SEARCH_CELLS;
    Flood { order, from, cut }
}

/// The shortest way between two columns.
pub fn find_regional_way(
    ground: impl RegionalGroundFn,
    from: ([i64; 2], Option<i32>),
    to: ([i64; 2], Option<i32>),
    floors: impl Fn(i64, i64) -> Vec<i32>,
    cross: impl Fn(RegionalCell, RegionalCell) -> Option<bool>,
) -> RegionalWay {
    let resolve = |([x, z], reference): ([i64; 2], Option<i32>)| {
        let road = ground(x, z)?;
        Some(
            match reference {
                Some(y) if road != Some(y) => floors(x, z).contains(&y).then_some(y),
                _ => road,
            }
            .map(|y| (x, z, y)),
        )
    };
    let (Some(start), Some(goal)) = (resolve(from), resolve(to)) else {
        return RegionalWay::Unavailable;
    };
    let (Some(start), Some(goal)) = (start, goal) else {
        return RegionalWay::NoPath;
    };
    let found = flood(&ground, start, |_, _| true, Some(goal), floors, cross);
    match found.way_to(goal) {
        Some(cells) => RegionalWay::Found(cells),
        None if found.cut => RegionalWay::Unavailable,
        None => RegionalWay::NoPath,
    }
}
