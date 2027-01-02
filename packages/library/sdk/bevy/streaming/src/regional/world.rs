//! Owner of one open generation: its stream, what is held of its tiles and their entities.
//! Guarantees: a tile has an entity, marked [`AshfoxTile`], exactly while it is uploaded, and
//! closing the world takes every one of them with it.

use super::PinStatus;
use super::source::{RegionalSections, RegionalSource, section_span};
use super::stream::{RegionalStep, RegionalStream};
use super::tile::{QUERY_SECTIONS, RegionalTile, read_tile};
use ashfox_bevy_foundation::regional::{
    RegionalHeader, RegionalIndex, RegionalRevision, RegionalTileRecord, TileKey,
};
use ashfox_bevy_foundation::{AshfoxRegionalGeneration, AshfoxWorldPhase};
use ashfox_spatial::Delivery;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::system::Commands;
use bevy::math::DVec3;
use bevy::shape::ViewFrustum;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

/// A tile of the regional world, on the entity that holds what is drawn of it.
#[derive(Component, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AshfoxTile {
    /// The level and the address of the tile.
    pub key: TileKey,
}

/// Eye in blocks and optional camera planes in metres relative to it.
#[derive(Clone, Copy)]
pub(crate) struct Eye {
    pub(crate) at: DVec3,
    pub(crate) view: Option<ViewFrustum>,
    pub(crate) screen: Option<(bevy::math::DMat4, bevy::math::DVec2)>,
}

impl Eye {
    /// Bound the clip quotient over the displaced box, including off-axis
    /// perspective. The clip rows are linear, so extrema occur at corners.
    pub(crate) fn way_scale(&self, header: &RegionalHeader, tile: &RegionalTileRecord) -> f64 {
        let Some((m, size)) = self.screen else {
            return f64::INFINITY;
        };
        if size.min_element() <= 0.0 {
            return f64::INFINITY;
        }
        let span = f64::from(header.tile_blocks) * f64::from(1u32 << tile.level);
        let d = f64::from(tile.way_edge_error_blocks);
        let x = f64::from(tile.x) * span;
        let z = f64::from(tile.z) * span;
        let mut depth = f64::INFINITY;
        let mut radius = 0.0_f64;
        for x in [x - d, x + span + d] {
            for z in [z - d, z + span + d] {
                for y in [
                    f64::from(tile.min_tick) * 0.5 - d,
                    f64::from(tile.max_tick) * 0.5 + d,
                ] {
                    let p = (DVec3::new(x, y, z) - self.at) * header.block_meters;
                    let q = m * p.extend(1.);
                    if !q.is_finite() || q.z <= 0.0 || q.z >= q.w {
                        return f64::INFINITY;
                    }
                    depth = depth.min(q.w);
                    radius = radius.max((q.x * size.x).hypot(q.y * size.y) / q.w);
                }
            }
        }
        let a = m.row(0).truncate() * size.x;
        let b = m.row(1).truncate() * size.y;
        let (u, v) = (a.length_squared(), b.length_squared());
        let norm = ((u + v + (u - v).hypot(2. * a.dot(b))) * 0.5).sqrt();
        header.block_meters * (norm + radius * m.row(3).truncate().length()) / depth
    }

    /// Rank the box in blocks. A plane must exclude the entire box to penalize it.
    fn distance(&self, header: &RegionalHeader, tile: &RegionalTileRecord) -> (f64, bool) {
        let finest = f64::from(header.tile_blocks);
        let side = finest * f64::from(1u32 << tile.level);
        let x = f64::from(tile.x) * side;
        let z = f64::from(tile.z) * side;
        let low = DVec3::new(x, f64::from(tile.min_tick) * 0.5, z) - self.at;
        let high = DVec3::new(x + side, f64::from(tile.max_tick) * 0.5, z + side) - self.at;
        let away = DVec3::ZERO.clamp(low, high).length();
        (away, self.intersects(header, low, high))
    }
    pub(super) fn intersects(&self, header: &RegionalHeader, low: DVec3, high: DVec3) -> bool {
        self.swept_view(header, low, high, DVec3::ZERO)
    }

    // A caster reaches the frustum only if the same point of its sweep
    // satisfies all six half-spaces, up to the last cascade.
    fn swept_view(&self, header: &RegionalHeader, low: DVec3, high: DVec3, sun: DVec3) -> bool {
        let Some(view) = &self.view else {
            return true;
        };
        let (mut start, mut end) = (0.0_f64, 1.0_f64);
        for plane in &view.half_spaces {
            let normal = plane.normal().as_dvec3();
            let support = DVec3::select(normal.cmpge(DVec3::ZERO), high, low);
            let distance = normal.dot(support) * header.block_meters + f64::from(plane.d());
            let slope = normal.dot(sun);
            if slope > 0. {
                end = end.min(distance / slope);
            } else if slope < 0. {
                start = start.max(distance / slope);
            } else if distance < 0. {
                return false;
            }
            if start > end {
                return false;
            }
        }
        true
    }
}

/// How a step reads and admits tiles.
pub(crate) struct Drive {
    pub sun: Option<DVec3>,
    pub(crate) eyes: Vec<Eye>,
    pub(crate) reach: u32,
    pub(crate) still: bool,
    /// Drain decoded tiles without changing the view or read limits.
    pub(crate) flush: bool,
    /// Whether a renderer reads pictures and says when the GPU holds them.
    pub(crate) draw: bool,
}

pub(super) struct CoverRead {
    cover: super::voxels::Cover,
    task: Task<Result<super::spatial::Cells, CoverFailure>>,
}

#[derive(Clone, Debug)]
pub(crate) struct CoverFailure {
    status: PinStatus,
    pub(super) message: String,
}

impl CoverFailure {
    pub(super) fn budget(message: impl Into<String>) -> Self {
        Self {
            status: PinStatus::OverBudget,
            message: message.into(),
        }
    }

    pub(super) fn voxel(stage: &str, error: ashfox_voxel_core::Error) -> Self {
        use ashfox_voxel_core::Error;
        let message = format!("{stage}: {error:?}");
        match error {
            Error::Capacity | Error::BrickCapacity { .. } => Self::budget(message),
            _ => message.into(),
        }
    }

    pub(super) fn context(self, label: impl std::fmt::Display) -> Self {
        Self {
            message: format!("{label}: {}", self.message),
            ..self
        }
    }
}

impl From<String> for CoverFailure {
    fn from(message: String) -> Self {
        Self {
            status: PinStatus::Unavailable,
            message,
        }
    }
}
impl From<&str> for CoverFailure {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}
impl From<ashfox_spatial::RegionalError> for CoverFailure {
    fn from(error: ashfox_spatial::RegionalError) -> Self {
        match error {
            ashfox_spatial::RegionalError::Budget => Self::budget(error.to_string()),
            _ => error.to_string().into(),
        }
    }
}
impl From<CoverFailure> for String {
    fn from(error: CoverFailure) -> String {
        error.message
    }
}

pub(super) struct Rejection {
    cover: Option<super::voxels::Cover>,
    revision: RegionalRevision,
    pub(super) message: String,
}

pub(crate) struct OpenWorld {
    pub(super) base: RegionalRevision,
    pub(crate) scratch: super::voxels::Scratch,
    pub(crate) voxels: Option<Arc<super::spatial::Cells>>,
    pub(super) loading: Option<CoverRead>,
    pub(crate) cover: Option<super::voxels::Cover>,
    pub(crate) incoming: Option<(super::voxels::Cover, Arc<super::voxels::Resident>)>,
    /// The commits since the cover in flight began to load.
    pub(crate) later: Vec<ashfox_voxel_core::WorldDiff>,
    pub(super) rejected: Option<Rejection>,
    /// How far ground out of view gave way to the budget, for one set of tiles: 1 what is only
    /// kept, 2 all but what touches the eye and the support, 3 all that is not drawn already,
    /// so that the shown cover lets go of the rest, 4 as 2 once that is done. After 4 the next
    /// view starts at 2.
    short: (u8, std::collections::BTreeSet<TileKey>),
    frames: Option<Arc<super::voxels::Instances>>,
    reading_frames: Option<Task<Result<Arc<super::voxels::Instances>, CoverFailure>>>,
    pub(super) interests: Arc<std::sync::Mutex<super::spatial::Interests>>,
    pub(super) retained: std::collections::BTreeSet<TileKey>,
    pub(super) concurrency: usize,
    pub(super) epoch: u64,
    pub(super) collision: super::spatial::Collision,
    pub(super) installed: bool,
    pub(crate) announced: bool,
    pub(crate) failure: Option<String>,
    pub(crate) source: RegionalSource,
    pub(crate) index: Arc<RegionalIndex>,
    pub(crate) scene: Arc<[u8]>,
    #[cfg(feature = "render")]
    pub(crate) look: ashfox_bevy_look::LookManifestSection,
    pub(crate) stream: RegionalStream,
    pub(crate) prospective: Option<Eye>,
    pub(crate) reach: u32,
    /// Every eye of the last step.
    #[cfg(feature = "render")]
    views: Vec<Eye>,
    /// The eye of the last step, in blocks.
    pub(crate) eye: DVec3,
    pub(crate) tiles: HashMap<TileKey, RegionalTile>,
    pub(crate) entities: HashMap<TileKey, Entity>,
    /// What this frame changed, for a renderer to follow.
    pub(crate) step: RegionalStep,
    /// What a renderer holds of the world.
    #[cfg(feature = "render")]
    pub(crate) picture: super::draw::WorldPicture,
    reads: HashMap<TileKey, (u64, Task<Result<RegionalTile, String>>)>,
    since: Instant,
    pub(super) stall: super::plugin::Stall,
}

/// What is read of a tile; `draw` adds what only a renderer needs.
pub(super) fn wanted_sections(draw: bool) -> Vec<&'static str> {
    #[cfg(feature = "render")]
    if draw {
        return [&QUERY_SECTIONS[..], &super::draw::PICTURE_SECTIONS].concat();
    }
    #[cfg(not(feature = "render"))]
    let _ = draw;
    QUERY_SECTIONS.to_vec()
}

pub(super) fn decode(
    header: &RegionalHeader,
    record: &RegionalTileRecord,
    sections: RegionalSections,
    bodies: Option<usize>,
) -> Result<RegionalTile, String> {
    let tile = read_tile(header, record, &sections)?;
    #[cfg(feature = "render")]
    if let Some(count) = bodies {
        return super::draw::with_picture(header, record, &sections, tile, count);
    }
    #[cfg(not(feature = "render"))]
    let _ = bodies;
    Ok(tile)
}

impl OpenWorld {
    pub(crate) fn new(
        serial: u64,
        world: String,
        source: RegionalSource,
        generation: &AshfoxRegionalGeneration,
        #[cfg(feature = "render")] look: ashfox_bevy_look::LookManifestSection,
        config: &super::plugin::AshfoxRegionalConfig,
    ) -> Self {
        let since = Instant::now();
        let base = RegionalRevision {
            world,
            generation: serial,
            revision: 0,
            base_digest: source.generation.clone(),
        };
        Self {
            interests: Arc::new(std::sync::Mutex::new(super::spatial::Interests::new(
                &generation.index,
                config.budget,
            ))),
            retained: Default::default(),
            concurrency: 0,
            epoch: 0,
            collision: Default::default(),
            installed: false,
            announced: false,
            failure: None,
            loading: None,
            cover: None,
            incoming: None,
            later: Vec::new(),
            rejected: None,
            short: Default::default(),
            frames: None,
            reading_frames: None,
            voxels: None,
            scratch: Default::default(),
            base,
            source,
            index: generation.index.clone(),
            scene: generation.scene.clone(),
            #[cfg(feature = "render")]
            look,
            stream: RegionalStream::new(generation.index.clone(), config.budget),
            prospective: None,
            #[cfg(feature = "render")]
            views: Vec::new(),
            reach: 0,
            eye: DVec3::ZERO,
            tiles: HashMap::new(),
            entities: HashMap::new(),
            step: RegionalStep::default(),
            #[cfg(feature = "render")]
            picture: Default::default(),
            reads: HashMap::new(),
            since,
            stall: super::plugin::Stall::new(config.timeout),
        }
    }

    /// How far the plants of a finest tile stand: none as its page gives way.
    #[cfg(feature = "render")]
    pub(crate) fn plants_kept(&self, tile: TileKey) -> f32 {
        let header = &self.index.header;
        let slack = self.views.iter().map(|view| {
            let eye = [view.at.x, view.at.z];
            self.stream
                .fine_slack(tile, eye, self.reach, |t| view.way_scale(header, t))
        });
        // A page is 16 blocks: the plants shrink over the last one before theirs goes.
        (slack.fold(0., f64::max) / 16.).min(1.) as f32
    }

    /// A query-only host can publish its first collision cover without a view.
    pub(crate) fn covers(&self) -> bool {
        self.stream.shown().next().is_some()
            || (self.stream.query_only && self.stream.no_views() && self.collision.ready)
    }

    pub(super) fn water_count(&self, draw: bool) -> Option<usize> {
        #[cfg(feature = "render")]
        if draw {
            return Some(self.look.water.len());
        }
        #[cfg(not(feature = "render"))]
        let _ = draw;
        None
    }
    fn read(&self, key: TileKey, draw: bool) -> Task<Result<RegionalTile, String>> {
        let (source, index) = (self.source.clone(), self.index.clone());
        let names = wanted_sections(draw);
        let bodies = self.water_count(draw);
        IoTaskPool::get().spawn(async move {
            let sections = source.sections(&index.tiles[&key], &names).await?;
            AsyncComputeTaskPool::get()
                .spawn(async move { decode(&index.header, &index.tiles[&key], sections, bodies) })
                .await
        })
    }

    pub(super) fn rejected(&self, cover: &super::voxels::Cover) -> bool {
        self.rejected
            .as_ref()
            .is_some_and(|r| r.revision == self.base && r.cover.as_ref() == Some(cover))
    }

    pub(super) fn reject(&mut self, cover: Option<super::voxels::Cover>, reason: CoverFailure) {
        // Ground out of view gives its room before a cover is refused.
        if reason.status == PinStatus::OverBudget && cover.as_ref().is_some_and(|c| c.draw) {
            if self.short.0 < 3 {
                self.short.0 += 1;
                return;
            }
            self.short.0 = 2;
        }
        let side = self.index.header.tile_blocks as i32 / ashfox_voxel_core::SIDE as i32;
        let tile = cover.as_ref().and_then(|c| {
            c.eyes
                .first()
                .and_then(|[x, _, z]| {
                    Some(TileKey::new(
                        0,
                        x.checked_div_euclid(side)?,
                        z.checked_div_euclid(side)?,
                    ))
                })
                .or_else(|| c.pins.first().copied())
        });
        let message = format!(
            "generation {} revision {} request {tile:?}: {}",
            self.base.generation, self.base.revision, reason.message
        );
        let epoch = cover.as_ref().map_or(self.epoch, |c| c.epoch);
        let refused = self.announced && self.interests.lock().unwrap().reject(epoch, reason.status);
        if !self.announced || (cover.is_none() && !refused) {
            self.failure = Some(message);
            return;
        }
        self.rejected = Some(Rejection {
            cover,
            revision: self.base.clone(),
            message,
        });
    }

    /// A voxel leaf has no static ground mesh. Until the draw exists, even
    /// the first resident snapshot cannot authorize a terrain swap.
    #[cfg(feature = "render")]
    pub(crate) fn draw_ready(&self) -> bool {
        self.stream.query_only
            || self.voxels.is_none()
            || (self.picture.voxel_ready
                && self.picture.pages.as_ref().is_some_and(|p| p.current(self)))
    }

    fn ready_pages(&mut self, by: &Drive, predicted: Option<Eye>) -> bool {
        if !self.index.tiles.values().any(|t| t.voxels.is_some()) {
            return true;
        }
        if self.failure.is_some() {
            return false;
        }
        if self.frames.is_none() {
            let task = self.reading_frames.get_or_insert_with(|| {
                IoTaskPool::get().spawn(super::voxels::Instances::read(
                    self.source.clone(),
                    self.index.clone(),
                ))
            });
            let Some(result) = block_on(poll_once(task)) else {
                return false;
            };
            self.reading_frames = None;
            match result {
                Ok(frames) => self.frames = Some(frames),
                Err(e) => {
                    self.failure = Some(e.message);
                    return false;
                }
            }
        }
        let frames = self.frames.as_ref().unwrap();
        let keys = if by.draw {
            self.stream.coverage()
        } else {
            Default::default()
        };
        let eyes = if by.draw { by.eyes.as_slice() } else { &[] };
        if self.short.1 != keys {
            self.short = (0, keys.clone());
        }
        let near = super::voxels::Near::new(&self.index, &keys, eyes, predicted, self.short.0);
        let last: Vec<_> = (self.cover.iter())
            .chain(self.incoming.iter().map(|(cover, _)| cover))
            .chain(self.loading.iter().map(|read| &read.cover))
            .collect();
        let mut visible = std::collections::BTreeSet::new();
        let mut shadow_only = std::collections::BTreeSet::new();
        for key in &keys {
            let Some(directory) = &self.index.tiles[key].voxels else {
                continue;
            };
            for row in &directory.bricks {
                let origin = DVec3::from_array(row.at.map(|n| f64::from(n) * 16.));
                let mut views = by.eyes.iter().copied().chain(predicted);
                let held = || {
                    last.iter()
                        .any(|c| c.visible.contains(&row.at) || c.shadow_only.contains(&row.at))
                };
                if near.keeps(origin, origin + DVec3::splat(16.), held)
                    || views.clone().any(|view| {
                        let low = origin - view.at;
                        view.intersects(&self.index.header, low, low + DVec3::splat(16.))
                    })
                {
                    visible.insert(row.at);
                } else if let Some(sun) = by.sun
                    && views.any(|view| {
                        let low = origin - view.at;
                        view.swept_view(&self.index.header, low, low + DVec3::splat(16.), sun)
                    })
                {
                    shadow_only.insert(row.at);
                }
            }
        }
        let brick = |eye: Eye| (eye.at / 16.).floor().as_ivec3().to_array();
        let mut parts = std::collections::BTreeMap::new();
        let drawn = |id: &str, part: &str| {
            (last.iter().filter_map(|c| c.parts.get(id))).any(|(_, parts)| parts.contains(part))
        };
        let structures = frames
            .0
            .iter()
            .map(|(&id, (_, row, _))| {
                let bricks = |at| {
                    (last.iter().filter_map(|c| c.structures.get(&id)))
                        .any(|view| view.visible.contains(&at))
                };
                let model = &self.index.header.archetypes[row.archetype];
                let view = super::voxels::local_view(
                    row,
                    model,
                    &self.index.header,
                    &keys,
                    eyes,
                    predicted,
                    &near,
                    (&bricks, &|part| drawn(&row.id, part)),
                );
                if by.draw && !view.fragments.is_empty() {
                    parts.insert(row.id.clone(), (row.archetype, view.fragments.clone()));
                }
                (id, view)
            })
            .collect();
        if by.draw {
            for row in &frames.1 {
                let model = &self.index.header.archetypes[row.archetype];
                let view = super::voxels::local_view(
                    row,
                    model,
                    &self.index.header,
                    &keys,
                    eyes,
                    predicted,
                    &near,
                    (&|_| false, &|part| drawn(&row.id, part)),
                );
                if !view.fragments.is_empty() {
                    parts.insert(row.id.clone(), (row.archetype, view.fragments));
                }
            }
        }
        let mut cover = super::voxels::Cover {
            draw: by.draw,
            structures,
            shadow_only: Arc::new(shadow_only),
            parts,
            eyes: eyes.iter().copied().map(brick).collect(),
            pins: self.retained.clone(),
            epoch: self.epoch,
            keys,
            visible,
            ahead: predicted.filter(|_| by.draw).map(brick),
        };
        if self.short.0 == 3
            && let Some(shown) = &self.cover
        {
            let held = |at: &_| shown.visible.contains(at) || shown.shadow_only.contains(at);
            cover.visible.retain(held);
            Arc::make_mut(&mut cover.shadow_only).retain(held);
            for (id, view) in &mut cover.structures {
                let old = shown.structures.get(id);
                view.visible
                    .retain(|at| old.is_some_and(|o| o.visible.contains(at)));
            }
        }
        if self.rejected(&cover) {
            return false;
        }
        self.rejected = None;
        // A load in flight lands before the newer one starts. A walking eye changes
        // the wanted cover faster than any cover loads.
        let admits = |held: &super::voxels::Cover| {
            held.draw == cover.draw && held.epoch == cover.epoch && held.pins == cover.pins
        };
        if self.loading.as_ref().is_some_and(|r| !admits(&r.cover)) {
            self.loading = None;
        }
        if let Some((pending, _)) = &self.incoming {
            if admits(pending) {
                return false;
            }
            self.incoming = None;
        }
        if self.voxels.is_some() && !self.collision.prepared(&self.retained) {
            return false;
        }
        if let Some(job) = &mut self.loading {
            let Some(result) = block_on(poll_once(&mut job.task)) else {
                return false;
            };
            let loaded = self.loading.take().unwrap().cover;
            let cells = match result {
                Ok(c) => c,
                Err(why) => {
                    self.reject(Some(loaded), why);
                    return false;
                }
            };
            if self.interests.lock().unwrap().epoch != loaded.epoch
                || !self.follow(&cells.live.load())
            {
                return false;
            }
            if let Some(old) = &self.voxels {
                let resident = cells.live.into_inner();
                if by.draw {
                    self.incoming = Some((loaded, resident));
                    return false;
                }
                old.live.store(resident);
            } else {
                self.voxels = Some(Arc::new(cells));
            }
            let current = loaded == cover;
            self.cover = Some(loaded);
            return current;
        }
        #[cfg(feature = "render")]
        let behind = self.picture.projection.behind();
        #[cfg(not(feature = "render"))]
        let behind = false;
        if !behind && self.cover.as_ref() == Some(&cover) {
            let slim = self.short.0 == 3;
            self.short.0 = if slim { 4 } else { self.short.0.min(2) };
            return !slim;
        }
        let task = super::voxels::load(
            self.source.clone(),
            self.index.clone(),
            self.base.clone(),
            cover.clone(),
            frames.clone(),
            self.voxels.clone(),
        );
        self.later.clear();
        self.loading = Some(CoverRead { cover, task });
        false
    }

    /// Brings a replacement cover to the committed revision. False when it refuses a commit.
    pub(crate) fn follow(&self, cover: &super::voxels::Resident) -> bool {
        let revision = || cover.snapshot().revision().revision;
        for diff in &self.later {
            if diff.base == revision() && cover.follow(diff).is_err() {
                return false;
            }
        }
        revision() == self.base.revision
    }

    /// Keeps a commit for the cover in flight. One past the edit budget, or a
    /// restored cut, discards that cover instead.
    pub(crate) fn record(&mut self, diff: &ashfox_voxel_core::WorldDiff) {
        if self.loading.is_none() && self.incoming.is_none() {
            return;
        }
        let held: usize = self.later.iter().map(|d| d.cells.len()).sum();
        if diff.restored || held + diff.cells.len() > super::voxels::BUDGET.edits {
            (self.loading, self.incoming) = (None, None);
            self.later.clear();
            return;
        }
        self.later.push(ashfox_voxel_core::WorldDiff {
            generation: diff.generation,
            base: diff.base,
            result: diff.result,
            bricks: diff.bricks.clone(),
            cells: diff.cells.clone(),
            cues: Vec::new(),
            restored: false,
        });
    }

    pub(crate) fn drive(&mut self, commands: &mut Commands, by: Drive) -> Vec<(TileKey, String)> {
        self.source.collect();
        let now = self.since.elapsed();
        let mut failed = Vec::new();
        self.reads.retain(|&key, (ticket, task)| {
            let Some(result) = block_on(poll_once(task)) else {
                return true;
            };
            let held = result.as_ref().map(|t| t.bytes).map_err(Clone::clone);
            if self.stream.loaded(now, (key, *ticket), held) {
                match result {
                    Ok(tile) => _ = self.tiles.insert(key, tile),
                    Err(message) => failed.push((key, message)),
                }
            }
            false
        });
        let h = &self.index.header;
        let views = by
            .eyes
            .iter()
            .filter_map(|v| {
                let cell = (v.at / f64::from(h.tile_blocks)).floor().as_ivec3();
                let b = h.bounds;
                ((b.min_tx..b.max_tx).contains(&cell.x) && (b.min_tz..b.max_tz).contains(&cell.z))
                    .then_some([cell.x, cell.z])
            })
            .collect();
        {
            let mut book = self.interests.lock().unwrap();
            if let Err(reason) = book.observe(views) {
                self.failure = Some(format!("spatial interest: {reason:?}"));
            }
            if self.epoch != book.epoch {
                self.rejected = None;
                self.epoch = book.epoch;
                self.concurrency = book.plan.concurrency;
                self.retained = book
                    .plan
                    .retained
                    .iter()
                    .map(|&[x, z]| TileKey::new(0, x, z))
                    .collect();
                self.collision.ready = false;
            }
        }
        self.reach = by.reach;
        #[cfg(feature = "render")]
        self.views.clone_from(&by.eyes);
        self.stream.query_only = !by.draw;
        self.stream.projected = by.draw
            && by
                .eyes
                .iter()
                .all(|eye| eye.screen.is_some_and(|(_, size)| size.min_element() > 0.));
        let previous = self.eye;
        if let [eye] = by.eyes.as_slice() {
            self.eye = eye.at;
        }
        if self
            .prospective
            .is_some_and(|p| by.eyes.iter().any(|v| v.at == p.at && v.screen == p.screen))
        {
            self.stream.apply = true;
            self.prospective = None;
        }
        let positions: Vec<_> = by
            .eyes
            .iter()
            .map(|eye| [eye.at.x.floor() as i64, eye.at.z.floor() as i64])
            .collect();
        let scale = |tile: &RegionalTileRecord| {
            by.eyes
                .iter()
                .map(|v| v.way_scale(h, tile))
                .fold(0., f64::max)
        };
        self.stream.retarget(&positions, by.reach, scale);
        if by.draw {
            self.stream.focus(
                by.eyes
                    .iter()
                    .flat_map(|eye| super::spatial::ring(h, eye.at)),
                |tile| by.still || by.eyes.iter().any(|v| v.distance(h, tile).1),
            );
        }
        let predicted = self.prospective.or_else(|| match by.eyes.as_slice() {
            [eye] if eye.at != previous => Some(Eye {
                at: eye.at + (eye.at - previous).normalize_or_zero() * f64::from(h.tile_blocks),
                ..*eye
            }),
            _ => None,
        });
        if !self.ready_pages(&by, predicted) {
            return failed;
        }
        #[cfg(feature = "render")]
        if !self.draw_ready() {
            return failed;
        }
        let h = &self.index.header;
        let names = wanted_sections(by.draw);
        let step = self.stream.step(
            now,
            by.flush,
            |record| section_span(record, &names).1,
            |record| {
                let (distance, visible) = by
                    .eyes
                    .iter()
                    .map(|v| v.distance(h, record))
                    .fold((f64::INFINITY, false), |(a, b), (d, v)| (a.min(d), b || v));
                let ahead = predicted.is_some_and(|p| p.distance(h, record).0 < distance);
                let error = f64::from(record.error_ticks) * 0.5;
                let projected = if error > 0.0 {
                    by.eyes
                        .iter()
                        .map(|v| v.way_scale(h, record))
                        .fold(0., f64::max)
                        * error
                } else {
                    0.0
                };
                (!ahead, !visible, -projected, distance)
            },
        );
        for key in &step.release {
            self.reads.remove(key);
            self.tiles.remove(key);
            if let Some(entity) = self.entities.remove(key) {
                commands.entity(entity).try_despawn();
            }
        }
        for &(key, ticket) in &step.request {
            let task = self.read(key, by.draw);
            self.reads.insert(key, (ticket, task));
        }
        for &key in &step.upload {
            let scope = DespawnOnExit(AshfoxWorldPhase::Active);
            let entity = commands.spawn((AshfoxTile { key }, scope)).id();
            self.entities.insert(key, entity);
            if !by.draw {
                self.stream.ready(key);
            }
        }
        if !self.announced {
            if let Some((key, why)) = failed.iter().find(|(k, _)| self.stream.required(*k)) {
                self.failure = Some(format!("required tile {key:?}: {why}"));
            }
            if let Some(message) = self.stream.budget_error() {
                self.failure = Some(message);
            }
        }
        self.step = step;
        failed
    }

    /// Drops every entity of the world.
    pub(crate) fn close(self, commands: &mut Commands) {
        for entity in self.entities.into_values() {
            commands.entity(entity).try_despawn();
        }
        #[cfg(feature = "render")]
        self.picture.close(commands);
    }
}
