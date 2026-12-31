//! Renderer-free regional generation reader and spatial queries.
mod arrays;
mod directory;
mod game;
pub mod glb;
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
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, REGIONAL_PACK_BYTES,
    RegionalArchetype, RegionalArchetypeFile, RegionalBatch, RegionalBounds, RegionalBox,
    RegionalBrick, RegionalBrickPack, RegionalClosing, RegionalClusterRun, RegionalDecoration,
    RegionalDrawRange, RegionalError, RegionalExtent, RegionalFileRef, RegionalFlight,
    RegionalFragment, RegionalFragments, RegionalHeader, RegionalIndex, RegionalInterior,
    RegionalLight, RegionalLightMember, RegionalPlacement, RegionalPoint, RegionalPropLayer,
    RegionalPropPage, RegionalRange, RegionalRevision, RegionalSupport, RegionalTarget,
    RegionalTileRecord, RegionalVoxelDirectory, RoomEmitter, RoomOpeningRecord, RoomSurface,
    RoomWall, StructureRoomRecord, TileKey, fail, read_regional_index,
};
pub use movement::{RegionalCell, RegionalGroundFn, RegionalWay, find_regional_way, flood};
pub use sha256::sha256_hex;

pub mod voxels;
use std::{collections::BTreeMap, ops::Range, sync::Arc};
/// A host schedules the reads, the linker chooses the necessary slices.
pub trait Delivery {
    type Failure: From<String> + From<&'static str> + From<RegionalError>;
    fn generation(&self) -> &str;
    fn blocks(&self) -> PackBlocks;
    fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> impl Future<Output = Result<RegionalSections, Self::Failure>>;
    /// Read exactly the selected slices of one physical file, in order.
    fn read_pack(
        &self,
        file: &RegionalFileRef,
        ranges: &[&RegionalRange],
    ) -> impl Future<Output = Result<Vec<Vec<u8>>, Self::Failure>>;
}
impl From<RegionalError> for String {
    fn from(e: RegionalError) -> Self {
        e.to_string()
    }
}
impl RegionalVoxelDirectory {
    async fn read_ranges<S: Delivery>(
        &self,
        source: &S,
        needed: &[bool],
    ) -> Result<Vec<Option<Vec<u8>>>, S::Failure> {
        let mut out = Vec::with_capacity(needed.len());
        for pack in &self.packs {
            let at = out.len();
            let mask = &needed[at..at + pack.ranges.len()];
            out.resize_with(at + mask.len(), || None);
            if !mask.contains(&true) {
                continue;
            }
            let ranges: Vec<_> = pack
                .ranges
                .iter()
                .zip(mask)
                .filter_map(|(r, &want)| want.then_some(r))
                .collect();
            let bytes = source.read_pack(&pack.file, &ranges).await?;
            if bytes.len() != ranges.len() {
                return Err("missing brick ranges".into());
            }
            let slots = out[at..]
                .iter_mut()
                .zip(mask)
                .filter_map(|(slot, &want)| want.then_some(slot));
            for ((slot, range), data) in slots.zip(ranges).zip(bytes) {
                if data.len() as u64 != range.length {
                    return Err("invalid brick length".into());
                }
                verify_regional_bytes(&data, &range.sha256, &pack.file.path)?;
                *slot = Some(data);
            }
        }
        Ok(out)
    }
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

/// Smallest contiguous read covering all requested sections.
pub fn section_span(tile: &RegionalTileRecord, names: &[&str]) -> (u64, u64) {
    let mut held = names.iter().filter_map(|name| tile.sections.get(*name));
    let Some(first) = held.next() else {
        return (0, 0);
    };
    let (start, end) = held.fold(
        (first.offset, first.offset + first.length),
        |(start, end), r| (start.min(r.offset), end.max(r.offset + r.length)),
    );
    (start, end - start)
}

impl RegionalSections {
    pub fn verify(
        bytes: Arc<Vec<u8>>,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<Self, RegionalError> {
        let (start, _) = section_span(tile, names);
        let mut ranges = BTreeMap::new();
        for &name in names {
            let Some(range) = tile.sections.get(name) else {
                continue;
            };
            let end = range
                .offset
                .checked_add(range.length)
                .ok_or_else(|| RegionalError::Invalid(name.into()))?;
            let span = (range.offset - start) as usize..(end - start) as usize;
            let section = bytes
                .get(span.clone())
                .ok_or_else(|| RegionalError::Invalid(name.into()))?;
            verify_regional_bytes(
                section,
                &range.sha256,
                &format!("{} {name}", tile.pack.path),
            )?;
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
