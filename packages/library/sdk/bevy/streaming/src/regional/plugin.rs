//! Streams a regional world around the streaming anchor. Needs no renderer: a headless app walks,
//! answers queries and finds paths over the same tiles.

use super::query::AshfoxRegionalGround;
use super::source::{Opened, RegionalSource, prefix_bytes};
use super::stream::{RegionalBudget, RegionalStep, RegionalStream, RegionalStreamStats};
use super::tile::{QUERY_SECTIONS, RegionalTile, read_tile};
use crate::grid::AshfoxStreamingAnchor;
use ashfox_bevy_foundation::regional::{RegionalIndex, RegionalTileRecord, TileKey};
use ashfox_bevy_foundation::{
    AshfoxOriginConfig, AshfoxSet, AshfoxWorldPhase, CellLocalOffset, GridCell,
    configure_ashfox_sets,
};
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetPath, AssetServer};
use bevy::ecs::change_detection::DetectChanges;
use bevy::ecs::event::Event;
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut, SystemParam};
use bevy::math::{DVec3, Vec3};
use bevy::state::app::{AppExtStates, StatesPlugin};
use bevy::state::condition::in_state;
use bevy::state::state::OnExit;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

/// The regional world to stream; insert to load, remove to unload.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalWorld {
    /// The `current.json` of the published world.
    pub current: AssetPath<'static>,
}

/// How far and how fast a regional world is loaded. The budget is read when a world opens.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalConfig {
    /// Blocks of distance for each tick a tile may be off, before it gives way to its children.
    pub reach: u32,
    /// Bounds on work and memory.
    pub budget: RegionalBudget,
    /// Lifts the upload bounds, for a still picture.
    pub still: bool,
}

impl Default for AshfoxRegionalConfig {
    fn default() -> Self {
        Self {
            reach: 6,
            budget: RegionalBudget {
                requests: 6,
                request_bytes: 8 << 20,
                uploads: 2,
                upload_bytes: 2 << 20,
                resident_bytes: 128 << 20,
            },
            still: false,
        }
    }
}

/// The roots of a world stand on screen.
#[derive(Event, Debug, Clone, Copy)]
pub struct AshfoxRegionalWorldReady;

/// A world could not be opened.
#[derive(Event, Debug, Clone)]
pub struct AshfoxRegionalWorldFailed {
    /// Why.
    pub message: String,
}

/// A tile came on screen.
#[derive(Event, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AshfoxTileShown {
    /// The tile.
    pub key: TileKey,
}

/// A tile left the screen.
#[derive(Event, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AshfoxTileHidden {
    /// The tile.
    pub key: TileKey,
}

/// Present when something draws the tiles and answers when the GPU has them.
#[derive(Resource)]
pub(crate) struct RegionalRenderer;

/// One open generation and what is held of it.
pub(crate) struct OpenWorld {
    pub(crate) source: RegionalSource,
    pub(crate) index: Arc<RegionalIndex>,
    scene: Vec<u8>,
    pub(crate) stream: RegionalStream,
    pub(crate) tiles: HashMap<TileKey, RegionalTile>,
    reads: HashMap<TileKey, (u64, Task<Result<RegionalTile, String>>)>,
    since: Instant,
    ready: bool,
}

/// The regional world being streamed.
#[derive(Resource, Default)]
pub struct AshfoxRegionalState {
    opening: Option<Task<Result<Opened, String>>>,
    pub(crate) open: Option<OpenWorld>,
    error: Option<String>,
}

impl AshfoxRegionalState {
    /// What the stream holds; `None` before the index is read.
    pub fn stats(&self) -> Option<RegionalStreamStats> {
        self.open.as_ref().map(|o| o.stream.stats())
    }

    /// The index of the open world.
    pub fn index(&self) -> Option<&Arc<RegionalIndex>> {
        self.open.as_ref().map(|o| &o.index)
    }

    /// The scene file of the open world, which the look plans its stages from.
    pub fn scene(&self) -> Option<&[u8]> {
        self.open.as_ref().map(|o| o.scene.as_slice())
    }

    #[cfg(feature = "render")]
    pub(crate) fn generation(&self) -> Option<&str> {
        self.open.as_ref().map(|o| o.source.generation.as_str())
    }

    /// The tiles on screen.
    pub fn shown_tiles(&self) -> Vec<TileKey> {
        let shown = self.open.as_ref().map(|o| o.stream.shown().collect());
        shown.unwrap_or_default()
    }

    /// Why the world could not be opened.
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }
}

/// What this frame changed, for a renderer to follow.
#[derive(Resource, Default)]
pub(crate) struct RegionalFrame(pub(crate) RegionalStep);

/// The eye in blocks and the way it looks along X and Z.
#[derive(Clone, Copy)]
struct Eye {
    at: DVec3,
    forward: Vec3,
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

fn read(open: &OpenWorld, key: TileKey, draw: bool) -> Task<Result<RegionalTile, String>> {
    let (source, index) = (open.source.clone(), open.index.clone());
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

impl OpenWorld {
    /// Takes in finished reads, then carries one step of the stream out.
    fn drive(&mut self, eye: Eye, config: &AshfoxRegionalConfig, draw: bool) -> RegionalStep {
        let now = self.since.elapsed();
        let done: Vec<_> = self
            .reads
            .iter_mut()
            .filter_map(|(&key, (ticket, task))| {
                block_on(poll_once(task)).map(|result| (key, *ticket, result))
            })
            .collect();
        for (key, ticket, result) in done {
            self.reads.remove(&key);
            let held = result.as_ref().map(|t| t.bytes).map_err(Clone::clone);
            if self.stream.loaded(now, (key, ticket), held)
                && let Ok(tile) = result
            {
                self.tiles.insert(key, tile);
            }
        }
        let block = |v: f64| v.floor() as i64;
        self.stream
            .retarget([block(eye.at.x), block(eye.at.z)], config.reach);
        let side = self.index.header.tile_blocks;
        let names = wanted_sections(draw);
        let step = self.stream.step(
            now,
            config.still,
            |record| prefix_bytes(record, &names),
            |record| eye.rank(side, record),
        );
        for key in &step.release {
            self.reads.remove(key);
            self.tiles.remove(key);
        }
        for &(key, ticket) in &step.request {
            let task = read(self, key, draw);
            self.reads.insert(key, (ticket, task));
        }
        if !draw {
            step.upload.iter().for_each(|&key| self.stream.ready(key));
        }
        step
    }
}

/// What the host sets and the stream only reads.
#[derive(SystemParam)]
struct Host<'w, 's> {
    world: Option<Res<'w, AshfoxRegionalWorld>>,
    config: Res<'w, AshfoxRegionalConfig>,
    server: Option<Res<'w, AssetServer>>,
    origin: Res<'w, AshfoxOriginConfig>,
    renderer: Option<Res<'w, RegionalRenderer>>,
    anchors: Query<
        'w,
        's,
        (
            &'static GridCell,
            &'static CellLocalOffset,
            &'static AshfoxStreamingAnchor,
        ),
    >,
}

fn drive_regional_world(
    mut commands: Commands,
    host: Host,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
    mut frame: ResMut<RegionalFrame>,
) {
    let Host {
        world,
        config,
        server,
        origin,
        renderer,
        anchors,
    } = host;
    frame.0 = RegionalStep::default();
    let changed = world.as_ref().is_some_and(|w| w.is_changed());
    if changed || (world.is_none() && (state.open.is_some() || state.opening.is_some())) {
        if let Some(open) = state.open.take() {
            frame.0.release = open.tiles.keys().copied().collect();
        }
        *state = AshfoxRegionalState::default();
        ground.clear();
        if let (Some(world), Some(server)) = (&world, &server) {
            let (server, current) = (AssetServer::clone(server), world.current.clone());
            let task = IoTaskPool::get().spawn(RegionalSource::open(server, current));
            state.opening = Some(task);
        }
        return;
    }
    if let Some(result) = state.opening.as_mut().and_then(|t| block_on(poll_once(t))) {
        state.opening = None;
        match result {
            Ok(Opened {
                source,
                index,
                scene,
            }) => {
                let index = Arc::new(index);
                ground.open(&index.header);
                state.open = Some(OpenWorld {
                    source,
                    scene,
                    stream: RegionalStream::new(index.clone(), config.budget),
                    index,
                    tiles: HashMap::new(),
                    reads: HashMap::new(),
                    since: Instant::now(),
                    ready: false,
                });
            }
            Err(message) => {
                state.error = Some(message.clone());
                commands.trigger(AshfoxRegionalWorldFailed { message });
            }
        }
    }
    let Some(open) = state.open.as_mut() else {
        return;
    };
    let Some((cell, local, anchor)) = anchors.iter().next() else {
        return;
    };
    let metres = cell.0.as_dvec3() * origin.cell_size_m + local.0;
    let eye = Eye {
        at: metres / open.index.header.block_meters,
        forward: anchor.forward,
    };
    let step = open.drive(eye, &config, renderer.is_some());
    for &key in &step.hide {
        ground.hide(key);
        commands.trigger(AshfoxTileHidden { key });
    }
    for &key in &step.show {
        if let Some(tile) = open.tiles.get(&key) {
            ground.show(key, tile.ground.clone());
        }
        commands.trigger(AshfoxTileShown { key });
    }
    if !open.ready && !step.show.is_empty() {
        open.ready = true;
        commands.trigger(AshfoxRegionalWorldReady);
    }
    frame.0 = step;
}

fn close_on_exit(
    mut commands: Commands,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
    mut frame: ResMut<RegionalFrame>,
) {
    *state = AshfoxRegionalState::default();
    frame.0 = RegionalStep::default();
    ground.clear();
    commands.remove_resource::<AshfoxRegionalWorld>();
}

/// Streams [`AshfoxRegionalWorld`] while the world phase is active.
#[derive(Default)]
pub struct AshfoxRegionalPlugin;

impl Plugin for AshfoxRegionalPlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<StatesPlugin>() {
            app.add_plugins(StatesPlugin);
        }
        app.init_state::<AshfoxWorldPhase>()
            .init_resource::<AshfoxOriginConfig>()
            .init_resource::<AshfoxRegionalConfig>()
            .init_resource::<AshfoxRegionalState>()
            .init_resource::<AshfoxRegionalGround>()
            .init_resource::<RegionalFrame>();
        configure_ashfox_sets(app);
        #[cfg(feature = "render")]
        app.add_plugins(super::draw::RegionalDrawPlugin);
        app.add_systems(
            Update,
            drive_regional_world
                .in_set(AshfoxSet::StreamDiff)
                .run_if(in_state(AshfoxWorldPhase::Active)),
        )
        .add_systems(OnExit(AshfoxWorldPhase::Active), close_on_exit);
    }
}
