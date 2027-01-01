//! Turns the sections of a tile into what a world asks and, with a renderer, draws. Nothing the
//! pack holds is computed again.

use super::query::{RegionalGroundData, RegionalSubSpan};
use super::source::RegionalSections;
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement, RegionalTileRecord};
use std::sync::Arc;

/// Sections a world asks; a renderer adds its own.
pub(crate) const QUERY_SECTIONS: [&str; 4] = ["height", "nav", "sub", "placements"];

/// One loaded tile.
pub(crate) struct RegionalTile {
    pub(crate) ground: Arc<RegionalGroundData>,
    #[cfg(feature = "render")]
    pub(crate) picture: Option<super::draw::TilePicture>,
    /// The ground shown under the plants of the finest children, for as long as the tile.
    #[cfg(feature = "render")]
    pub(crate) feet: super::draw::Feet,
    /// Bytes the tile holds once uploaded.
    pub(crate) bytes: u64,
}

/// `ASUB` v1 with one cell per column: 12 header bytes, then 12 bytes per floor.
fn read_sub(bytes: &[u8], data: &mut RegionalGroundData) -> Result<(), String> {
    let bad = || "malformed sub section".to_owned();
    let (head, records) = bytes.split_at_checked(12).ok_or_else(bad)?;
    let count = u32::from_le_bytes([head[8], head[9], head[10], head[11]]) as usize;
    let (records, rest) = records.as_chunks::<12>();
    let header = head[..4] == *b"ASUB" && head[4..8] == [1, 0, 1, 0];
    if !header || records.len() != count || !rest.is_empty() {
        return Err(bad());
    }
    for r in records {
        let metres =
            |at: usize| f64::from(f32::from_le_bytes([r[at], r[at + 1], r[at + 2], r[at + 3]]));
        let span = RegionalSubSpan {
            walkable: r[2] & 1 != 0,
            sky_access: f64::from(r[3]) / 255.0,
            floor_y: metres(4),
            ceiling_y: metres(8),
        };
        let cell = u32::from(u16::from_le_bytes([r[0], r[1]]));
        data.sub.entry(cell).or_default().push(span);
    }
    Ok(())
}

pub(super) fn read_ground(
    record: &RegionalTileRecord,
    header: &RegionalHeader,
    sections: &RegionalSections,
) -> Result<RegionalGroundData, String> {
    if record.voxels.is_some() != record.sections.contains_key("height") {
        return Err("invalid voxel directory ownership".into());
    }
    let mut data = RegionalGroundData::default();
    if record.level > 0 {
        return Ok(data);
    }
    // Bounds are whole finest tiles, with the upper edges excluded.
    let b = header.bounds;
    let x = b.min_tx..b.max_tx;
    let z = b.min_tz..b.max_tz;
    if !x.is_empty() && !z.is_empty() && (!x.contains(&record.x) || !z.contains(&record.z)) {
        if record.sections.len() != 1 || !record.sections.contains_key("mesh") {
            return Err("an outer ring tile must contain only a mesh".to_owned());
        }
        return Ok(data);
    }
    let cells = (header.tile_blocks as usize).pow(2);
    let height = sections.get("height").filter(|h| h.len() == cells * 2);
    let height = height.ok_or("a finest tile needs a height per column")?;
    data.height = height
        .as_chunks::<2>()
        .0
        .iter()
        .map(|&pair| i16::from_le_bytes(pair))
        .collect();
    let nav = sections.get("nav").filter(|n| n.len() == cells.div_ceil(8));
    data.nav = nav.ok_or("a finest tile needs a bit per column")?.to_vec();
    if let Some(sub) = sections.get("sub") {
        read_sub(sub, &mut data)?;
    }
    Ok(data)
}

pub(crate) use ashfox_spatial::read_list;

/// The tile without its picture.
pub(crate) fn read_tile(
    header: &RegionalHeader,
    record: &RegionalTileRecord,
    sections: &RegionalSections,
) -> Result<RegionalTile, String> {
    let mut ground = read_ground(record, header, sections)?;
    ground.placements = read_list(sections.get("placements"))?;
    let known = |p: &RegionalPlacement| p.archetype < header.archetypes.len() && p.turn < 4;
    if !ground.placements.iter().all(known) {
        return Err("a placement names no archetype".to_owned());
    }
    let bytes = ground.height.len() * 2 + ground.nav.len();
    Ok(RegionalTile {
        ground: Arc::new(ground),
        #[cfg(feature = "render")]
        picture: None,
        #[cfg(feature = "render")]
        feet: Default::default(),
        bytes: bytes as u64,
    })
}
