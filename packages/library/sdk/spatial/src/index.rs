//! Records of `index.jsonl`: a header, every tile after its children, then an end record.

pub(super) mod archetype;
pub(super) mod decode;
pub(super) mod interior;
pub(super) mod records;
mod validate;

use decode::{RegionalIndex, read_header, read_tile};
use records::{RegionalError, RegionalTileRecord, TileKey, fail};
use std::collections::HashMap;
use validate::{Containers, check_children};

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
