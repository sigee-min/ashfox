//! Records of `index.jsonl`: a header, every tile after its children, then an end record.

use super::arrays::{RegionalArraySlot, RegionalArrays, RegionalMaps};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};
use thiserror::Error;

/// Value of the `format` field of a header.
pub const REGIONAL_INDEX_FORMAT: &str = "ashfox-regional-containers";
/// Maximum bytes in one regional container.
pub const REGIONAL_PACK_BYTES: u64 = 2 * 1024 * 1024;
/// The index file of a generation.
pub const REGIONAL_INDEX_FILE: &str = "index.jsonl";

/// An index that does not hold what it says, or a file of it that does not match.
#[derive(Debug, Error)]
pub enum RegionalError {
    /// The host could not supply required data.
    #[error("regional input unavailable: {0}")]
    Unavailable(String),
    /// Bytes or samples belong to another generation or revision.
    #[error("stale regional input: {0}")]
    Stale(String),
    /// The host's read allowance was exhausted.
    #[error("regional input budget exhausted")]
    Budget,
    /// A line is not the record its place asks for.
    #[error("regional index: {0}")]
    Json(#[from] serde_json::Error),
    /// The records contradict each other or leave their generation.
    #[error("regional index: {0}")]
    Invalid(String),
}

pub fn fail<T>(message: impl Into<String>) -> Result<T, RegionalError> {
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
    /// Ordered physical part digests for a split file.
    pub parts: Option<Vec<String>>,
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

/// An authenticated group of independently addressable records.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalBrickPack {
    /// Its file within this generation.
    pub file: RegionalFileRef,
    /// Dense in file order, indexed across packs.
    pub ranges: Vec<RegionalRange>,
}
/// Address and slice ordinals for one occupied brick.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalBrick {
    /// Local brick coordinates.
    pub at: [i32; 3],
    /// Every cell is a full cube.
    pub solid: bool,
    /// Palette slice.
    pub palette: usize,
    /// State slice.
    pub grid: usize,
    /// Baked boundary values.
    pub light: usize,
}
/// Index-owned records. The streaming catalogue interprets the material tables.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RegionalVoxelDirectory {
    /// Payloads in slice order.
    pub packs: Vec<RegionalBrickPack>,
    /// Sparse occupied addresses.
    pub bricks: Vec<RegionalBrick>,
    /// Shared palette and placement metadata.
    #[serde(flatten)]
    pub tables: serde_json::Value,
}
pub(super) fn file_digest(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
impl RegionalVoxelDirectory {
    fn check(&self, shared: bool) -> Result<(), RegionalError> {
        let mut count = 0;
        for pack in &self.packs {
            check_path(&pack.file.path)?;
            if !file_digest(&pack.file.sha256)
                || pack.file.parts.is_some()
                || pack.file.bytes > REGIONAL_PACK_BYTES
                || pack.ranges.is_empty()
            {
                return fail("invalid brick pack");
            }
            let mut end = if shared { pack.ranges[0].offset } else { 0 };
            for r in &pack.ranges {
                if !file_digest(&r.sha256)
                    || r.offset != end
                    || r.length == 0
                    || r.length > pack.file.bytes.saturating_sub(end)
                {
                    return fail("invalid brick range");
                }
                end += r.length;
                count += 1;
            }
            if !shared && end != pack.file.bytes {
                return fail("unclaimed brick bytes");
            }
        }
        let mut seen = HashSet::new();
        for row in &self.bricks {
            if !seen.insert(row.at) || row.palette.max(row.grid).max(row.light) >= count {
                return fail("invalid brick address");
            }
        }
        Ok(())
    }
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

/// Final element ranges in one GLB, in mesh, primitive, first, count order.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalTarget {
    /// Unique geometry owner for a structure.
    pub fragment: Option<String>,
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
    fn check_targets(&self) -> Result<(), RegionalError> {
        let switched = self.check_interior()?;
        let mut keys = HashSet::new();
        let mut joints = HashSet::new();
        let mut owned = BTreeMap::new();
        for t in &self.targets {
            if t.key.is_empty()
                || !keys.insert(&t.key)
                || !matches!(t.role.as_str(), "exterior" | "interior")
                || !self.owns_geometry(&t.role, t.fragment.as_deref())
                || !t
                    .joints
                    .iter()
                    .all(|j| joints.insert((&t.role, &t.fragment, j)))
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
                        .entry((&t.role, &t.fragment, m, p))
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
        for l in &self.lights {
            if l.members.first().is_none_or(|m| m.id != l.id) {
                return fail("invalid light lead");
            }
            let mut previous = "";
            for m in &l.members {
                let valid = self.targets.get(m.target).is_some_and(|t| m.id == t.key);
                if !valid
                    || m.id.as_str() <= previous
                    || !keys.remove(&m.id)
                    || (switched.contains(m.id.as_str()) && l.members.len() != 1)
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
    fn valid(&self, ids: &HashMap<&str, &StructureRoomRecord>) -> bool {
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
    fn matches(&self, lamp: &RegionalLight, room: &str, origin: [f64; 3]) -> bool {
        lamp.room.as_deref() == Some(room)
            && (0..3).all(|i| {
                ((lamp.position[i] - origin[i]) * 16.0 - f64::from(self.at[i])).abs() <= 0.5
            })
    }
}

impl RegionalArchetype {
    fn check_interior(&self) -> Result<HashSet<&str>, RegionalError> {
        let shell = self
            .fragments
            .as_ref()
            .is_some_and(|f| !f.interior.is_empty());
        if shell != self.interior.as_ref().is_some_and(|i| i.shell) {
            return fail(format!("{} invalid interior fragment binding", self.id));
        }
        let rooms = self
            .interior
            .as_ref()
            .map_or(&[][..], |i| i.rooms.as_slice());
        let ids: HashMap<_, _> = rooms.iter().map(|r| (r.id.as_str(), r)).collect();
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
        let mut switched = HashSet::new();
        for room in rooms {
            if !room.valid(&ids) {
                return fail(format!("{} invalid room {}", self.id, room.id));
            }
            for e in &room.emitters {
                if e.id.is_empty()
                    || !switched.insert(e.id.as_str())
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
        Ok(switched)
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

/// One independently authenticated GLB in the local block grid.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalFragment {
    /// Role and signed owning brick address.
    pub id: String,
    /// Inclusive lower block coordinates, including motion.
    pub min: [i32; 3],
    /// Exclusive upper block coordinates, including motion.
    pub max: [i32; 3],
    /// Verified geometry file.
    pub file: RegionalFileRef,
    /// Indices in the shared archetype array.
    pub layers: Vec<u8>,
    /// Range in the voxel packs for editable near geometry.
    pub trim: Option<usize>,
}

/// Geometry roles of a single structure.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalFragments {
    /// Near exterior fragments.
    pub exterior: Vec<RegionalFragment>,
    /// Empty for rooms without shell geometry.
    pub interior: Vec<RegionalFragment>,
    /// Shared distant geometry.
    pub distant: Vec<RegionalFragment>,
}

impl RegionalFragment {
    fn check(&self, role: &str, ranges: Option<usize>, layers: usize) -> Result<(), RegionalError> {
        let file = &self.file;
        check_path(&file.path)?;
        if !(1..=128 * 1024 * 1024).contains(&file.bytes)
            || !file_digest(&file.sha256)
            || file
                .parts
                .as_ref()
                .is_some_and(|p| p.len() < 2 || !p.iter().all(|v| file_digest(v)))
        {
            return fail("invalid fragment file");
        }
        let mut address = self.id.split('/');
        if address.next() != Some(role)
            || !(0..3).all(|i| {
                let Some(word) = address.next() else {
                    return false;
                };
                let Ok(brick) = word.parse::<i32>() else {
                    return false;
                };
                brick.to_string() == word
                    && self.min[i] % 16 == 0
                    && self.max[i] % 16 == 0
                    && (self.min[i] / 16..self.max[i] / 16).contains(&brick)
            })
            || address.next().is_some()
        {
            return fail("invalid fragment bounds");
        }
        let mut seen = HashSet::new();
        if !self
            .layers
            .iter()
            .all(|&layer| usize::from(layer) < layers && seen.insert(layer))
        {
            return fail("invalid fragment layers");
        }
        if self.trim.is_some() != ranges.is_some()
            || self.trim.zip(ranges).is_some_and(|(i, n)| i >= n)
        {
            return fail("invalid fragment trim");
        }
        Ok(())
    }
}

impl RegionalArchetype {
    fn owns_geometry(&self, role: &str, fragment: Option<&str>) -> bool {
        if let Some(parts) = &self.fragments {
            let files = if role == "exterior" {
                &parts.exterior
            } else {
                &parts.interior
            };
            files.iter().any(|f| Some(f.id.as_str()) == fragment)
        } else {
            fragment.is_none()
                && self
                    .files
                    .iter()
                    .any(|f| f.role.strip_suffix(".glb") == Some(role))
        }
    }

    fn check_fragments(&self, layers: usize) -> Result<(), RegionalError> {
        let Some(parts) = &self.fragments else {
            if self.voxels.is_some() || self.interior.is_some() {
                return fail("missing structure fragments");
            }
            return Ok(());
        };
        if self.interior.is_none()
            || self.files.iter().any(|f| f.role != "spatial.json")
            || parts.exterior.is_empty()
            || parts.distant.len() != 1
        {
            return fail("invalid structure geometry");
        }
        let ranges = self
            .voxels
            .as_ref()
            .map(|d| d.packs.iter().map(|p| p.ranges.len()).sum());
        let mut seen = HashSet::new();
        for (role, files, count) in [
            ("exterior", &parts.exterior, ranges),
            ("interior", &parts.interior, ranges),
            ("distant", &parts.distant, None),
        ] {
            for file in files {
                file.check(role, count, layers)?;
                if !seen.insert(&file.id) {
                    return fail("duplicate fragment");
                }
            }
        }
        Ok(())
    }
}

/// What placements and flights share.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalArchetype {
    /// Independently addressable structure geometry.
    pub fragments: Option<RegionalFragments>,
    /// Signed brick addresses and independently verified ranges.
    pub voxels: Option<RegionalVoxelDirectory>,
    /// Authored effects consumed by the ambient runtime.
    #[serde(default)]
    pub emitters: Vec<RegionalEmitter>,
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
    /// For a variant of a block model: what it collides with.
    #[serde(default)]
    pub proxy: Option<RegionalProxy>,
}

/// The collision boxes of a variant of a pack block.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalProxy {
    /// The pack block whose model and states it shares.
    pub block: String,
    /// Local boxes in cell sixteenths, the same in every pose.
    pub boxes: Vec<[f64; 6]>,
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
    /// Sorted unique authored names from the product's spatial.json files.
    #[serde(default)]
    pub authored_layers: crate::spatial::SpatialLayers,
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

/// Full-block support cells sorted by owner then signed X, Y, Z.
/// Empty owner denotes terrain at world zero. Lots use their unturned
/// grid from the lowest corner. The owner's turn 1 maps +Z to +X.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
pub enum RegionalSupport {
    /// Explicit authored transform.
    Floating {},
    /// Detach only if every cell is known absent. Unloaded cells are unknown.
    Contact {
        /// One to 100,000 distinct cells.
        #[serde(deserialize_with = "support_cells")]
        cells: Vec<(String, i32, i32, i32)>,
    },
}

type SupportCell = (String, i32, i32, i32);
fn support_cells<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<SupportCell>, D::Error> {
    let cells = Vec::<SupportCell>::deserialize(d)?;
    if !(1..=100_000).contains(&cells.len())
        || cells.windows(2).any(|w| w[0] >= w[1])
        || cells
            .iter()
            .any(|(id, ..)| !id.is_empty() && !id.starts_with("lot:"))
    {
        return Err(serde::de::Error::custom("invalid regional support cells"));
    }
    Ok(cells)
}

/// One placement, owned by one finest tile.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalPlacement {
    /// Resolved placement support, independent of its transform.
    pub support: RegionalSupport,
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

impl RegionalHeader {
    /// Resolve a complete finest-level placement set in prerequisite order.
    /// The order of tiles, page residency and camera distance play no part.
    pub fn order_placements(
        &self,
        placements: Vec<RegionalPlacement>,
    ) -> Result<Vec<RegionalPlacement>, RegionalError> {
        let mut ids = HashMap::with_capacity(placements.len());
        for (i, p) in placements.iter().enumerate() {
            if ids.insert(p.id.as_str(), i).is_some() {
                return fail("duplicate placement");
            }
        }
        let mut after = vec![Vec::new(); placements.len()];
        let mut waiting = vec![0usize; placements.len()];
        let mut ready = Vec::new();
        for (i, p) in placements.iter().enumerate() {
            if let RegionalSupport::Contact { cells } = &p.support {
                for (owner, x, y, z) in cells {
                    if owner.is_empty() {
                        let side = i64::from(self.tile_blocks);
                        let tx = i64::from(*x).div_euclid(side);
                        let tz = i64::from(*z).div_euclid(side);
                        let b = self.bounds;
                        if !(i64::from(b.min_tx)..i64::from(b.max_tx)).contains(&tx)
                            || !(i64::from(b.min_tz)..i64::from(b.max_tz)).contains(&tz)
                            || !(self.floor_tick.div_euclid(2)..=16383).contains(y)
                        {
                            return fail("invalid terrain support");
                        }
                        continue;
                    }
                    let Some(&source) = ids.get(owner.as_str()) else {
                        return fail("unknown placement owner");
                    };
                    let Some(d) = self
                        .archetypes
                        .get(placements[source].archetype)
                        .and_then(|a| a.voxels.as_ref())
                    else {
                        return fail("unknown support grid");
                    };
                    if [*x, *y, *z].into_iter().enumerate().any(|(axis, v)| {
                        v < 0 || i64::from(v) >= d.tables["size"][axis].as_i64().unwrap_or(0)
                    }) {
                        return fail("invalid support cell");
                    }
                    if after[source].last() != Some(&i) {
                        after[source].push(i);
                        waiting[i] += 1;
                    }
                }
            }
            if waiting[i] == 0 {
                ready.push(i)
            }
        }
        let mut rows = placements.into_iter().map(Some).collect::<Vec<_>>();
        let mut ordered = Vec::with_capacity(rows.len());
        while let Some(i) = ready.pop() {
            ordered.push(rows[i].take().expect("placement dequeued once"));
            for &child in &after[i] {
                waiting[child] -= 1;
                if waiting[child] == 0 {
                    ready.push(child)
                }
            }
        }
        if ordered.len() != rows.len() {
            return fail("cyclic placement support");
        }
        Ok(ordered)
    }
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
    /// Signed brick addresses and independently verified ranges.
    pub voxels: Option<RegionalVoxelDirectory>,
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
    /// Final bridge deck indices immediately before the closing walls.
    pub deck_indices: u32,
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
    if header.tile_blocks == 0
        || !header
            .tile_blocks
            .is_multiple_of(ashfox_voxel_core::SIDE as u32)
    {
        return fail("tileBlocks must span whole voxel bricks");
    }
    if header.format != REGIONAL_INDEX_FORMAT || header.block_meters <= 0.0 {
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
        if let Some(d) = &kind.voxels {
            d.check(false)?;
        }
        kind.check_fragments(
            header
                .arrays
                .archetype
                .as_ref()
                .map_or(0, |a| a.layers.len()),
        )?;
        kind.check_targets()?;
        if let Some(batch) = &kind.batch {
            batch.check(&header.prop_pages)?;
        }
    }
    Ok(header)
}

fn read_tile(value: serde_json::Value) -> Result<RegionalTileRecord, RegionalError> {
    let tile: RegionalTileRecord = serde_json::from_value(value)?;
    check_tile(&tile)?;
    Ok(tile)
}

fn check_tile(tile: &RegionalTileRecord) -> Result<(), RegionalError> {
    if !tile.deck_indices.is_multiple_of(6)
        || tile.deck_indices > tile.closing.east.first
        || tile.level > 0 && tile.deck_indices != 0
    {
        return fail("invalid bridge deck range");
    }
    let error = tile.way_edge_error_blocks;
    if error < -1
        || i64::from(error) > 1_i64 << tile.level.min(31)
        || (tile.children == 0 || tile.level == 0) && error != 0
    {
        return fail("invalid way edge error");
    }
    check_path(&tile.pack.path)?;
    if let Some(d) = &tile.voxels {
        d.check(true)?;
    }
    if tile.pack.parts.is_some()
        || !file_digest(&tile.pack.sha256)
        || tile.pack.bytes > REGIONAL_PACK_BYTES
    {
        return fail("oversized regional pack");
    }
    for (name, range) in &tile.sections {
        let end = range.offset.checked_add(range.length);
        if !file_digest(&range.sha256)
            || range.length == 0
            || end.is_none_or(|end| end > tile.pack.bytes)
        {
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

#[derive(Default)]
struct Containers {
    seen: HashSet<String>,
    current: Option<RegionalFileRef>,
    end: u64,
}
impl Containers {
    fn finish(&self) -> Result<(), RegionalError> {
        if self.current.as_ref().is_some_and(|f| f.bytes != self.end) {
            return fail("unclaimed regional bytes");
        }
        Ok(())
    }
    fn take<'a>(
        &mut self,
        file: &RegionalFileRef,
        ranges: impl Iterator<Item = &'a RegionalRange>,
    ) -> Result<(), RegionalError> {
        if self.current.as_ref() != Some(file) {
            self.finish()?;
            if self.seen.len() >= 8192 || !self.seen.insert(file.path.clone()) {
                return fail("inconsistent regional container");
            }
            self.current = Some(file.clone());
            self.end = 0;
        }
        for r in ranges {
            if r.offset != self.end || r.length > file.bytes.saturating_sub(self.end) {
                return fail("invalid regional container range");
            }
            self.end += r.length;
        }
        Ok(())
    }
    fn tile(&mut self, tile: &RegionalTileRecord) -> Result<(), RegionalError> {
        let order = [
            "mesh",
            "height",
            "nav",
            "sub",
            "spatial",
            "placements",
            "decoration",
            "gi",
            "ray",
        ];
        if !tile.sections.contains_key("mesh")
            || tile
                .sections
                .keys()
                .any(|name| !order.contains(&name.as_str()))
        {
            return fail("invalid regional sections");
        }
        self.take(
            &tile.pack,
            order.iter().filter_map(|name| tile.sections.get(*name)),
        )?;
        if let Some(d) = &tile.voxels {
            for pack in &d.packs {
                self.take(&pack.file, pack.ranges.iter())?;
            }
        }
        Ok(())
    }
}

/// The whole index; a missing end record, root, child or a double tile is an error.
pub fn read_regional_index(text: &str) -> Result<RegionalIndex, RegionalError> {
    let mut lines = text.split('\n').filter(|line| !line.is_empty());
    let Some(first) = lines.next() else {
        return fail("is empty");
    };
    let header = read_header(first)?;
    let mut tiles: HashMap<TileKey, RegionalTileRecord> = HashMap::new();
    let mut containers = Containers::default();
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
        containers.tile(&tile)?;
        let key = tile.key();
        check_children(&tile, |k| tiles.get(&k))?;
        if tiles.insert(key, tile).is_some() {
            return fail(format!("holds tile {key} twice"));
        }
    }
    containers.finish()?;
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
