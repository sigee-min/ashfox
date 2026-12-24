//! Which tiles to show from a point. All in whole numbers, so that every host picks the same.

use super::index::TileKey;

/// Where a selection starts.
#[derive(Debug, Clone, Copy)]
pub struct RegionalRoots<'a> {
    /// Blocks along a finest tile.
    pub tile_blocks: u32,
    /// Level of the roots.
    pub root_level: u32,
    /// Coordinates of the root tiles.
    pub roots: &'a [[i32; 2]],
}

/// Blocks from `eye` to the square of a tile, along the longer axis.
fn gap(tile_blocks: u32, key: TileKey, eye: [i64; 2]) -> i64 {
    let side = i64::from(tile_blocks) << key.level;
    let axis = |from: i64, at: i32| {
        let low = i64::from(at) * side;
        (low - from).max(from - (low + side)).max(0)
    };
    axis(eye[0], key.x).max(axis(eye[1], key.z))
}

/// The tiles to show from `eye`, in whole blocks: a tile gives way to its children while it stands
/// closer than `reach` blocks for each tick it may be off. `node` answers the child mask and the
/// error in ticks of a tile; a tile it does not know is shown as it stands.
pub fn select_regional_tiles(
    start: RegionalRoots<'_>,
    node: impl Fn(TileKey) -> Option<(u8, u32)>,
    eye: [i64; 2],
    reach: u32,
) -> Vec<TileKey> {
    let mut shown = Vec::new();
    let mut open: Vec<TileKey> = start
        .roots
        .iter()
        .rev()
        .map(|[x, z]| TileKey::new(start.root_level, *x, *z))
        .collect();
    while let Some(key) = open.pop() {
        let (children, error) = node(key).unwrap_or_default();
        let near = gap(start.tile_blocks, key, eye) < i64::from(error) * i64::from(reach);
        let finer = key.children(children).collect::<Vec<_>>();
        if finer.is_empty() || !near {
            shown.push(key);
        } else {
            open.extend(finer.into_iter().rev());
        }
    }
    shown
}
