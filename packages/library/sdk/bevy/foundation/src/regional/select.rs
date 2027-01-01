//! Which tiles to show from a point. All in whole numbers, so that every host picks the same.

use super::TileKey;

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
fn gap(tile_blocks: u32, key: TileKey, eye: [f64; 2]) -> f64 {
    let side = (i64::from(tile_blocks) << key.level) as f64;
    let axis = |from: f64, at: i32| {
        let low = f64::from(at) * side;
        (low - from).max(from - (low + side)).max(0.)
    };
    axis(eye[0], key.x).max(axis(eye[1], key.z))
}

/// Blocks the eye can move away before a tile stops giving way to its children.
fn slack(
    tile_blocks: u32,
    key: TileKey,
    (error, way): (u32, i32),
    eye: [f64; 2],
    reach: u32,
    pixels_per_block: impl FnOnce() -> f64,
) -> f64 {
    let exact = way == 0 || (way > 0 && f64::from(way) * pixels_per_block() <= 1.0);
    if !exact {
        return f64::INFINITY;
    }
    (i64::from(error) * i64::from(reach)) as f64 - gap(tile_blocks, key, eye)
}

/// The least of that over the tiles above the finest `tile`: how near it is to going.
pub fn regional_fine_slack(
    start: RegionalRoots<'_>,
    node: impl Fn(TileKey) -> Option<(u8, u32, i32)>,
    tile: TileKey,
    eye: [f64; 2],
    reach: u32,
    pixels_per_block: impl Fn(TileKey) -> f64,
) -> f64 {
    (1..=start.root_level)
        .map(|level| {
            let side = 1 << level;
            let key = TileKey::new(level, tile.x.div_euclid(side), tile.z.div_euclid(side));
            let (_, error, way) = node(key).unwrap_or_default();
            slack(start.tile_blocks, key, (error, way), eye, reach, || {
                pixels_per_block(key)
            })
        })
        .fold(f64::INFINITY, f64::min)
}

/// The tiles to show from `eye`, in whole blocks: a tile gives way to its children while it stands
/// closer than `reach` blocks per tick or when its way error cannot be proven within a pixel.
/// `node` answers child mask, error ticks and way edge error in blocks.
pub fn select_regional_tiles(
    start: RegionalRoots<'_>,
    node: impl Fn(TileKey) -> Option<(u8, u32, i32)>,
    eye: [i64; 2],
    reach: u32,
    pixels_per_block: impl Fn(TileKey) -> f64,
) -> Vec<TileKey> {
    let mut shown = Vec::new();
    let mut open: Vec<TileKey> = start
        .roots
        .iter()
        .rev()
        .map(|[x, z]| TileKey::new(start.root_level, *x, *z))
        .collect();
    while let Some(key) = open.pop() {
        let (children, error, way_edge_error_blocks) = node(key).unwrap_or_default();
        let at = eye.map(|v| v as f64);
        let cost = (error, way_edge_error_blocks);
        let near = slack(start.tile_blocks, key, cost, at, reach, || {
            pixels_per_block(key)
        }) > 0.;
        let finer = key.children(children).collect::<Vec<_>>();
        if finer.is_empty() || !near {
            shown.push(key);
        } else {
            open.extend(finer.into_iter().rev());
        }
    }
    shown
}
