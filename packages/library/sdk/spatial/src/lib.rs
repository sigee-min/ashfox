//! Renderer-free regional generation reader and spatial queries.
mod arrays;
mod directory;
mod game;
mod index;
mod movement;
mod sha256;
pub mod spatial;
pub use arrays::{
    RegionalArrays, RegionalGlow, RegionalLayer, RegionalMaps, RegionalTextureArray, SurfaceFamily,
};
pub use directory::*;
pub use game::*;
pub use index::{
    Box16, LightAppearance, OpeningKind, REGIONAL_INDEX_FILE, REGIONAL_INDEX_FORMAT,
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalArchetypeFile, RegionalBatch, RegionalBounds, RegionalBox, RegionalBrick,
    RegionalBrickPack, RegionalClosing, RegionalClusterRun, RegionalDecoration, RegionalDrawRange,
    RegionalError, RegionalExtent, RegionalFileRef, RegionalFlight, RegionalFragment,
    RegionalFragments, RegionalHeader, RegionalIndex, RegionalInterior, RegionalLight,
    RegionalLightMember, RegionalPlacement, RegionalPoint, RegionalPropLayer, RegionalPropPage,
    RegionalRange, RegionalRevision, RegionalSupport, RegionalTarget, RegionalTileRecord,
    RegionalVoxelDirectory, RoomEmitter, RoomOpeningRecord, RoomSurface, RoomWall,
    StructureRoomRecord, TileKey, fail, read_regional_index,
};
pub use movement::{RegionalCell, RegionalGroundFn, RegionalWay, find_regional_way, flood};
pub use sha256::sha256_hex;

pub mod voxels;
use std::{collections::BTreeMap, ops::Range, sync::Arc};
/// A host schedules the reads, the linker chooses the necessary slices.
pub trait Delivery {
    type Failure: From<String> + From<&'static str>;
    fn generation(&self) -> &str;
    fn blocks(&self) -> PackBlocks;
    fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> impl Future<Output = Result<RegionalSections, Self::Failure>>;
    fn voxel_ranges(
        &self,
        d: &RegionalVoxelDirectory,
        needed: &[bool],
    ) -> impl Future<Output = Result<Vec<Option<Vec<u8>>>, Self::Failure>>;
}
pub fn read_list<T: serde::de::DeserializeOwned>(bytes: Option<&[u8]>) -> Result<Vec<T>, String> {
    bytes.map_or_else(
        || Ok(Vec::new()),
        |bytes| serde_json::from_slice(bytes).map_err(|e| e.to_string()),
    )
}
/// The wanted sections of one tile.
pub struct RegionalSections {
    bytes: Arc<Vec<u8>>,
    ranges: BTreeMap<String, Range<usize>>,
}

impl RegionalSections {
    pub fn get(&self, name: &str) -> Option<&[u8]> {
        self.bytes.get(self.ranges.get(name)?.clone())
    }
}

/// Bytes from the start of its pack that reading `names` of a tile takes.
pub fn prefix_bytes(tile: &RegionalTileRecord, names: &[&str]) -> u64 {
    let held = names.iter().filter_map(|name| tile.sections.get(*name));
    held.map(|r| r.offset + r.length).max().unwrap_or(0)
}

impl RegionalSections {
    pub fn verify(
        bytes: Arc<Vec<u8>>,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<Self, RegionalError> {
        let mut ranges = BTreeMap::new();
        for &name in names {
            let Some(range) = tile.sections.get(name) else {
                continue;
            };
            let end = range
                .offset
                .checked_add(range.length)
                .ok_or_else(|| RegionalError::Invalid(name.into()))?;
            let span = range.offset as usize..end as usize;
            let section = bytes
                .get(span.clone())
                .ok_or_else(|| RegionalError::Invalid(name.into()))?;
            verify_regional_bytes(section, &range.sha256, name)?;
            ranges.insert(name.to_owned(), span);
        }
        Ok(Self { bytes, ranges })
    }
}
mod open;
pub use open::*;
pub fn scene_id(bytes: &[u8]) -> Result<String, RegionalError> {
    #[derive(serde::Deserialize)]
    struct Scene {
        id: String,
    }
    let scene: Scene = serde_json::from_slice(bytes)?;
    if scene.id.is_empty() {
        return fail("regional world must be non-empty");
    }
    Ok(scene.id)
}
impl RegionalTileRecord {
    pub fn read_placements(
        &self,
        sections: &RegionalSections,
        h: &RegionalHeader,
    ) -> Result<Vec<RegionalPlacement>, String> {
        let rows = read_list::<RegionalPlacement>(sections.get("placements"))?;
        if rows.len() != self.placements as usize
            || rows
                .iter()
                .any(|p| p.turn >= 4 || p.archetype >= h.archetypes.len())
        {
            return Err("invalid spatial placements".into());
        }
        Ok(rows)
    }
}
impl RegionalArchetype {
    pub fn spatial_file(&self) -> Result<&RegionalArchetypeFile, RegionalError> {
        self.files
            .iter()
            .find(|f| f.role == "spatial.json")
            .ok_or_else(|| "missing spatial archetype".into())
    }
}
pub fn read_structure(bytes: &[u8], editable: bool) -> Result<spatial::SpatialBody, RegionalError> {
    let mut body = spatial::read_spatial(bytes)?;
    if editable {
        body.boxes.retain(|b| {
            b.0 != spatial::Layer::Structure
                || b.8.as_ref().is_some_and(|k| !k.starts_with("cell/"))
        })
    }
    Ok(body)
}
pub fn read_terrain(
    sections: &RegionalSections,
    voxels: bool,
    water_count: Option<usize>,
) -> Result<spatial::SpatialBody, RegionalError> {
    let mut body = spatial::read_spatial(sections.get("spatial").ok_or("missing spatial range")?)?;
    if body.media.as_ref().is_none_or(|rows| {
        rows.iter()
            .any(|m| water_count.is_some_and(|n| m.body as usize >= n))
    }) {
        return fail("invalid terrain water profile");
    }
    if voxels {
        body.boxes.retain(|b| b.0 != spatial::Layer::Terrain)
    }
    Ok(body)
}
