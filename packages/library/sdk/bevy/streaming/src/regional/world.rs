//! Owner of one open generation: its stream, what is held of its tiles and their entities.
//! Guarantees: a tile has an entity, marked [`AshfoxTile`], exactly while it is uploaded, and
//! closing the world takes every one of them with it.

use super::source::{RegionalSource, prefix_bytes};
use super::stream::{RegionalBudget, RegionalStep, RegionalStream};
use super::tile::{QUERY_SECTIONS, RegionalTile, read_tile};
use ashfox_bevy_foundation::regional::{RegionalIndex, RegionalTileRecord, TileKey};
use ashfox_bevy_foundation::{AshfoxRegionalGeneration, AshfoxWorldPhase};
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::system::Commands;
use bevy::math::{DVec3, Vec3};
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

/// The eye in blocks and the way it looks along X and Z.
#[derive(Clone, Copy)]
pub(crate) struct Eye {
    pub(crate) at: DVec3,
    pub(crate) forward: Vec3,
}

impl Eye {
    /// Nearer tiles first, those behind half as urgent.
    fn rank(self, tile_blocks: u32, tile: &RegionalTileRecord) -> f64 {
        let side = f64::from(tile_blocks) * f64::from(1u32 << tile.level);
        let low = [f64::from(tile.x) * side, f64::from(tile.z) * side];
        let gap = |from: f64, low: f64| (low - from).max(from - low - side).max(0.0);
        let away = gap(self.at.x, low[0]).hypot(gap(self.at.z, low[1]));
        let to = [
            low[0] + side / 2.0 - self.at.x,
            low[1] + side / 2.0 - self.at.z,
        ];
        let ahead = to[0] * f64::from(self.forward.x) + to[1] * f64::from(self.forward.z);
        if ahead < 0.0 && away > 0.0 {
            away * 2.0 + side
        } else {
            away
        }
    }
}

/// How a step reads and admits tiles.
#[derive(Clone, Copy)]
pub(crate) struct Drive {
    pub(crate) eye: Eye,
    pub(crate) reach: u32,
    /// Lifts the upload bounds.
    pub(crate) still: bool,
    /// Whether a renderer reads pictures and says when the GPU holds them.
    pub(crate) draw: bool,
}

pub(crate) struct OpenWorld {
    /// Tells the tiles of this world from those of the one it replaces.
    #[cfg(feature = "render")]
    pub(crate) serial: u64,
    pub(crate) source: RegionalSource,
    pub(crate) index: Arc<RegionalIndex>,
    pub(crate) scene: Arc<[u8]>,
    pub(crate) stream: RegionalStream,
    /// The eye of the last step, in blocks.
    #[cfg(feature = "render")]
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
}

/// What is read of a tile; `draw` adds what only a renderer needs.
fn wanted_sections(draw: bool) -> Vec<&'static str> {
    #[cfg(feature = "render")]
    if draw {
        return [&QUERY_SECTIONS[..], &super::draw::PICTURE_SECTIONS].concat();
    }
    #[cfg(not(feature = "render"))]
    let _ = draw;
    QUERY_SECTIONS.to_vec()
}

impl OpenWorld {
    pub(crate) fn new(
        #[cfg(feature = "render")] serial: u64,
        source: RegionalSource,
        generation: &AshfoxRegionalGeneration,
        budget: RegionalBudget,
    ) -> Self {
        Self {
            #[cfg(feature = "render")]
            serial,
            source,
            index: generation.index.clone(),
            scene: generation.scene.clone(),
            stream: RegionalStream::new(generation.index.clone(), budget),
            #[cfg(feature = "render")]
            eye: DVec3::ZERO,
            tiles: HashMap::new(),
            entities: HashMap::new(),
            step: RegionalStep::default(),
            #[cfg(feature = "render")]
            picture: Default::default(),
            reads: HashMap::new(),
            since: Instant::now(),
        }
    }

    /// Whether the world covers its ground on screen.
    pub(crate) fn covers(&self) -> bool {
        self.stream.shown().next().is_some()
    }

    fn read(&self, key: TileKey, draw: bool) -> Task<Result<RegionalTile, String>> {
        let (source, index) = (self.source.clone(), self.index.clone());
        IoTaskPool::get().spawn(async move {
            let record = &index.tiles[&key];
            let sections = source.sections(record, &wanted_sections(draw)).await?;
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    let record = &index.tiles[&key];
                    let tile = read_tile(&index.header, record, &sections)?;
                    #[cfg(feature = "render")]
                    if draw {
                        return super::draw::with_picture(&index.header, record, &sections, tile);
                    }
                    Ok(tile)
                })
                .await
        })
    }

    /// Takes in finished reads, then carries one step of the stream out. Answers the tiles whose
    /// read failed, each with why.
    pub(crate) fn drive(&mut self, commands: &mut Commands, by: Drive) -> Vec<(TileKey, String)> {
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
        #[cfg(feature = "render")]
        {
            self.eye = by.eye.at;
        }
        let block = |v: f64| v.floor() as i64;
        self.stream
            .retarget([block(by.eye.at.x), block(by.eye.at.z)], by.reach);
        let side = self.index.header.tile_blocks;
        let names = wanted_sections(by.draw);
        let step = self.stream.step(
            now,
            by.still,
            |record| prefix_bytes(record, &names),
            |record| by.eye.rank(side, record),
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
