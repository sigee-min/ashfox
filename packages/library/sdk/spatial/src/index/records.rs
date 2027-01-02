use serde::Deserialize;
use std::collections::{BTreeMap, HashSet};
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
pub(crate) fn file_digest(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|v| {
        v.len() == 64
            && v.bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    })
}
impl RegionalVoxelDirectory {
    pub(super) fn check(&self, shared: bool) -> Result<(), RegionalError> {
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
/// Each part of a path inside a generation: no empty part, no leading dot.
pub(crate) fn check_path(path: &str) -> Result<(), RegionalError> {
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
    /// World-scoped identity. Content and runtime epoch are deliberately separate.
    pub fn chunk_key(self, world: &str) -> String {
        format!("{world}/{self}")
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
