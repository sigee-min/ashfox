//! Answers about one column of a regional world from the shown finest tile that holds it.
//!
//! A coarse tile never answers: without the finest one the answer is unknown. Points are metres
//! from the terrain centre.

use ashfox_bevy_foundation::regional::{
    RegionalCell, RegionalHeader, RegionalPlacement, RegionalWay, TileKey, find_regional_way,
};
use bevy::ecs::resource::Resource;
use bevy::math::DVec3;
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

const MIN_HEADROOM_M: f64 = 1.5;

/// A clear floor of a column.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionalSubSpan {
    /// Whether an actor may stand on it.
    pub walkable: bool,
    /// Share of the sky it sees, 0 to 1.
    pub sky_access: f64,
    /// Floor in metres.
    pub floor_y: f64,
    /// Ceiling in metres.
    pub ceiling_y: f64,
}

/// The ground of one finest tile.
#[derive(Debug, Clone, Default)]
pub struct RegionalGroundData {
    /// Half-block ticks, `z * tileBlocks + x`.
    pub height: Vec<i16>,
    /// A walkable bit per column, low bit first.
    pub nav: Vec<u8>,
    /// Additional floors by column.
    pub sub: BTreeMap<u32, Vec<RegionalSubSpan>>,
    /// What stands on the tile, including the homes of actors.
    pub placements: Vec<RegionalPlacement>,
}

impl RegionalGroundData {
    fn walkable(&self, cell: usize) -> Option<bool> {
        Some(self.nav.get(cell >> 3)? >> (cell & 7) & 1 == 1)
    }
}

/// Floor and ceiling of the space over one column.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RegionalVerticalSpan {
    /// Floor in metres.
    pub floor_y: f64,
    /// Ceiling in metres, infinite under open sky.
    pub ceiling_y: f64,
    /// Whether it is a basement.
    pub subterranean: bool,
    /// Share of the sky it sees, 0 to 1.
    pub sky_access: f64,
}

/// A way found over the loaded ground, or why there is none.
#[derive(Debug, Clone, PartialEq)]
pub enum RegionalPath {
    /// The centres of the cells walked, from start to end.
    Found(Vec<DVec3>),
    /// The loaded ground holds no way.
    NoPath,
    /// The loaded ground or the bound of the search does not tell.
    Unavailable,
}

/// The ground of the shown finest tiles of the regional world.
#[derive(Resource, Default)]
pub struct AshfoxRegionalGround {
    block_meters: f64,
    tile_blocks: i64,
    floor_tick: i32,
    /// The finest tiles of the open world: lowest X and Z, then one past the highest.
    world: Option<[[i64; 2]; 2]>,
    tiles: HashMap<[i32; 2], Arc<RegionalGroundData>>,
    cells: Option<Arc<super::spatial::Cells>>,
    // Absolute half-block ticks of committed edits. Both terrain and placed
    // cells can change support and clearance at any storey.
    changed: HashMap<[i64; 2], BTreeMap<i32, bool>>,
}

impl AshfoxRegionalGround {
    pub(crate) fn open(
        &mut self,
        header: &RegionalHeader,
        cells: Option<Arc<super::spatial::Cells>>,
    ) {
        self.cells = cells;
        self.changed.clear();
        let bounds = header.bounds;
        self.block_meters = header.block_meters;
        self.floor_tick = header.floor_tick;
        self.tile_blocks = i64::from(header.tile_blocks);
        self.world = Some([
            [bounds.min_tx.into(), bounds.min_tz.into()],
            [bounds.max_tx.into(), bounds.max_tz.into()],
        ]);
        self.tiles.clear();
    }

    pub(crate) fn show(&mut self, key: TileKey, data: Arc<RegionalGroundData>) {
        if !data.height.is_empty() {
            self.tiles.insert([key.x, key.z], data);
        }
    }

    pub(crate) fn hide(&mut self, key: TileKey) {
        if key.level == 0 {
            self.tiles.remove(&[key.x, key.z]);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.cells = None;
        self.changed.clear();
        self.world = None;
        self.tiles.clear();
    }

    /// The tile and cell of the block column `(bx, bz)`.
    fn column(&self, bx: i64, bz: i64) -> Option<(&RegionalGroundData, usize)> {
        let side = self.tile_blocks;
        let tile = [bx.checked_div_euclid(side)?, bz.checked_div_euclid(side)?];
        let tile = [i32::try_from(tile[0]).ok()?, i32::try_from(tile[1]).ok()?];
        let data = self.tiles.get(&tile)?;
        let cell = bz.rem_euclid(side) * side + bx.rem_euclid(side);
        Some((data, usize::try_from(cell).ok()?))
    }

    fn block(&self, metres: f64) -> i64 {
        (metres / self.block_meters).floor() as i64
    }

    pub(crate) fn update(
        &mut self,
        resident: &super::voxels::Resident,
        diff: &ashfox_voxel_core::WorldDiff,
    ) {
        let world = resident.snapshot();
        for change in &diff.cells {
            let (owner, cell) = (change.cell.0, change.cell.1);
            let [x, y, z] = if owner == 0 {
                [cell[0], 2 * cell[1], cell[2]]
            } else {
                let tiles = &resident.borrow_layout().tiles;
                let i = tiles.partition_point(|t| t.placement.id < owner);
                tiles[i]
                    .placement
                    .world_cell(cell)
                    .expect("committed regional cell")
            };
            let key = [x.into(), z.into()];
            if world.base(change.cell) == Ok(change.after) {
                if let Some(changes) = self.changed.get_mut(&key) {
                    changes.remove(&y);
                    if changes.is_empty() {
                        self.changed.remove(&key);
                    }
                }
            } else {
                self.changed
                    .entry(key)
                    .or_default()
                    .insert(y, Self::supports(&world, change.cell));
            }
        }
    }

    // An open leaf still occupies the cell, but does not support its centre.
    fn supports(world: &ashfox_voxel_core::World, cell: ashfox_voxel_core::Cell) -> bool {
        world
            .cell_box(cell, 0)
            .ok()
            .flatten()
            .is_some_and(|b| b.min[0] <= 0.5 && b.max[0] > 0.5 && b.min[2] <= 0.5 && b.max[2] > 0.5)
    }

    #[cfg(feature = "render")]
    pub(crate) fn edited_tiles(&self) -> impl Iterator<Item = TileKey> + '_ {
        self.changed.keys().map(|&[x, z]| {
            TileKey::new(
                0,
                x.div_euclid(self.tile_blocks) as i32,
                z.div_euclid(self.tile_blocks) as i32,
            )
        })
    }

    /// Read rain at the current commit. Only the matching projection may
    /// contribute light, and observers never wait for a projection worker.
    #[cfg(feature = "render")]
    pub fn field(
        &self,
        at: DVec3,
        light: bool,
        exterior: Option<&str>,
    ) -> ashfox_bevy_foundation::regional::acoustics::LocalField {
        use ashfox_bevy_foundation::regional::acoustics::LocalField;
        let Some(cells) = &self.cells else {
            return LocalField {
                stale: light,
                ..LocalField::default()
            };
        };
        let live = cells.live.load();
        let pin = live.snapshot();
        let [x, y, z] = (at / self.block_meters * DVec3::new(1., 2., 1.))
            .floor()
            .as_ivec3()
            .to_array();
        // Exterior lamps face away from their own shell. A separate roof
        // can still shelter them, including one added by a terrain edit.
        let attached = |id| {
            !pin.detached.contains(&id)
                && !exterior.is_some_and(|name| {
                    live.borrow_linked()
                        .owners
                        .get(&id)
                        .is_some_and(|(_, p, _)| p == name)
                })
        };
        let eye = at / self.block_meters;
        let rain = pin
            .rain_top([eye.x, eye.z], attached)
            .is_ok_and(|top| eye.y >= top);
        // Err: no projection of this commit to read. Ok(None): no light data here.
        let channels = if light {
            live.with(|r| {
                let slot = r.state.projection.try_lock().map_err(drop)?;
                let p = slot.as_ref().ok_or(())?;
                if p.revision() != pin.revision() {
                    return Err(());
                }
                p.environment_light([x, y, z], attached).map_err(drop)
            })
        } else {
            Ok(None)
        };
        let stale = channels.is_err();
        let channels = channels.ok().flatten();
        let [sky, block] = channels.unwrap_or([if rain { 255 } else { 0 }, 0]);
        LocalField {
            rain,
            sky: f64::from(sky) / 255.,
            block: f64::from(block) / 15.,
            stale,
        }
    }

    fn floor(&self, bx: i64, bz: i64) -> Option<(Option<i32>, bool)> {
        let (data, cell) = self.column(bx, bz)?;
        let ticks = i32::from(*data.height.get(cell)?);
        if !self.changed.contains_key(&[bx, bz]) {
            return Some((
                (ticks != self.floor_tick).then_some(ticks),
                data.walkable(cell)?,
            ));
        }
        let (floor, clear, _) = self.probe(bx, bz, ticks, None)?;
        Some((floor, clear))
    }
    fn probe(
        &self,
        bx: i64,
        bz: i64,
        tick: i32,
        upper: Option<f64>,
    ) -> Option<(Option<i32>, bool, f64)> {
        let changes = self.changed.get(&[bx, bz])?;
        let resident = self.cells.as_ref()?.live.load();
        let world = resident.snapshot();
        let trace = |y, dy| {
            world
                .cast(
                    [bx as f64 + 0.5, y, bz as f64 + 0.5],
                    None,
                    [0., dy, 0.],
                    1,
                    |id| !world.detached.contains(&id),
                )
                .ok()
        };
        let mut foot = f64::from(tick) * 0.5;
        while let Some(base) = [foot, foot.ceil()]
            .into_iter()
            .find(|y| changes.get(&((y * 2.) as i32)) == Some(&true))
        {
            foot = base + 1.;
        }
        let start = foot + 0.25;
        let depth = start - (f64::from(self.floor_tick) * 0.5).min(foot - 1.);
        let Some(hit) = trace(start, -depth)? else {
            return Some((None, false, f64::INFINITY));
        };
        foot = start - hit.time * depth;
        let start = foot + 0.001;
        let reach = upper.map_or(2., |end| (end - foot).max(2.));
        let ceiling = trace(start, reach)?.map_or(f64::INFINITY, |h| start + h.time * reach);
        Some((
            Some((foot * 2.).round() as i32),
            ceiling >= foot + 2.,
            ceiling,
        ))
    }
    fn spans(&self, bx: i64, bz: i64) -> Vec<RegionalSubSpan> {
        let Some((data, cell)) = self.column(bx, bz) else {
            return vec![];
        };
        let baked = data.sub.get(&(cell as u32)).map_or(&[][..], Vec::as_slice);
        let Some(changes) = self.changed.get(&[bx, bz]) else {
            return baked.to_vec();
        };
        let mut candidates = BTreeMap::new();
        let mut end = f64::NEG_INFINITY;
        for span in baked {
            candidates.insert(
                (2. * span.floor_y / self.block_meters).round() as i32,
                span.sky_access,
            );
            end = end.max(span.floor_y / self.block_meters + 1.);
        }
        for (&y, &solid) in changes {
            candidates.entry(y + 2 * i32::from(solid)).or_insert(0.);
            end = end.max(f64::from(y) * 0.5 + 1.);
        }
        let mut floors = BTreeMap::new();
        for (tick, sky) in candidates {
            if let Some((Some(y), true, ceiling)) = self.probe(bx, bz, tick, Some(end)) {
                floors.insert(
                    y,
                    RegionalSubSpan {
                        floor_y: self.tick_metres(y),
                        ceiling_y: ceiling * self.block_meters,
                        walkable: true,
                        sky_access: if ceiling.is_infinite() { 1. } else { sky },
                    },
                );
            }
        }
        floors.into_values().collect()
    }
    fn tick_metres(&self, tick: i32) -> f64 {
        f64::from(tick) * 0.5 * self.block_meters
    }

    /// Height of the surface at a point.
    fn surface(&self, x: f64, z: f64) -> Option<f64> {
        self.floor(self.block(x), self.block(z))?
            .0
            .map(|t| self.tick_metres(t))
    }

    /// The floor that answers for `y`, if one fits it better than the surface.
    fn sub_span(&self, x: f64, y: f64, z: f64, walkable: bool) -> Option<RegionalSubSpan> {
        let spans = self.spans(self.block(x), self.block(z));
        let score = |s: &RegionalSubSpan| {
            let inside = y >= s.floor_y - 0.8 && y <= s.ceiling_y + 0.35;
            let outside = if inside { 0.0 } else { 1000.0 };
            outside + (s.floor_y - y).abs()
        };
        let best = spans
            .iter()
            .filter(|s| s.ceiling_y - s.floor_y >= MIN_HEADROOM_M && (s.walkable || !walkable))
            .min_by(|a, b| score(a).total_cmp(&score(b)))?;
        let inside = y >= best.floor_y - 0.8 && y <= best.ceiling_y - 0.3;
        let closer = self
            .surface(x, z)
            .is_none_or(|top| (best.floor_y - y).abs() <= (top - y).abs());
        (inside || closer).then_some(*best)
    }

    fn span(&self, at: DVec3, walkable: bool) -> Option<RegionalVerticalSpan> {
        if let Some(sub) = self.sub_span(at.x, at.y, at.z, walkable) {
            return Some(RegionalVerticalSpan {
                floor_y: sub.floor_y,
                ceiling_y: sub.ceiling_y,
                subterranean: sub.ceiling_y.is_finite(),
                sky_access: sub.sky_access,
            });
        }
        Some(RegionalVerticalSpan {
            floor_y: self.surface(at.x, at.z)?,
            ceiling_y: f64::INFINITY,
            subterranean: false,
            sky_access: 1.0,
        })
    }

    /// The space over the column of a point, nearest its height.
    pub fn sample_vertical_span(&self, at: DVec3) -> Option<RegionalVerticalSpan> {
        self.span(at, false)
    }

    /// The surface height, or with `ref_y` the walkable floor nearest it.
    pub fn height_at(&self, x: f64, z: f64, ref_y: Option<f64>) -> Option<f64> {
        match ref_y {
            None => self.surface(x, z),
            Some(y) => self.span(DVec3::new(x, y, z), true).map(|s| s.floor_y),
        }
    }

    /// Whether an actor may stand in the column, on the floor nearest `ref_y`.
    pub fn walkable_at(&self, x: f64, z: f64, ref_y: Option<f64>) -> Option<bool> {
        if let Some(sub) = ref_y.and_then(|y| self.sub_span(x, y, z, false)) {
            return Some(sub.walkable);
        }
        Some(self.floor(self.block(x), self.block(z))?.1)
    }

    /// The placements of the shown finest tiles, in no order.
    pub fn placements(&self) -> impl Iterator<Item = &RegionalPlacement> {
        let lost = self
            .cells
            .as_ref()
            .map(|c| c.live.load().snapshot().lost.clone());
        self.tiles
            .values()
            .flat_map(|t| &t.placements)
            .filter(move |p| !lost.as_ref().is_some_and(|ids| ids.contains(&p.id)))
    }

    /// The tick of walkable ground in a block column: `Some(None)` where nobody stands, as
    /// everywhere outside the world, `None` where a tile of the world is not loaded.
    pub fn walk_tick(&self, bx: i64, bz: i64) -> Option<Option<i32>> {
        if let Some([low, high]) = self.world {
            let side = self.tile_blocks;
            let tile = [bx.div_euclid(side), bz.div_euclid(side)];
            if (0..2).any(|axis| tile[axis] < low[axis] || tile[axis] >= high[axis]) {
                return Some(None);
            }
        }
        let (tick, walkable) = self.floor(bx, bz)?;
        Some(tick.filter(|_| walkable))
    }

    // Sweep at the higher support so the two cells share the full headroom.
    fn crossing(&self, (x, z, a): RegionalCell, (u, v, b): RegionalCell) -> Option<bool> {
        let foot = f64::from(a.max(b)) * 0.5;
        let bounds = ashfox_voxel_core::Bounds {
            min: [x as f64 + 0.25, foot + 0.001, z as f64 + 0.25],
            max: [x as f64 + 0.75, foot + 1.999, z as f64 + 0.75],
        };
        let resident = self.cells.as_ref()?.live.load();
        let world = resident.snapshot();
        let hit = world
            .cast(
                bounds.min,
                Some(bounds.max),
                [(u - x) as f64, 0., (v - z) as f64],
                1,
                |id| !world.detached.contains(&id),
            )
            .ok()?;
        Some(hit.is_none())
    }

    /// Resolve endpoints to the road unless the caller stands on another floor.
    pub fn find_path(&self, from: DVec3, to: DVec3) -> RegionalPath {
        let levels = |x, z| {
            self.spans(x, z)
                .into_iter()
                .filter(|s| s.walkable)
                .map(|s| (2. * s.floor_y / self.block_meters).round() as i32)
                .collect::<Vec<_>>()
        };
        let end = |p: DVec3| {
            let at = [self.block(p.x), self.block(p.z)];
            if self
                .surface(p.x, p.z)
                .is_some_and(|h| (h - p.y).abs() <= self.block_meters)
            {
                return Some((at, None));
            }
            let tick = levels(at[0], at[1])
                .into_iter()
                .find(|&t| (self.tick_metres(t) - p.y).abs() <= self.block_meters)?;
            Some((at, Some(tick)))
        };
        let (Some(from), Some(to)) = (end(from), end(to)) else {
            return RegionalPath::Unavailable;
        };
        match find_regional_way(
            |x, z| self.walk_tick(x, z),
            from,
            to,
            levels,
            |a, b| self.crossing(a, b),
        ) {
            RegionalWay::Found(cells) => RegionalPath::Found(
                cells
                    .into_iter()
                    .map(|(x, z, tick)| {
                        DVec3::new(
                            (x as f64 + 0.5) * self.block_meters,
                            f64::from(tick) * 0.5 * self.block_meters,
                            (z as f64 + 0.5) * self.block_meters,
                        )
                    })
                    .collect(),
            ),
            RegionalWay::NoPath => RegionalPath::NoPath,
            RegionalWay::Unavailable => RegionalPath::Unavailable,
        }
    }
}
