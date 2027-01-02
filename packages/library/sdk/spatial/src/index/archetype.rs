use super::{
    interior::{RegionalBox, RegionalInterior, RegionalLight},
    records::{
        RegionalError, RegionalFileRef, RegionalVoxelDirectory, check_path, fail, file_digest,
    },
};
use crate::arrays::{RegionalArraySlot, RegionalMaps};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap, HashSet};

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
    pub(super) fn check(&self, pages: &[RegionalPropPage]) -> Result<(), RegionalError> {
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

impl RegionalArchetype {
    pub fn spatial_file(&self) -> Result<&RegionalArchetypeFile, RegionalError> {
        self.files
            .iter()
            .find(|f| f.role == "spatial.json")
            .ok_or_else(|| "missing spatial archetype".into())
    }
    pub(super) fn check_targets(&self) -> Result<(), RegionalError> {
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

    pub(super) fn check_fragments(&self, layers: usize) -> Result<(), RegionalError> {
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
