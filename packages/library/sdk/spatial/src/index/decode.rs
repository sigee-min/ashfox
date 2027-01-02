use super::{
    archetype::{RegionalArchetype, RegionalPropPage},
    records::{
        REGIONAL_INDEX_FORMAT, RegionalError, RegionalFileRef, RegionalTileRecord, TileKey,
        check_path, fail,
    },
    validate::check_tile,
};
use crate::arrays::RegionalArrays;
use serde::Deserialize;
use std::collections::HashMap;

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
/// A complete index.
#[derive(Debug, Clone)]
pub struct RegionalIndex {
    /// Its first line.
    pub header: RegionalHeader,
    /// Every tile of the world.
    pub tiles: HashMap<TileKey, RegionalTileRecord>,
}

pub(super) fn read_header(line: &str) -> Result<RegionalHeader, RegionalError> {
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

pub(super) fn read_tile(value: serde_json::Value) -> Result<RegionalTileRecord, RegionalError> {
    let tile: RegionalTileRecord = serde_json::from_value(value)?;
    check_tile(&tile)?;
    Ok(tile)
}
