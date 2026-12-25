//! Records of `index.jsonl`: a header, every tile after its children, then an end record.

use super::arrays::{RegionalArrays, RegionalMaps};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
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

/// A lamp of a design. The light of a world is this moved by one placement.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RegionalLight {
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
    /// Number of its archetype in the header.
    pub archetype: usize,
    /// Where its pivot stands, in blocks from the pivot of the building.
    pub position: [f64; 3],
    /// Yaw in degrees about +Y, in the frame of the building.
    pub rotation: f64,
}

/// What is inside a building besides the batches of its `interior.glb`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegionalInterior {
    /// The models standing in it.
    pub props: Vec<RegionalProp>,
}

/// What placements and flights share.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct RegionalArchetype {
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
    /// Water levels in the tile, ascending.
    pub water: Vec<i32>,
    /// Triangles of its mesh.
    pub triangles: u64,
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
    let insides = header.archetypes.iter().filter_map(|a| a.interior.as_ref());
    if insides.flat_map(|i| &i.props).any(|p| p.archetype >= kinds) {
        return fail("a prop names no archetype");
    }
    Ok(header)
}

fn read_tile(value: serde_json::Value) -> Result<RegionalTileRecord, RegionalError> {
    let tile: RegionalTileRecord = serde_json::from_value(value)?;
    check_path(&tile.pack.path)?;
    for (name, range) in &tile.sections {
        let end = range.offset.checked_add(range.length);
        if range.length == 0 || end.is_none_or(|end| end > tile.pack.bytes) {
            return fail(format!("{}.{name} runs past its pack", tile.key()));
        }
    }
    Ok(tile)
}

/// The whole index; a missing end record, root, child or a double tile is an error.
pub fn read_regional_index(text: &str) -> Result<RegionalIndex, RegionalError> {
    let mut lines = text.split('\n').filter(|line| !line.is_empty());
    let Some(first) = lines.next() else {
        return fail("is empty");
    };
    let header = read_header(first)?;
    let mut tiles = HashMap::new();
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
        if let Some(lost) = key.children(tile.children).find(|c| !tiles.contains_key(c)) {
            return fail(format!("misses {lost} under {key}"));
        }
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
