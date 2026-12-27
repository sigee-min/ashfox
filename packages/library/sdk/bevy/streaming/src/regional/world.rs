//! Owner of one open generation: its stream, what is held of its tiles and their entities.
//! Guarantees: a tile has an entity, marked [`AshfoxTile`], exactly while it is uploaded, and
//! closing the world takes every one of them with it.

use super::source::{RegionalSections, RegionalSource, prefix_bytes};
use super::stream::{RegionalStep, RegionalStream};
use super::tile::{QUERY_SECTIONS, RegionalTile, read_tile};
use ashfox_bevy_foundation::regional::{
    RegionalHeader, RegionalIndex, RegionalTileRecord, TileKey,
};
use ashfox_bevy_foundation::{AshfoxRegionalGeneration, AshfoxWorldPhase};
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
        let outside = self.view.as_ref().is_some_and(|view| {
            view.half_spaces.iter().any(|plane| {
                let normal = plane.normal().as_dvec3();
                let support = DVec3::select(normal.cmpge(DVec3::ZERO), high, low);
                normal.dot(support) * header.block_meters + f64::from(plane.d()) < 0.0
            })
        });
        (away, !outside)
    }
}

/// How a step reads and admits tiles.
#[derive(Clone, Copy)]
pub(crate) struct Drive {
    pub(crate) eye: Eye,
    pub(crate) reach: u32,
    pub(crate) still: bool,
    /// Drain decoded tiles without changing the view or read limits.
    pub(crate) flush: bool,
    /// Whether a renderer reads pictures and says when the GPU holds them.
    pub(crate) draw: bool,
}

pub(crate) struct OpenWorld {
    /// Tells the tiles of this world from those of the one it replaces.
    pub(crate) serial: u64,
    pub(super) base: ashfox_bevy_foundation::regional::RegionalRevision,
    pub(super) collision: super::spatial::Collision,
    pub(super) installed: bool,
    pub(crate) announced: bool,
    pub(crate) failure: Option<String>,
    pub(super) pending: Option<super::edits::Pending>,
    pub(super) preparing: Option<super::edits::Preparing>,
    pub(super) committed: Option<super::edits::Committed>,
    pub(super) edit_limits: (usize, usize, usize),
    pub(super) edit_error: Option<String>,
    pub(super) replaced: Vec<TileKey>,
    pub(crate) source: RegionalSource,
    pub(crate) index: Arc<RegionalIndex>,
    pub(crate) scene: Arc<[u8]>,
    #[cfg(feature = "render")]
    pub(crate) look: ashfox_bevy_look::LookManifestSection,
    pub(crate) stream: RegionalStream,
    pub(crate) prospective: Option<Eye>,
    pub(crate) reach: u32,
    /// The eye of the last step, in blocks.
    pub(crate) eye: DVec3,
    pub(crate) tiles: HashMap<TileKey, RegionalTile>,
    pub(crate) entities: HashMap<TileKey, Entity>,
    /// What this frame changed, for a renderer to follow.
    pub(crate) step: RegionalStep,
    /// What a renderer holds of the world.
    #[cfg(feature = "render")]
    pub(crate) picture: super::draw::WorldPicture,
    pub(super) reads: HashMap<TileKey, (u64, Task<Result<RegionalTile, String>>)>,
    since: Instant,
    pub(super) deadline: Option<Instant>,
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
        Self {
            serial,
            collision: Default::default(),
            installed: false,
            announced: false,
            failure: None,
            base: ashfox_bevy_foundation::regional::RegionalRevision {
                world,
                generation: serial,
                revision: 0,
                base_digest: source.generation.clone(),
            },
            pending: None,
            preparing: None,
            committed: None,
            edit_limits: (0, 0, 0),
            edit_error: None,
            replaced: Vec::new(),
            source,
            index: generation.index.clone(),
            scene: generation.scene.clone(),
            #[cfg(feature = "render")]
            look,
            stream: RegionalStream::new(generation.index.clone(), config.budget),
            prospective: None,
            reach: 0,
            eye: DVec3::ZERO,
            tiles: HashMap::new(),
            entities: HashMap::new(),
            step: RegionalStep::default(),
            #[cfg(feature = "render")]
            picture: Default::default(),
            reads: HashMap::new(),
            since,
            deadline: since.checked_add(config.timeout),
        }
    }

    /// Whether the world covers its ground on screen.
    pub(crate) fn covers(&self) -> bool {
        self.stream.shown().next().is_some()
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
        let changed = self.stream.edits.as_ref().and_then(|edits| {
            let bytes = edits.payload(&key.chunk_key(&self.base.world))?;
            let record = self.stream.record(key);
            Some((
                record.clone(),
                RegionalSections::committed(record, bytes, &names),
            ))
        });
        IoTaskPool::get().spawn(async move {
            let (record, sections) = match changed {
                Some((record, sections)) => (Some(record), sections),
                None => (None, source.sections(&index.tiles[&key], &names).await?),
            };
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    decode(
                        &index.header,
                        record.as_ref().unwrap_or_else(|| &index.tiles[&key]),
                        sections,
                        bodies,
                    )
                })
                .await
        })
    }

    /// Takes in finished reads, then carries one step of the stream out. Answers the tiles whose
    /// read failed, each with why.
    pub(crate) fn drive(&mut self, commands: &mut Commands, by: Drive) -> Vec<(TileKey, String)> {
        self.source.collect();
        self.collect_revision();
        if self.pending.is_some() {
            self.publish(by.eye.at);
            return Vec::new();
        }
        let now = self.since.elapsed();
        let done: Vec<_> = self
            .reads
            .iter_mut()
            .filter_map(|(&key, (ticket, task))| {
                block_on(poll_once(task)).map(|result| (key, *ticket, result))
            })
            .collect();
        let mut failed = Vec::new();
        for (key, ticket, result) in done {
            self.reads.remove(&key);
            let held = result.as_ref().map(|t| t.bytes).map_err(Clone::clone);
            if !self.stream.loaded(now, (key, ticket), held) {
                continue;
            }
            match result {
                Ok(tile) => _ = self.tiles.insert(key, tile),
                Err(message) => failed.push((key, message)),
            }
        }
        let movement = by.eye.at - self.eye;
        self.eye = by.eye.at;
        // A query-only server has no displayed geometry. Its coverage still
        // follows geometric reach. A renderer without a projection needs exact ways.
        self.reach = by.reach;
        self.stream.query_only = !by.draw;
        self.stream.projected = by.draw
            && by
                .eye
                .screen
                .is_some_and(|(_, size)| size.min_element() > 0.);
        if self
            .prospective
            .is_some_and(|view| view.at == by.eye.at && view.screen == by.eye.screen)
        {
            self.stream.apply = true;
            self.prospective = None;
        }
        let block = |v: f64| v.floor() as i64;
        self.stream
            .retarget([block(by.eye.at.x), block(by.eye.at.z)], by.reach, |tile| {
                by.eye.way_scale(&self.index.header, tile)
            });
        let h = &self.index.header;
        if by.draw {
            let eye = by.eye;
            self.stream.focus(super::spatial::ring(h, eye.at), |tile| {
                by.still || eye.distance(h, tile).1
            });
        }
        let predicted = Eye {
            at: by.eye.at + movement.normalize_or_zero() * f64::from(h.tile_blocks),
            view: None,
            screen: None,
        };
        let names = wanted_sections(by.draw);
        let step = self.stream.step(
            now,
            by.flush,
            |record| prefix_bytes(record, &names),
            |record| {
                let (distance, visible) = by.eye.distance(h, record);
                let ahead = predicted.distance(h, record).0 < distance;
                let error = f64::from(record.error_ticks) * 0.5;
                let projected = if error > 0.0 {
                    by.eye.way_scale(h, record) * error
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
            if self.stream.stats().budget_blocked {
                self.failure = self.stream.stats().last_error;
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
