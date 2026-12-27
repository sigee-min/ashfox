//! Records of `index.jsonl`: a header, every tile after its children, then an end record.

use super::arrays::{RegionalArraySlot, RegionalArrays, RegionalMaps};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use thiserror::Error;

/// Value of the `format` field of a header.
pub const REGIONAL_INDEX_FORMAT: &str = "ashfox-regional";
/// The index file of a generation.
pub const REGIONAL_INDEX_FILE: &str = "index.jsonl";

/// An index that does not hold what it says, or a file of it that does not match.
#[derive(Debug, Error)]
pub enum RegionalError {
    /// A line is not the record its place asks for.
    #[error("regional index: {0}")]
    Json(#[from] serde_json::Error),
    /// The records contradict each other or leave their generation.
    #[error("regional index: {0}")]
    Invalid(String),
}

pub(super) fn fail<T>(message: impl Into<String>) -> Result<T, RegionalError> {
    Err(RegionalError::Invalid(message.into()))
}

/// A whole file of the generation.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalFileRef {
    /// Path inside the generation.
    pub path: String,
    /// Length of the file.
    pub bytes: u64,
    /// `sha256:` and the hex digest of the file.
    pub sha256: String,
}

/// One section of a tile pack.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalRange {
    /// First byte in the pack.
    pub offset: u64,
    /// Bytes of the section, never zero.
    pub length: u64,
    /// `sha256:` and the hex digest of the section.
    pub sha256: String,
}

/// A file of an archetype and what it is for.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct RegionalArchetypeFile {
    /// Shared layers sampled by this exterior or interior.
    #[serde(default)]
    pub layers: Vec<u8>,
    /// Name of the use, such as `exterior.glb`.
    pub role: String,
    /// Path inside the generation.
    pub path: String,
    /// Length of the file.
    pub bytes: u64,
    /// `sha256:` and the hex digest of the file.
    pub sha256: String,
}

/// When a lamp burns.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RegionalLightWhen {
    /// Outdoors, from dusk to dawn.
    Night,
    /// In a room.
    Interior,
    /// Under the ground.
    Basement,
}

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
    /// Ordinal in the owning interior.
    pub prop: Option<usize>,
    /// Index in the local or mounted archetype.
    pub target: usize,
}

/// Final element ranges in one GLB, in mesh, primitive, first, count order.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalTarget {
    /// Local cell or anchor.
    pub key: String,
    /// Exterior or interior model.
    pub role: String,
    /// Controlled radiance.
    pub faces: Vec<[u32; 4]>,
    /// Casters ignored by this light only.
    pub exclude: Vec<[u32; 4]>,
    /// Animated node indices.
    pub joints: Vec<u32>,
}

impl RegionalArchetype {
    fn check_targets(&self, kinds: &[Self]) -> Result<(), RegionalError> {
        let mut keys = HashSet::new();
        let mut joints = HashSet::new();
        let mut owned = BTreeMap::new();
        for t in &self.targets {
            if t.key.is_empty()
                || !keys.insert(&t.key)
                || !matches!(t.role.as_str(), "exterior" | "interior")
                || !self
                    .files
                    .iter()
                    .any(|f| f.role == format!("{}.glb", t.role))
                || !t.joints.iter().all(|j| joints.insert((&t.role, j)))
            {
                return fail(format!("{} invalid target {}", self.id, t.key));
            }
            for ranges in [&t.faces, &t.exclude] {
                let mut previous = (0, 0, 0);
                for &[m, p, start, count] in ranges {
                    let Some(end) = start.checked_add(count) else {
                        return fail("element overflow");
                    };
                    if count == 0 || start % 3 != 0 || count % 3 != 0 || (m, p, start) < previous {
                        return fail("invalid triangle range");
                    }
                    previous = (m, p, end);
                    owned
                        .entry((&t.role, m, p))
                        .or_insert_with(Vec::new)
                        .push((start, end, &t.key));
                }
            }
        }
        for ranges in owned.values_mut() {
            ranges.sort_unstable();
            let mut last = None;
            let mut end = 0;
            for &(start, stop, key) in ranges.iter() {
                if start < end && last != Some(key) {
                    return fail("overlapping light targets");
                }
                end = end.max(stop);
                last = Some(key);
            }
        }
        let mut seen = HashSet::new();
        let mut mounts = HashSet::new();
        if self
            .interior
            .iter()
            .flat_map(|i| &i.props)
            .filter_map(|p| p.occurrence.as_ref())
            .any(|o| o.is_empty() || !mounts.insert(o))
        {
            return fail("duplicate prop occurrence");
        }
        let switched: HashSet<_> = self
            .interior
            .iter()
            .flat_map(|i| &i.rooms)
            .flat_map(|r| &r.emitters)
            .map(|e| &e.id)
            .collect();
        for l in &self.lights {
            if l.members.first().is_none_or(|m| m.id != l.id) {
                return fail("invalid light lead");
            }
            let mut previous = "";
            for m in &l.members {
                let valid = match m.prop {
                    None => self.targets.get(m.target).is_some_and(|t| m.id == t.key),
                    Some(i) => self
                        .interior
                        .as_ref()
                        .and_then(|a| a.props.get(i))
                        .is_some_and(|p| {
                            p.occurrence
                                .as_ref()
                                .zip(kinds.get(p.archetype).and_then(|k| k.targets.get(m.target)))
                                .is_some_and(|(o, t)| m.id == format!("{o}:{}", t.key))
                        }),
                };
                if !valid
                    || m.id.as_str() <= previous
                    || !seen.insert(&m.id)
                    || (switched.contains(&m.id) && l.members.len() != 1)
                {
                    return fail(format!("{} invalid member {}", self.id, m.id));
                }
                previous = &m.id;
            }
        }
        Ok(())
    }
}

impl RegionalTarget {
    /// Resolve geometry against the normalized file before handing it to the renderer.
    pub fn check_geometry(&self, doc: &serde_json::Value) -> bool {
        self.faces
            .iter()
            .chain(&self.exclude)
            .all(|&[m, p, start, count]| {
                let part = &doc["meshes"][m as usize]["primitives"][p as usize];
                part["mode"].as_u64().unwrap_or(4) == 4
                    && part["indices"].as_u64().is_some_and(|index| {
                        doc["accessors"][index as usize]["count"]
                            .as_u64()
                            .is_some_and(|n| u64::from(start) + u64::from(count) <= n)
                    })
            })
            && (self.joints.is_empty()
                || self.skin_drivers(doc).is_some_and(|drivers| {
                    self.joints
                        .iter()
                        .all(|&joint| drivers.contains(&u64::from(joint)) && animated(doc, joint))
                }))
    }

    // The skin indexes weighted bones. Their unweighted parents can animate them too.
    fn skin_drivers(&self, doc: &serde_json::Value) -> Option<HashSet<u64>> {
        let nodes = doc["nodes"].as_array()?;
        let mut parents = HashMap::new();
        for (index, node) in nodes.iter().enumerate() {
            for child in node["children"].as_array().into_iter().flatten() {
                let child = child.as_u64()?;
                if child >= nodes.len() as u64 || parents.insert(child, index as u64).is_some() {
                    return None;
                }
            }
        }
        let mut drivers = HashSet::new();
        for node in nodes {
            let (Some(mesh), Some(skin)) = (node["mesh"].as_u64(), node["skin"].as_u64()) else {
                continue;
            };
            if !self
                .faces
                .iter()
                .chain(&self.exclude)
                .any(|r| u64::from(r[0]) == mesh)
            {
                continue;
            }
            for bone in doc["skins"][skin as usize]["joints"].as_array()? {
                let mut path = HashSet::new();
                let mut next = Some(bone.as_u64()?);
                while let Some(i) = next {
                    if !nodes.get(i as usize)?.is_object() || !path.insert(i) {
                        return None;
                    }
                    if !drivers.insert(i) {
                        break;
                    }
                    next = parents.get(&i).copied();
                }
            }
        }
        Some(drivers)
    }
}

fn animated(doc: &serde_json::Value, joint: u32) -> bool {
    doc["animations"].as_array().into_iter().flatten().any(|a| {
        a["channels"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|channel| {
                let target = &channel["target"];
                target["node"].as_u64() == Some(u64::from(joint))
                    && matches!(
                        target["path"].as_str(),
                        Some("translation" | "rotation" | "scale")
                    )
                    && channel["sampler"].as_u64().is_some_and(|i| {
                        let track = &a["samplers"][i as usize];
                        ["input", "output"].iter().all(|&key| {
                            track[key]
                                .as_u64()
                                .is_some_and(|index| doc["accessors"][index as usize].is_object())
                        })
                    })
            })
    })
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
    pub fixture: String,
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
    /// When it burns.
    pub when: RegionalLightWhen,
}

/// Metres from the box of a placement within which its interior is loaded.
pub const REGIONAL_INTERIOR_LOAD_METERS: f64 = 72.0;
/// Metres past that at which a loaded interior is still kept.
pub const REGIONAL_INTERIOR_HYSTERESIS_METERS: f64 = 16.0;

/// A model standing inside a building.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalProp {
    /// Identity of a controlled mount.
    pub occurrence: Option<String>,
    /// Number of its archetype in the header.
    pub archetype: usize,
    /// Where its pivot stands, in blocks from the pivot of the building.
    pub position: [f64; 3],
    /// Yaw in degrees about +Y, in the frame of the building.
    pub rotation: f64,
}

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
    /// Frame ids contributing to this aperture, on either side.
    #[serde(default)]
    pub leaf_ids: Vec<String>,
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

/// The bearing surface of a mount.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoomSupport {
    /// Stable source identifier.
    pub id: String,
    /// Grid point in sixteenths of a block.
    pub at: [i32; 3],
    /// Mount surface.
    pub on: String,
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
    /// Mounted objects and their surfaces.
    pub supports: Vec<RoomSupport>,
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
        live: bool,
    ) -> bool {
        let [x, y, z, u, v, w] = self.rect.map(i128::from);
        let area = (u - x) * (v - y) * (w - z) / 16;
        let stair = self.kind == OpeningKind::Stair;
        let [left, _, front, right, top, back] = room.clear.map(i128::from);
        let roof = live
            && self.kind == OpeningKind::Arch
            && self.beyond == "exterior"
            && self.side == "up"
            && x >= left
            && z >= front
            && u <= right
            && w <= back
            && y == top
            && u - x == 16
            && v - y == 16
            && w - z == 16
            && self.clear_area == 256
            && self.blockers.is_empty()
            && self.leaf_ids.is_empty();
        !self.id.is_empty()
            && valid_box(&self.rect)
            && self.blockers.iter().all(valid_box)
            && direction(&self.side) == Some(self.outward)
            && self.transmits == (self.clear_area > 0)
            && (0.0..=1.0).contains(&self.reveal_split)
            && (self.beyond == "exterior" || self.reveal_split == 0.5)
            && i128::from(self.clear_area) <= area
            && (stair || roof) == (self.side == "up")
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
    fn valid(&self, ids: &HashMap<&str, &StructureRoomRecord>, live: bool) -> bool {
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
                o.valid(self, ids, &mut flight, live)
                    && known(&o.beyond)
                    && o.beyond != self.id
                    && seen.insert(&o.id)
            })
            && self.supports.iter().all(|s| {
                !s.id.is_empty()
                    && matches!(
                        s.on.as_str(),
                        "floor" | "wall" | "ceiling" | "counter_top" | "alcove"
                    )
            })
    }
}

impl RoomEmitter {
    fn matches(&self, lamp: &RegionalLight, room: &str, origin: [f64; 3]) -> bool {
        lamp.room.as_deref() == Some(room)
            && (0..3).all(|i| {
                ((lamp.position[i] - origin[i]) * 16.0 - f64::from(self.at[i])).abs() <= 0.5
            })
    }
}

impl RegionalArchetype {
    /// Validate a placement-local design against the same catalogue as the base.
    pub fn check_rooms_and_targets(&self, kinds: &[Self], live: bool) -> Result<(), RegionalError> {
        self.check_interior(live)?;
        self.check_targets(kinds)
    }

    fn check_interior(&self, live: bool) -> Result<(), RegionalError> {
        let shells = self
            .files
            .iter()
            .filter(|f| f.role == "interior.glb")
            .count();
        if shells != usize::from(self.interior.as_ref().is_some_and(|i| i.shell)) {
            return fail(format!("{} invalid interior.glb binding", self.id));
        }
        let rooms = self
            .interior
            .as_ref()
            .map_or(&[][..], |i| i.rooms.as_slice());
        let ids: HashMap<_, _> = rooms.iter().map(|r| (r.id.as_str(), r)).collect();
        let mut leaves = HashSet::new();
        for leaf in &self.leaves {
            if self.batch.is_some()
                || leaf.id.is_empty()
                || !leaves.insert(&leaf.id)
                || !matches!(leaf.role.as_str(), "interior" | "exterior")
                || !self
                    .files
                    .iter()
                    .any(|f| f.role.strip_suffix(".glb") == Some(&leaf.role))
                || leaf.axis.iter().map(|x| x * x).sum::<f64>() != 1.
            {
                return fail(format!("{} invalid structure leaf", self.id));
            }
        }
        for op in rooms.iter().flat_map(|r| &r.openings) {
            let mut seen = HashSet::new();
            if (op.kind == OpeningKind::Door) == op.leaf_ids.is_empty()
                || op
                    .leaf_ids
                    .iter()
                    .any(|k| !leaves.contains(k) || !seen.insert(k))
            {
                return fail(format!("{} invalid leaf binding", self.id));
            }
        }
        let lamps: HashMap<_, _> = self.lights.iter().map(|l| (&l.id, l)).collect();
        if ids.len() != rooms.len() || lamps.len() != self.lights.len() {
            return fail(format!("{} duplicate room or lamp", self.id));
        }
        for lamp in &self.lights {
            if lamp.room.as_ref().map_or(lamp.enclosure.is_some(), |id| {
                !ids.contains_key(id.as_str())
            }) {
                return fail(format!("{} invalid room of lamp {}", self.id, lamp.id));
            }
        }
        let mut seen = HashSet::new();
        for room in rooms {
            if !room.valid(&ids, live) {
                return fail(format!("{} invalid room {}", self.id, room.id));
            }
            for e in &room.emitters {
                if e.id.is_empty()
                    || !seen.insert(&e.id)
                    || lamps.get(&e.id).is_none_or(|l| {
                        !e.matches(l, &room.id, self.interior.as_ref().unwrap().origin)
                    })
                {
                    return fail(format!(
                        "{} room {} stale emitter {}",
                        self.id, room.id, e.id
                    ));
                }
            }
        }
        Ok(())
    }
}

/// What is inside a building besides the batches of its `interior.glb`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalInterior {
    /// Grid zero, in blocks from the pivot. Add room coordinates divided by 16 before rotation.
    pub origin: [f64; 3],
    /// Rooms shared by placements of this archetype.
    pub rooms: Vec<StructureRoomRecord>,
    /// Whether interior.glb is required. No shell and no props is intentionally empty.
    pub shell: bool,
    /// The models standing in it.
    pub props: Vec<RegionalProp>,
}

/// One isolated pattern per layer, with a complete mip chain.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalPropPage {
    /// Colour array.
    pub base: RegionalArraySlot,
    /// Packed surface values.
    pub mr: RegionalArraySlot,
    /// Tangent normals.
    pub normal: RegionalArraySlot,
    /// Physical edge in texels.
    pub tile_px: u32,
    /// Number of patterns.
    pub layers: u32,
}

/// Region occupied by one repeat of an authored map.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalPropLayer {
    /// Array number.
    pub page: usize,
    /// Slice within the array.
    pub layer: u32,
    /// Width in texels.
    pub width: u32,
    /// Height in texels.
    pub height: u32,
}

/// A range of triangles rigidly attached to one driver.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalClusterRun {
    /// GLB node carrying the mesh.
    pub node: usize,
    /// Primitive within the mesh.
    pub primitive: usize,
    /// First corner.
    pub first: u32,
    /// Number of corners.
    pub count: u32,
    /// Animated ancestor if this range moves.
    pub driver: Option<usize>,
}

/// Exterior prop geometry shared by placements.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalBatch {
    /// Runs of the shared index buffer.
    pub runs: Vec<RegionalClusterRun>,
    /// One pattern per material, empty for structure surfaces.
    pub surfaces: Vec<RegionalPropLayer>,
}

impl RegionalBatch {
    fn check(&self, pages: &[RegionalPropPage]) -> Result<(), RegionalError> {
        if self.runs.is_empty()
            || self.runs.iter().any(|r| {
                r.count == 0
                    || r.first % 3 != 0
                    || r.count % 3 != 0
                    || r.first.checked_add(r.count).is_none()
            })
        {
            return fail("invalid prop runs");
        }
        for surface in &self.surfaces {
            if !pages.get(surface.page).is_some_and(|p| {
                surface.layer < p.layers
                    && surface.width > 0
                    && surface.height > 0
                    && p.tile_px % surface.width == 0
                    && p.tile_px % surface.height == 0
            }) {
                return fail("prop surface does not fit its page");
            }
        }
        Ok(())
    }
}

/// One signed scalar drives a rigid structure joint.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalLeaf {
    /// Local spatial frame and glTF joint id.
    pub id: String,
    /// GLB role.
    pub role: String,
    /// Grid sixteenths.
    pub pivot: [f64; 3],
    /// Signed unit vector.
    pub axis: [f64; 3],
    /// Degrees or sixteenths.
    pub rest: f64,
    /// Hinge or slide.
    pub motion: LeafMotion,
}
/// Scalar convention for a structure leaf.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LeafMotion {
    /// Degrees around the pivot.
    Hinge,
    /// Sixteenths along the axis.
    Slide,
}

/// A regional effect at an authored position.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalEmitter {
    /// Ambient preset key.
    pub preset: String,
    /// Local placement.
    pub position: [f64; 3],
    /// Spread in metres.
    pub radius: Option<f64>,
}

/// What placements and flights share.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalArchetype {
    /// Authored effects consumed by the ambient runtime.
    #[serde(default)]
    pub emitters: Vec<RegionalEmitter>,
    /// Immutable articulated structure parts.
    #[serde(default)]
    pub leaves: Vec<RegionalLeaf>,
    /// Shared emitter geometry.
    #[serde(default)]
    pub targets: Vec<RegionalTarget>,
    /// Shared exterior geometry if eligible.
    pub batch: Option<RegionalBatch>,
    /// Stable id of the pack entry.
    pub id: String,
    /// Point of the files, in blocks of X and Z, that lands on the anchor of a placement.
    pub pivot: [f64; 2],
    /// Box of its model; Y from the height of a placement.
    pub bounds: RegionalBox,
    /// Its runtime files.
    pub files: Vec<RegionalArchetypeFile>,
    /// For a model that samples no array: entry `i` belongs to material `i`.
    #[serde(default)]
    pub maps: Vec<RegionalMaps>,
    /// Its lamps.
    #[serde(default)]
    pub lights: Vec<RegionalLight>,
    /// What its actor design declares, for a host that moves it.
    #[serde(default)]
    pub behaviour: Option<serde_json::Value>,
    /// Its inside, loaded only near a placement.
    #[serde(default)]
    pub interior: Option<RegionalInterior>,
}

/// A point in blocks of X and Z.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct RegionalPoint {
    /// Blocks along +X.
    pub x: f64,
    /// Blocks along +Z.
    pub z: f64,
}

/// How far a flyer reaches below and above its altitude.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
pub struct RegionalExtent {
    /// Blocks below.
    pub down: f64,
    /// Blocks above.
    pub up: f64,
}

/// A flock and the envelope it keeps to.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RegionalFlight {
    /// Stable id.
    pub id: String,
    /// Number of its archetype in the header.
    pub archetype: usize,
    /// Members of the flock.
    pub count: u32,
    /// Centre of its envelope.
    pub home: RegionalPoint,
    /// Radius of the envelope.
    pub radius: f64,
    /// Radius including the wings.
    pub reach: f64,
    /// Height of flight.
    pub altitude: f64,
    /// Reach below and above the altitude.
    pub extent: RegionalExtent,
}

/// Finest tiles of the world, upper bounds excluded.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalBounds {
    /// Lowest tile along X.
    pub min_tx: i32,
    /// Lowest tile along Z.
    pub min_tz: i32,
    /// One past the highest tile along X.
    pub max_tx: i32,
    /// One past the highest tile along Z.
    pub max_tz: i32,
}

/// The first line of an index.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalHeader {
    /// Always [`REGIONAL_INDEX_FORMAT`].
    pub format: String,
    /// Digest of the sources the world was built from.
    pub revision: String,
    /// Seed of the world.
    pub seed: f64,
    /// Metres per block.
    pub block_meters: f64,
    /// No tile goes below it.
    pub floor_tick: i32,
    /// Blocks along a finest tile.
    pub tile_blocks: u32,
    /// Finest tiles of the world.
    pub bounds: RegionalBounds,
    /// Level of the roots.
    pub root_level: u32,
    /// Coordinates of the root tiles.
    pub roots: Vec<[i32; 2]>,
    /// What holds for the whole world: atmosphere, stages, weather, water, sounds.
    pub scene: RegionalFileRef,
    /// The texture arrays of the ground, buildings and trees.
    pub arrays: RegionalArrays,
    /// Repeat-safe prop texture pages.
    #[serde(default)]
    pub prop_pages: Vec<RegionalPropPage>,
    /// What can be placed.
    pub archetypes: Vec<RegionalArchetype>,
    /// Flocks over the world.
    pub flights: Vec<RegionalFlight>,
}

/// One placement, owned by one finest tile.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalPlacement {
    /// Stable id.
    pub id: String,
    /// Number of its archetype in the header.
    pub archetype: usize,
    /// Anchor along X, in blocks.
    pub x: f64,
    /// Anchor along Z, in blocks.
    pub z: f64,
    /// Height of the anchor, in ticks.
    pub y: i32,
    /// Quarter turns; 1 carries +Z to +X.
    pub turn: u8,
}

/// One kind of small plant of a finest tile.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalDecoration {
    /// Number of its archetype in the header.
    pub archetype: usize,
    /// `z * tileBlocks + x` of each plant in its tile.
    pub cells: Vec<u32>,
    /// Quarter turns, one per cell.
    pub turns: Vec<u8>,
}

/// A tile of level `L` covers `tileBlocks * 2^L` blocks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct TileKey {
    /// 0 is the finest.
    pub level: u32,
    /// Tile along X at its level.
    pub x: i32,
    /// Tile along Z at its level.
    pub z: i32,
}

impl TileKey {
    /// The tile `level/x/z`.
    pub const fn new(level: u32, x: i32, z: i32) -> Self {
        Self { level, x, z }
    }

    /// The tile one level up that holds this one.
    pub const fn parent(self) -> Self {
        Self::new(self.level + 1, self.x.div_euclid(2), self.z.div_euclid(2))
    }

    /// The children that bit `dz * 2 + dx` of `mask` names; a finest tile has none.
    pub fn children(self, mask: u8) -> impl Iterator<Item = TileKey> {
        let level = self.level.checked_sub(1);
        (0..4u8)
            .filter(move |child| mask & (1 << child) != 0)
            .filter_map(move |child| {
                Some(Self::new(
                    level?,
                    2 * self.x + i32::from(child & 1),
                    2 * self.z + i32::from(child >> 1),
                ))
            })
    }
}

impl std::fmt::Display for TileKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}/{}/{}", self.level, self.x, self.z)
    }
}

/// A run of the index list of a primitive.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalDrawRange {
    /// First index.
    pub first: u32,
    /// Number of indices.
    pub count: u32,
}

/// The closing walls of each side of a tile. Their runs end the index list of the ground in the
/// order of the fields.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalClosing {
    /// Toward +X.
    pub east: RegionalDrawRange,
    /// Toward -X.
    pub west: RegionalDrawRange,
    /// Toward +Z.
    pub south: RegionalDrawRange,
    /// Toward -Z.
    pub north: RegionalDrawRange,
}

impl RegionalClosing {
    /// Each run with the step along X and Z to the neighbour it closes against.
    pub const fn sides(&self) -> [(RegionalDrawRange, [i32; 2]); 4] {
        [
            (self.east, [1, 0]),
            (self.west, [-1, 0]),
            (self.south, [0, 1]),
            (self.north, [0, -1]),
        ]
    }
}

/// The record of one tile.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalTileRecord {
    /// 0 is the finest.
    pub level: u32,
    /// Tile along X at its level.
    pub x: i32,
    /// Tile along Z at its level.
    pub z: i32,
    /// Bit `dz * 2 + dx` for each child that exists.
    pub children: u8,
    /// Bit of each neighbour of the same level inside the world.
    pub neighbours: u8,
    /// Lowest tick in the tile.
    pub min_tick: i32,
    /// Highest tick in the tile.
    pub max_tick: i32,
    /// Ticks the tile may stand off the finest tiles under it.
    pub error_ticks: u32,
    /// Maximum way edge displacement from the plan in blocks. -1 requires finer coverage.
    pub way_edge_error_blocks: i32,
    /// Water levels in the tile, ascending.
    pub water: Vec<i32>,
    /// Triangles of its mesh.
    pub triangles: u64,
    /// Terrain layers sampled by this mesh.
    #[serde(default)]
    pub terrain_layers: Vec<u8>,
    /// Placements it owns.
    pub placements: u32,
    /// Walls of its border that a neighbour of the same level hides.
    pub closing: RegionalClosing,
    /// The file of its sections.
    pub pack: RegionalFileRef,
    /// Byte range and digest of each section.
    pub sections: BTreeMap<String, RegionalRange>,
}

impl RegionalTileRecord {
    /// The name of this tile.
    pub const fn key(&self) -> TileKey {
        TileKey::new(self.level, self.x, self.z)
    }
}

/// A complete index.
#[derive(Debug, Clone)]
pub struct RegionalIndex {
    /// Its first line.
    pub header: RegionalHeader,
    /// Every tile of the world.
    pub tiles: HashMap<TileKey, RegionalTileRecord>,
}

/// Each part of a path inside a generation: no empty part, no leading dot.
pub(super) fn check_path(path: &str) -> Result<(), RegionalError> {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    let held = path.split('/').all(|part| {
        part.chars().next().is_some_and(word) && part.chars().all(|c| word(c) || c == '.')
    });
    if held {
        Ok(())
    } else {
        fail(format!("'{path}' leaves its generation"))
    }
}

fn read_header(line: &str) -> Result<RegionalHeader, RegionalError> {
    let header: RegionalHeader = serde_json::from_str(line)?;
    let measured = header.block_meters > 0.0 && header.tile_blocks > 0;
    if header.format != REGIONAL_INDEX_FORMAT || !measured {
        return fail("header is not of a regional world");
    }
    check_path(&header.scene.path)?;
    header.arrays.check()?;
    for page in &header.prop_pages {
        if !page.tile_px.is_power_of_two() || !(1..=255).contains(&page.layers) {
            return fail("invalid prop page size");
        }
        for slot in [&page.base, &page.mr, &page.normal] {
            slot.check(page.layers as usize)?;
        }
    }
    for file in header.archetypes.iter().flat_map(|a| &a.files) {
        check_path(&file.path)?;
    }
    for maps in header.archetypes.iter().flat_map(|a| &a.maps) {
        for file in [Some(&maps.base), maps.mr.as_ref(), maps.normal.as_ref()] {
            file.map_or(Ok(()), |file| check_path(&file.path))?;
        }
    }
    let kinds = header.archetypes.len();
    if header.flights.iter().any(|f| f.archetype >= kinds) {
        return fail("a flight names no archetype");
    }
    for kind in &header.archetypes {
        kind.check_rooms_and_targets(&header.archetypes, false)?;
        if let Some(batch) = &kind.batch {
            batch.check(&header.prop_pages)?;
        }
    }
    let insides = header.archetypes.iter().filter_map(|a| a.interior.as_ref());
    if insides.flat_map(|i| &i.props).any(|p| p.archetype >= kinds) {
        return fail("a prop names no archetype");
    }
    Ok(header)
}

fn read_tile(value: serde_json::Value) -> Result<RegionalTileRecord, RegionalError> {
    let tile: RegionalTileRecord = serde_json::from_value(value)?;
    check_tile(&tile)?;
    Ok(tile)
}

fn check_tile(tile: &RegionalTileRecord) -> Result<(), RegionalError> {
    let error = tile.way_edge_error_blocks;
    if error < -1
        || i64::from(error) > 1_i64 << tile.level.min(31)
        || (tile.children == 0 || tile.level == 0) && error != 0
    {
        return fail("invalid way edge error");
    }
    check_path(&tile.pack.path)?;
    for (name, range) in &tile.sections {
        let end = range.offset.checked_add(range.length);
        if range.length == 0 || end.is_none_or(|end| end > tile.pack.bytes) {
            return fail(format!("{}.{name} runs past its pack", tile.key()));
        }
    }
    Ok(())
}

fn check_children<'a>(
    tile: &RegionalTileRecord,
    get: impl Fn(TileKey) -> Option<&'a RegionalTileRecord>,
) -> Result<(), RegionalError> {
    let key = tile.key();
    for child in key.children(tile.children) {
        let Some(below) = get(child) else {
            return fail(format!("misses {child} under {key}"));
        };
        let error = below.way_edge_error_blocks;
        if tile.way_edge_error_blocks != -1 && (error == -1 || error > tile.way_edge_error_blocks) {
            return fail(format!("lost way refinement under {key}"));
        }
    }
    Ok(())
}

/// The whole index; a missing end record, root, child or a double tile is an error.
pub fn read_regional_index(text: &str) -> Result<RegionalIndex, RegionalError> {
    let mut lines = text.split('\n').filter(|line| !line.is_empty());
    let Some(first) = lines.next() else {
        return fail("is empty");
    };
    let header = read_header(first)?;
    let mut tiles: HashMap<TileKey, RegionalTileRecord> = HashMap::new();
    let mut end = None;
    for line in lines {
        if end.is_some() {
            return fail("goes on after its end record");
        }
        let value: serde_json::Value = serde_json::from_str(line)?;
        if let Some(count) = value.get("tiles") {
            end = count.as_u64();
            continue;
        }
        let tile = read_tile(value)?;
        let key = tile.key();
        check_children(&tile, |k| tiles.get(&k))?;
        if tiles.insert(key, tile).is_some() {
            return fail(format!("holds tile {key} twice"));
        }
    }
    if end != Some(tiles.len() as u64) {
        return fail("is cut off");
    }
    let root = |[x, z]: &[i32; 2]| TileKey::new(header.root_level, *x, *z);
    if let Some(lost) = header
        .roots
        .iter()
        .map(root)
        .find(|k| !tiles.contains_key(k))
    {
        return fail(format!("misses root {lost}"));
    }
    Ok(RegionalIndex { header, tiles })
}

// Keep the halo in lockstep with the leaf cutter (REGIONAL_LEAF_PAD).
const REGIONAL_LEAF_PAD: i64 = 16;

/// The order in which packs store their sections, including optional ones.
const REGIONAL_SECTION_ORDER: [&str; 10] = [
    "mesh",
    "height",
    "nav",
    "sub",
    "spatial",
    "placements",
    "decoration",
    "gi",
    "ray",
    "bricks",
];

impl TileKey {
    /// World-scoped identity. Content and runtime epoch are deliberately separate.
    pub fn chunk_key(self, world: &str) -> String {
        format!("{world}/{self}")
    }
}

/// Identity of one complete view in the current host epoch.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalRevision {
    /// Stable host world name.
    pub world: String,
    /// Hex digest of the original index.
    pub base_digest: String,
    /// Advance on every reopen, even for the same digest.
    pub generation: u64,
    /// Ordinal within this epoch.
    pub revision: u64,
}

/// A worker result. The planner supplies the expected record separately.
pub struct RegionalCompletion {
    /// Target revision.
    pub ticket: RegionalRevision,
    /// World-scoped chunk.
    pub key: String,
    /// First pack or changed sections in pack order. Empty retains an identical record.
    pub bytes: Vec<u8>,
}

/// Both ranges must be invalidated together. A removal has only a before range.
pub struct RegionalDirty {
    /// World-scoped chunk.
    pub key: String,
    /// Ranges before the frame boundary.
    pub before: BTreeMap<String, RegionalRange>,
    /// Ranges after the frame boundary.
    pub after: BTreeMap<String, RegionalRange>,
}

type Packs = HashMap<TileKey, (RegionalTileRecord, Vec<u8>)>;

/// A bounded overlay on one verified generation. No second durable index.
#[derive(Debug)]
pub struct RegionalEdits {
    base: Arc<RegionalIndex>,
    pending: Option<Prepared>,
    revision: RegionalRevision,
    changes: Arc<Packs>,
    tiles: usize,
    bytes: usize,
}

#[derive(Debug)]
struct Prepared {
    revision: RegionalRevision,
    packs: Packs,
}

fn restore_pack(
    record: &RegionalTileRecord,
    bytes: Vec<u8>,
    previous: Option<&(RegionalTileRecord, Vec<u8>)>,
) -> Result<Vec<u8>, RegionalError> {
    if bytes.len() as u64 == record.pack.bytes {
        return Ok(bytes);
    }
    let Some((old, verified)) = previous.filter(|_| !bytes.is_empty()) else {
        return fail("missing pack");
    };
    let mut pack = Vec::new();
    let mut input = bytes.as_slice();
    for name in REGIONAL_SECTION_ORDER {
        let Some(range) = record.sections.get(name) else {
            continue;
        };
        if let Some(prior) = old
            .sections
            .get(name)
            .filter(|r| r.sha256 == range.sha256 && r.length == range.length)
        {
            pack.extend_from_slice(
                &verified[prior.offset as usize..(prior.offset + prior.length) as usize],
            );
        } else if let Some((section, rest)) = input.split_at_checked(range.length as usize) {
            pack.extend_from_slice(section);
            input = rest;
        } else {
            return fail("short section");
        }
    }
    if !input.is_empty() {
        return fail("excess sections");
    }
    Ok(pack)
}

fn verify_pack(
    header: &RegionalHeader,
    tile: &RegionalTileRecord,
    bytes: &[u8],
) -> Result<(), RegionalError> {
    let check = |data: &[u8], hash: &str| {
        crate::verify_regional_bytes(data, hash, &tile.pack.path)
            .map_err(|e| RegionalError::Invalid(e.to_string()))
    };
    if tile.pack.bytes != bytes.len() as u64 {
        return fail("wrong pack size");
    }
    check(bytes, &tile.pack.sha256)?;
    let b = &header.bounds;
    let inside = tile.level == 0
        && (b.min_tx..b.max_tx).contains(&tile.x)
        && (b.min_tz..b.max_tz).contains(&tile.z);
    let mut end = 0;
    let mut count = 0;
    for name in REGIONAL_SECTION_ORDER {
        let Some(range) = tile.sections.get(name) else {
            if name == "mesh"
                || inside && matches!(name, "height" | "nav" | "spatial" | "gi" | "ray")
                || name == "placements" && tile.placements > 0
            {
                return fail("missing section");
            }
            continue;
        };
        if range.offset != end {
            return fail("invalid section order");
        }
        end += range.length;
        check(&bytes[range.offset as usize..end as usize], &range.sha256)?;
        count += 1;
    }
    if count != tile.sections.len() || end != tile.pack.bytes {
        return fail("invalid pack coverage");
    }
    Ok(())
}

impl RegionalEdits {
    /// Open with hard limits on dependency count and payload bytes.
    pub fn open(
        world: &str,
        generation: u64,
        text: &str,
        tiles: usize,
        bytes: usize,
    ) -> Result<Self, RegionalError> {
        Self::from_index(
            world,
            generation,
            Arc::new(read_regional_index(text)?),
            crate::sha256_hex(text.as_bytes()),
            tiles,
            bytes,
        )
    }

    /// Share the loader's verified index and its generation digest.
    pub fn from_index(
        world: &str,
        generation: u64,
        base: Arc<RegionalIndex>,
        base_digest: String,
        tiles: usize,
        bytes: usize,
    ) -> Result<Self, RegionalError> {
        if world.is_empty() || generation > 9_007_199_254_740_991 {
            return fail("invalid edit epoch");
        }
        let revision = RegionalRevision {
            world: world.into(),
            generation,
            revision: 0,
            base_digest,
        };
        Ok(Self {
            base,
            pending: None,
            revision,
            changes: Arc::default(),
            tiles,
            bytes,
        })
    }

    /// Current committed revision.
    pub fn revision(&self) -> &RegionalRevision {
        &self.revision
    }

    fn local(&self, key: &str) -> Option<TileKey> {
        let mut parts = key
            .strip_prefix(&self.revision.world)?
            .strip_prefix('/')?
            .split('/');
        let tile = TileKey::new(
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
            parts.next()?.parse().ok()?,
        );
        (tile.chunk_key(&self.revision.world) == key).then_some(tile)
    }

    /// Resolve current metadata without a world scan.
    pub fn tile(&self, key: &str) -> Option<&RegionalTileRecord> {
        self.record(self.local(key)?)
    }

    /// Current metadata by local address for selection and scheduling.
    pub fn record(&self, tile: TileKey) -> Option<&RegionalTileRecord> {
        self.changes
            .get(&tile)
            .map(|e| &e.0)
            .or_else(|| self.base.tiles.get(&tile))
    }

    /// A changed pack, or None to use the base generation.
    pub fn payload(&self, key: &str) -> Option<&[u8]> {
        Some(&self.changes.get(&self.local(key)?)?.1)
    }

    /// Union old and new columns including placement and vegetation owners and
    /// any distant receivers. Include the full baked halo and every ancestor.
    pub fn dependencies(&self, columns: &[[i32; 2]]) -> Result<Vec<String>, RegionalError> {
        if columns.is_empty() || columns.len() > self.tiles {
            return fail("invalid edit footprint");
        }
        let header = &self.base.header;
        let at = |p: i32, d: i64| (i64::from(p) + d).div_euclid(i64::from(header.tile_blocks));
        let mut keys = std::collections::BTreeSet::new();
        for &[x, z] in columns {
            let owner = TileKey::new(0, at(x, 0) as i32, at(z, 0) as i32);
            if !self.base.tiles.contains_key(&owner) {
                return fail("missing edit owner");
            }
            for i in at(x, -REGIONAL_LEAF_PAD)..=at(x, REGIONAL_LEAF_PAD) {
                for j in at(z, -REGIONAL_LEAF_PAD)..=at(z, REGIONAL_LEAF_PAD) {
                    let (Ok(tx), Ok(tz)) = (i32::try_from(i), i32::try_from(j)) else {
                        continue;
                    };
                    let mut tile = TileKey::new(0, tx, tz);
                    if !self.base.tiles.contains_key(&tile) {
                        continue;
                    }
                    while keys.insert(tile.chunk_key(&self.revision.world)) {
                        if keys.len() > self.tiles {
                            return fail("too many dependencies");
                        }
                        if tile.level == header.root_level {
                            break;
                        }
                        tile = tile.parent();
                        if !self.base.tiles.contains_key(&tile) {
                            return fail("missing edit parent");
                        }
                    }
                }
            }
        }
        Ok(keys.into_iter().collect())
    }

    /// At the frame boundary, take all completed packs or retain the prior view.
    /// The trusted planner owns columns and records independently of worker results.
    pub fn swap(
        &mut self,
        ticket: RegionalRevision,
        columns: &[[i32; 2]],
        records: Vec<RegionalTileRecord>,
        completed: Vec<RegionalCompletion>,
    ) -> Result<Vec<RegionalDirty>, RegionalError> {
        let dirty = self.stage(ticket, columns, records, completed)?;
        self.publish();
        Ok(dirty)
    }

    /// Verify a complete revision without exposing it to readers.
    pub fn stage(
        &mut self,
        ticket: RegionalRevision,
        columns: &[[i32; 2]],
        records: Vec<RegionalTileRecord>,
        completed: Vec<RegionalCompletion>,
    ) -> Result<Vec<RegionalDirty>, RegionalError> {
        if self.pending.is_some() {
            return fail("pending revision");
        }
        let mut expected = self.revision.clone();
        expected.revision += 1;
        if ticket != expected || ticket.revision > 9_007_199_254_740_991 {
            return fail("stale revision");
        }
        let keys = self.dependencies(columns)?;
        if keys.len() != records.len() || keys.len() != completed.len() {
            return fail("incomplete change");
        }
        let mut pending = HashMap::new();
        let mut remaining = self.bytes;
        for result in completed {
            if result.ticket != ticket || result.bytes.len() > remaining {
                return fail("unexpected or oversized completion");
            }
            remaining -= result.bytes.len();
            pending.insert(result.key, result.bytes);
        }
        let mut next = HashMap::new();
        let mut retained = std::collections::HashSet::new();
        let mut staged = self.bytes as u64;
        for record in records {
            let key = record.key();
            let Some(old) = self.base.tiles.get(&key) else {
                return fail("unknown chunk");
            };
            let Some(bytes) = pending.remove(&key.chunk_key(&ticket.world)) else {
                return fail("missing completion");
            };
            if bytes.is_empty() && self.record(key) == Some(&record) {
                retained.insert(key);
                continue;
            }
            if old.pack.path != record.pack.path
                || old.children != record.children
                || old.neighbours != record.neighbours
            {
                return fail("changed topology");
            }
            check_tile(&record)?;
            let Some(left) = staged.checked_sub(record.pack.bytes) else {
                return fail("oversized packs");
            };
            staged = left;
            let bytes = restore_pack(&record, bytes, self.changes.get(&key))?;
            verify_pack(&self.base.header, &record, &bytes)?;
            next.insert(key, (record, bytes));
        }
        let mut dirty = Vec::new();
        let mut held = self.changes.len();
        let mut size = self
            .changes
            .iter()
            .filter(|(k, _)| !next.contains_key(k))
            .map(|(_, e)| e.1.len())
            .sum::<usize>();
        for key in keys {
            let Some(before) = self.tile(&key) else {
                return fail("missing tile");
            };
            let k = before.key();
            check_children(next.get(&k).map_or(before, |entry| &entry.0), |child| {
                next.get(&child)
                    .or_else(|| self.changes.get(&child))
                    .map(|e| &e.0)
                    .or_else(|| self.base.tiles.get(&child))
            })?;
            if retained.contains(&k) {
                continue;
            }
            let Some((after, bytes)) = next.get(&k) else {
                return fail("missing dependency");
            };
            held -= usize::from(self.changes.contains_key(&k));
            if after != &self.base.tiles[&k] {
                held += 1;
                size = size.saturating_add(bytes.len());
            }
            dirty.push(RegionalDirty {
                key,
                before: before.sections.clone(),
                after: after.sections.clone(),
            });
        }
        if held > self.tiles || size > self.bytes {
            return fail("too many retained chunks or bytes");
        }
        self.pending = Some(Prepared {
            revision: ticket,
            packs: next,
        });
        Ok(dirty)
    }

    /// Verified input for a consumer preparing its next frame.
    pub fn staged(&self, key: TileKey) -> Option<(&RegionalTileRecord, &[u8])> {
        let (record, bytes) = self.pending.as_ref()?.packs.get(&key)?;
        Some((record, bytes))
    }

    /// Share the committed packs with a preparation worker. Dropping a failed
    /// preparation leaves the published revision intact.
    pub fn snapshot(&self) -> Self {
        Self {
            base: self.base.clone(),
            changes: self.changes.clone(),
            revision: self.revision.clone(),
            tiles: self.tiles,
            bytes: self.bytes,
            pending: None,
        }
    }

    /// Commit the verified packs together once every consumer is ready.
    pub fn publish(&mut self) {
        let Some(pending) = self.pending.take() else {
            return;
        };
        let changes = Arc::make_mut(&mut self.changes);
        for (key, entry) in pending.packs {
            if self.base.tiles[&key] == entry.0 {
                changes.remove(&key);
            } else {
                changes.insert(key, entry);
            }
        }
        self.revision = pending.revision;
    }
}
