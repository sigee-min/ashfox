use serde::Deserialize;
use std::collections::{HashMap, HashSet};

/// A box in blocks from the pivot.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalBox {
    /// Lowest corner.
    pub min: [f64; 3],
    /// Highest corner.
    pub max: [f64; 3],
}
/// A source local to the design or one occurrence of a furnishing.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalLightMember {
    /// Qualified within the building.
    pub id: String,
    /// Index in the local or mounted archetype.
    pub target: usize,
}
/// Resolved fixture appearance in the current pack.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LightAppearance {
    /// Module-scoped identity.
    #[serde(deserialize_with = "appearance_id")]
    pub id: String,
    /// Relative importance.
    #[serde(deserialize_with = "appearance_weight")]
    pub weight: f64,
    /// Eligible for a halo.
    pub halo: bool,
}

fn appearance_id<'de, D: serde::Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if id.is_empty() || id.trim() != id {
        return Err(serde::de::Error::custom("invalid appearance id"));
    }
    Ok(id)
}

fn appearance_weight<'de, D: serde::Deserializer<'de>>(d: D) -> Result<f64, D::Error> {
    let w = f64::deserialize(d)?;
    if !w.is_finite() || w <= 0. {
        return Err(serde::de::Error::custom("invalid appearance weight"));
    }
    Ok(w)
}
/// A lamp of a design. The light of a world is this moved by one placement.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalLight {
    /// Every source contributing power, including a singleton.
    pub members: Vec<RegionalLightMember>,
    /// Id inside the design.
    pub id: String,
    /// `building` or `poi`.
    pub source_kind: String,
    /// Kind of fitting.
    pub appearance: LightAppearance,
    /// Blocks from the pivot.
    pub position: [f64; 3],
    /// `#rrggbb`.
    pub color: String,
    /// Metres the light reaches.
    pub radius: f32,
    /// Candela.
    pub intensity: f32,
    /// Share of the intensity that wavers.
    #[serde(default)]
    pub flicker: f32,
    /// Whether it may cast shadows.
    #[serde(default)]
    pub shadow: Option<bool>,
    /// The stable room id of an indoor lamp.
    pub room: Option<String>,
    /// The room of an indoor lamp.
    #[serde(default)]
    pub enclosure: Option<RegionalBox>,
}
/// Metres from the box of a placement within which its interior is loaded.
pub const REGIONAL_INTERIOR_LOAD_METERS: f64 = 72.0;
/// Metres past that at which a loaded interior is still kept.
pub const REGIONAL_INTERIOR_HYSTERESIS_METERS: f64 = 16.0;

/// Half-open grid box in sixteenths of a block.
pub type Box16 = [i32; 6];

/// A boundary and the room whose surface it is.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomSurface {
    #[serde(rename = "box")]
    /// Cells owned by the surface.
    pub bounds: Box16,
    /// Room responsible for this surface.
    pub owner: String,
}
/// A horizontal boundary shared with a neighbor or facing outside.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomWall {
    #[serde(rename = "box")]
    /// Cells owned by the surface.
    pub bounds: Box16,
    /// Room across the wall or exterior.
    pub neighbor: String,
    /// Facing as seen from inside.
    pub side: String,
}
/// How the opening was made.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpeningKind {
    /// Doorway.
    Door,
    /// Open arch.
    Arch,
    /// Arcade bay.
    Arcade,
    /// Glazed opening.
    Window,
    /// Projecting window.
    BayWindow,
    /// Vertical slab cut.
    Stair,
}
/// Stair rectangles appear only on the lower side. Both rooms list the adjacency.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomOpeningRecord {
    /// Stable source identifier.
    pub id: String,
    /// Type of opening.
    pub kind: OpeningKind,
    /// Facing as seen from inside.
    pub side: String,
    /// Unit normal pointing out of the room.
    pub outward: [i32; 3],
    /// Measured aperture bounds.
    pub rect: Box16,
    /// Clear area in square sixteenths of a block.
    pub clear_area: u64,
    /// Fraction of the opening depth from the room mouth to the reveal boundary.
    pub reveal_split: f32,
    /// Destination room or exterior.
    pub beyond: String,
    /// Whether any clear area remains.
    pub transmits: bool,
    /// Opaque cells in the opening.
    pub blockers: Vec<Box16>,
    /// Empty volumes of partial stair cells at the destination floor.
    #[serde(default, deserialize_with = "stair_boxes")]
    pub recesses: Option<Vec<Box16>>,
    /// Solids of this flight, separate from the area-accounted slab blockers.
    #[serde(default, deserialize_with = "stair_boxes")]
    pub treads: Option<Vec<Box16>>,
}

fn stair_boxes<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Vec<Box16>>, D::Error> {
    Vec::deserialize(d).map(Some)
}
/// A switchable source named by the lamp it controls.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomEmitter {
    /// Stable source identifier.
    pub id: String,
    /// Grid point in sixteenths of a block.
    pub at: [i32; 3],
    /// Whether the source starts lit.
    pub default_on: bool,
}
/// One room in structure grid coordinates, before the placement turn.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StructureRoomRecord {
    /// Stable source identifier.
    pub id: String,
    /// Boundary material identity or an explicit outdoor volume.
    pub acoustic_space: String,
    /// Inner volume.
    pub clear: Box16,
    /// Floor bounds and ownership.
    pub slab: RoomSurface,
    /// Ceiling spans split by owner.
    pub ceiling: Vec<RoomSurface>,
    /// Wall spans split by neighbor.
    pub walls: Vec<RoomWall>,
    /// Apertures cut through boundaries.
    pub openings: Vec<RoomOpeningRecord>,
    /// Opaque runs inside the room.
    pub occluders: Vec<Box16>,
    /// Rooms sharing a wall or connected by stairs.
    pub adjacent: Vec<String>,
    /// Light switch bindings.
    pub emitters: Vec<RoomEmitter>,
}

fn valid_box(b: &Box16) -> bool {
    (0..3).all(|i| b[i] < b[i + 3])
}

fn direction(side: &str) -> Option<[i32; 3]> {
    match side {
        "north" => Some([0, 0, -1]),
        "south" => Some([0, 0, 1]),
        "west" => Some([-1, 0, 0]),
        "east" => Some([1, 0, 0]),
        "up" => Some([0, 1, 0]),
        _ => None,
    }
}

fn contains_footprint(a: Box16, b: Box16) -> bool {
    a[0] <= b[0] && a[2] <= b[2] && b[3] <= a[3] && b[5] <= a[5]
}

fn overlaps_box(a: &Box16, b: &Box16) -> bool {
    (0..3).all(|i| a[i] < b[i + 3] && a[i + 3] > b[i])
}

impl RoomOpeningRecord {
    fn valid_flight(
        &self,
        room: &StructureRoomRecord,
        upper: &StructureRoomRecord,
        seen: &mut Vec<Box16>,
    ) -> bool {
        let (Some(treads), Some(recesses)) = (&self.treads, &self.recesses) else {
            return false;
        };
        let rect = self.rect;
        if seen.len() + treads.len() + recesses.len() > 1024
            || !contains_footprint(room.slab.bounds, rect)
            || !contains_footprint(upper.slab.bounds, rect)
            || upper.slab.bounds[4] != rect[4]
            || upper.clear[1] != rect[4]
        {
            return false;
        }
        for (empty, group) in [(false, treads), (true, recesses)] {
            for &b in group {
                if !valid_box(&b)
                    || b.iter().any(|n| !(0..=96 * 16).contains(n))
                    || !contains_footprint(room.slab.bounds, b)
                    || b[1] < room.clear[1]
                    || b[4] > rect[4]
                    || (empty
                        && (b[1] < rect[1]
                            || !treads.iter().any(|&a| {
                                a[1] >= rect[1] && a[4] <= b[1] && contains_footprint(a, b)
                            })))
                    || (b[4] > rect[1] && !contains_footprint(upper.slab.bounds, b))
                    || (overlaps_box(&rect, &b)
                        && !self.blockers.iter().any(|&a| contains_footprint(a, b)))
                    || seen.iter().any(|a| overlaps_box(a, &b))
                {
                    return false;
                }
                seen.push(b);
            }
        }
        true
    }

    fn valid(
        &self,
        room: &StructureRoomRecord,
        rooms: &HashMap<&str, &StructureRoomRecord>,
        flight: &mut Vec<Box16>,
    ) -> bool {
        let [x, y, z, u, v, w] = self.rect.map(i128::from);
        let area = (u - x) * (v - y) * (w - z) / 16;
        let stair = self.kind == OpeningKind::Stair;
        !self.id.is_empty()
            && valid_box(&self.rect)
            && self.blockers.iter().all(valid_box)
            && direction(&self.side) == Some(self.outward)
            && self.transmits == (self.clear_area > 0)
            && (0.0..=1.0).contains(&self.reveal_split)
            && (self.beyond == "exterior" || self.reveal_split == 0.5)
            && i128::from(self.clear_area) <= area
            && stair == (self.side == "up")
            && (stair || (self.recesses.is_none() && self.treads.is_none()))
            && (!stair
                || (rooms.get(self.beyond.as_str()).is_some_and(|upper| {
                    room.adjacent.contains(&self.beyond)
                        && upper.adjacent.contains(&room.id)
                        && room.clear[4] == self.rect[1]
                        && upper.slab.bounds[1] == self.rect[1]
                        && self.valid_flight(room, upper, flight)
                }) && v - y == 16
                    && self.transmits
                    && i128::from(self.clear_area) + self.blockers.len() as i128 * 256 == area))
    }
}

impl StructureRoomRecord {
    pub(super) fn valid(&self, ids: &HashMap<&str, &StructureRoomRecord>) -> bool {
        let known = |id: &str| id == "exterior" || ids.contains_key(id);
        let mut seen = HashSet::new();
        let mut flight = Vec::new();
        !self.id.is_empty()
            && !self.acoustic_space.is_empty()
            && valid_box(&self.clear)
            && self.slab.owner == self.id
            && valid_box(&self.slab.bounds)
            && self
                .ceiling
                .iter()
                .all(|s| ids.contains_key(s.owner.as_str()) && valid_box(&s.bounds))
            && self.walls.iter().all(|w| {
                known(&w.neighbor)
                    && valid_box(&w.bounds)
                    && w.side != "up"
                    && direction(&w.side).is_some()
            })
            && self.occluders.iter().all(valid_box)
            && self.adjacent.iter().all(|id| ids.contains_key(id.as_str()))
            && self.openings.iter().all(|o| {
                o.valid(self, ids, &mut flight)
                    && known(&o.beyond)
                    && o.beyond != self.id
                    && seen.insert(&o.id)
            })
    }
}

impl RoomEmitter {
    pub(super) fn matches(&self, lamp: &RegionalLight, room: &str, origin: [f64; 3]) -> bool {
        lamp.room.as_deref() == Some(room)
            && (0..3).all(|i| {
                ((lamp.position[i] - origin[i]) * 16.0 - f64::from(self.at[i])).abs() <= 0.5
            })
    }
}
/// What is inside a building besides its interior fragments.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalInterior {
    /// Grid zero, in blocks from the pivot. Add room coordinates divided by 16 before rotation.
    pub origin: [f64; 3],
    /// Rooms shared by placements of this archetype.
    pub rooms: Vec<StructureRoomRecord>,
    /// Whether interior fragments are required. No shell and no props is intentionally empty.
    pub shell: bool,
}
