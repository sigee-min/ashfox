//! How residents and animals walk and fly and how a way is found (`spec/regionalMovement.ts`).
//!
//! A walk is a closed loop from the placement of an actor, so where it stands follows from its id,
//! the ground around its home and the time alone. Positions are blocks in X and Z and half-block
//! ticks in Y. Neighbours are taken in the order +X, +Z, -X, -Z.

use super::RegionalFlight;
use std::f64::consts::TAU;

/// Blocks around its home that an actor walks in.
pub const REGIONAL_WALK_RADIUS: i64 = 8;
const STOPS: u32 = 3;
use ashfox_spatial::{RegionalCell, RegionalGroundFn, flood};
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
