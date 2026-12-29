//! How residents and animals walk and fly and how a way is found (`spec/regionalMovement.ts`).
//!
//! A walk is a closed loop from the placement of an actor, so where it stands follows from its id,
//! the ground around its home and the time alone. Positions are blocks in X and Z and half-block
//! ticks in Y. Neighbours are taken in the order +X, +Z, -X, -Z.

use super::index::RegionalFlight;
use std::collections::HashMap;
use std::f64::consts::TAU;

/// Blocks around its home that an actor walks in.
pub const REGIONAL_WALK_RADIUS: i64 = 8;
const STOPS: u32 = 3;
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

struct Flood {
    order: Vec<RegionalCell>,
    from: HashMap<RegionalCell, Option<RegionalCell>>,
    cut: bool,
}

impl Flood {
    fn way_to(&self, end: RegionalCell) -> Option<Vec<RegionalCell>> {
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
fn flood(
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

/// FNV-1a over the UTF-8 bytes.
fn hash(text: &str) -> u32 {
    text.bytes().fold(0x811c_9dc5, |h, byte| {
        (h ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    })
}

/// The legs of the loop an actor walks from `home`, in blocks, or `None` while ground within its
/// radius is unloaded or its home is no place to stand.
pub fn plan_regional_walk(
    ground: impl RegionalGroundFn,
    id: &str,
    home: [f64; 2],
) -> Option<Vec<Vec<RegionalCell>>> {
    let (hx, hz) = (home[0].floor() as i64, home[1].floor() as i64);
    let radius = REGIONAL_WALK_RADIUS;
    let within = |x: i64, z: i64| (x - hx).pow(2) + (z - hz).pow(2) <= radius.pow(2);
    for dz in -radius..=radius {
        for dx in -radius..=radius {
            if within(hx + dx, hz + dz) {
                ground(hx + dx, hz + dz)?;
            }
        }
    }
    let start = (hx, hz, ground(hx, hz)??);
    let reachable = flood(
        &ground,
        start,
        within,
        None,
        |_, _| Vec::new(),
        |_, _| Some(true),
    )
    .order;
    let places =
        (0..STOPS).map(|at| reachable[hash(&format!("{id}/{at}")) as usize % reachable.len()]);
    let mut legs = Vec::new();
    let mut here = start;
    for next in places.chain([start]) {
        // A step down may not lead back up, so a place without a way from here is passed over.
        let goal = next;
        if let Some(way) = flood(
            &ground,
            here,
            within,
            Some(goal),
            |_, _| Vec::new(),
            |_, _| Some(true),
        )
        .way_to(goal)
        {
            legs.push(way);
            here = next;
        }
    }
    Some(legs)
}

/// Where an actor stands and what it does.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionalPose {
    /// Blocks along X.
    pub x: f64,
    /// Blocks along Z.
    pub z: f64,
    /// Height in ticks.
    pub tick: f64,
    /// Quarter turn it faces: 0 is +Z, 1 is +X.
    pub turn: u8,
    /// Whether it walks or stays.
    pub walking: bool,
}

/// Where the actor stands `seconds` into the simulation, walking `speed` blocks a second and
/// staying `dwell` seconds at each place.
pub fn regional_pose_at(
    legs: &[Vec<RegionalCell>],
    speed: f64,
    dwell: f64,
    seconds: f64,
) -> Option<RegionalPose> {
    let span = |leg: &Vec<RegionalCell>| {
        let walk = if speed > 0.0 {
            (leg.len() as f64 - 1.0) / speed
        } else {
            0.0
        };
        walk + dwell
    };
    let period: f64 = legs.iter().map(span).sum();
    let mut left = if period > 0.0 { seconds % period } else { 0.0 };
    let mut at = 0;
    while at + 1 < legs.len() && left >= span(&legs[at]) {
        left -= span(&legs[at]);
        at += 1;
    }
    let leg = legs.get(at)?;
    let along = (left * speed.max(0.0)).min(leg.len() as f64 - 1.0);
    let step = (along.floor() as usize).min(leg.len().saturating_sub(2));
    let from = *leg.get(step)?;
    let to = leg.get(step + 1).copied().unwrap_or(from);
    let t = (along - step as f64).max(0.0);
    let (dx, dz) = (to.0 - from.0, to.1 - from.1);
    let turn = match () {
        () if leg.len() < 2 || dz > 0 => 0,
        () if dx > 0 => 1,
        () if dz < 0 => 2,
        () => 3,
    };
    Some(RegionalPose {
        x: from.0 as f64 + 0.5 + dx as f64 * t,
        z: from.1 as f64 + 0.5 + dz as f64 * t,
        tick: f64::from(from.2) + f64::from(to.2 - from.2) * t,
        turn,
        walking: along < leg.len() as f64 - 1.0,
    })
}

/// The share in `[0, 1)` that sets one moving thing apart from the next: from its id and a salt,
/// over the UTF-16 units of the id, as every host takes it.
pub fn regional_life_share(id: &str, salt: i32) -> f64 {
    let start = 2_166_136_261_u32 ^ salt.cast_unsigned();
    let h = id.encode_utf16().fold(start, |h, unit| {
        (h ^ u32::from(unit)).wrapping_mul(16_777_619)
    });
    let h = (h ^ (h >> 15)).wrapping_mul(2_246_822_507);
    f64::from(h ^ (h >> 13)) / 4_294_967_296.0
}

/// Where a member of a flock is and what it does.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionalFlightPose {
    /// Metres along X, Y and Z of the world.
    pub at: [f64; 3],
    /// Turn about +Y from +Z, in radians.
    pub yaw: f64,
    /// Whether it beats its wings or glides.
    pub flapping: bool,
}

/// Where `member` of a flock wheels `seconds` into the simulation, at `speed` metres a second
/// round home inside the envelope that the flight declares.
pub fn regional_flight_at(
    flight: &RegionalFlight,
    member: u32,
    speed: f64,
    block_meters: f64,
    seconds: f64,
) -> RegionalFlightPose {
    let share = regional_life_share(&flight.id, member.cast_signed() * 3);
    let radius = flight.radius * block_meters * (0.55 + 0.45 * share);
    let way = if regional_life_share(&flight.id, -1) < 0.5 {
        -1.0
    } else {
        1.0
    };
    let angle = share * TAU + (seconds * way * speed) / radius.max(1.0);
    let wave = (share * TAU + seconds * 0.5).sin();
    RegionalFlightPose {
        at: [
            flight.home.x * block_meters + angle.cos() * radius,
            (flight.altitude + wave * flight.extent.down) * 0.5 * block_meters,
            flight.home.z * block_meters + angle.sin() * radius,
        ],
        yaw: (-angle.sin() * way).atan2(angle.cos() * way),
        flapping: wave > 0.0,
    }
}
