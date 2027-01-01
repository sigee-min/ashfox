//! Owner of the regional world an app asks for. Guarantees: the world is loaded through the
//! asset tracker, a replacement comes on screen only once it covers its ground and the old one
//! stays until then. Needs no renderer: a headless app walks, answers queries and finds paths
//! over the same tiles.

use super::query::AshfoxRegionalGround;
use super::source::RegionalSource;
use super::stream::{RegionalBudget, RegionalStreamStats};
use super::world::{Drive, Eye, OpenWorld};
use ashfox_bevy_foundation::regional::spatial::{SpatialAllowance, SpatialWorld};
use ashfox_bevy_foundation::regional::{RegionalIndex, TileKey, spatial::SpatialPlugin};
use ashfox_bevy_foundation::{
    AshfoxAssetState, AshfoxAssetTracker, AshfoxAssetsPlugin, AshfoxOriginConfig,
    AshfoxRegionalGeneration, AshfoxSet, AshfoxWorldEntry, AshfoxWorldPhase, AssetKey,
    CellLocalOffset, FloatingOriginObserver, GridCell, configure_ashfox_sets,
};
use bevy::app::{App, Plugin, Update};
use bevy::asset::{AssetPath, AssetServer, Assets};
use bevy::ecs::change_detection::DetectChanges;
use bevy::ecs::event::Event;
use bevy::ecs::query::{QueryData, With};
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut, SystemParam};
use bevy::state::condition::in_state;
use bevy::state::state::OnExit;
use bevy::time::{Real, Time};
#[cfg(feature = "render")]
use bevy::transform::components::{GlobalTransform, Transform};
use std::sync::Arc;
use std::time::Duration;

/// The regional world to stream; insert to load or to replace, remove to unload.
///
/// Its load is tracked under `key` in [`AshfoxAssetTracker`], which tells its state, reloads it
/// and cancels a replacement that has not arrived.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalWorld {
    /// Immutable block models from the selected game pack.
    pub blocks: ashfox_bevy_foundation::assets::game::PackBlocks,
    /// The key of the load.
    pub key: AssetKey,
    /// The `current.json` of the published world.
    pub current: AssetPath<'static>,
    /// The digest a game manifest records for `current`; a world with other bytes is refused.
    pub sha256: Option<String>,
}

impl AshfoxRegionalWorld {
    /// The world a game manifest names.
    pub fn of(key: AssetKey, entry: &AshfoxWorldEntry) -> Self {
        Self {
            key,
            blocks: entry.blocks.clone(),
            current: entry.current.clone(),
            sha256: Some(entry.sha256.clone()),
        }
    }
}

/// How far and how fast a regional world is loaded. The budget is read when a world opens.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalConfig {
    /// Blocks of distance for each tick a tile may be off, before it gives way to its children.
    pub reach: u32,
    /// Bounds on work and memory. Before the first rendered cover, decoded tiles
    /// drain together. Read and resident limits still apply.
    pub budget: RegionalBudget,
    /// Lifts the upload bounds, for a still picture.
    pub still: bool,
    /// Driven time without progress while fetching the index or becoming playable.
    /// Each update counts at most an eighth of the budget and at most 250 ms.
    /// Zero fails on the first update without progress.
    pub timeout: Duration,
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
            timeout: Duration::from_secs(30),
        }
    }
}

/// The spawn ring has exact collision and support and its first view is on screen.
#[derive(Event, Debug, Clone, Copy)]
pub struct AshfoxRegionalWorldReady;

/// A world could not be loaded.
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

/// A tile is no longer drawn.
#[derive(Event, Debug, Clone, Copy, PartialEq, Eq)]
pub struct AshfoxTileLeft {
    /// The tile.
    pub key: TileKey,
}

/// A tile could not be read, so what covers it stays and it is tried again; or the interior of a
/// building on it could not be stood, so its exterior stays.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxTileFailed {
    /// The tile.
    pub key: TileKey,
    /// Why.
    pub message: String,
}

/// Present when something draws the tiles and answers when the GPU has them.
#[derive(Resource)]
pub(crate) struct RegionalRenderer;

/// The load asked for and the tracker generation of it that was taken up.
struct Load {
    key: AssetKey,
    taken: u64,
    pending: u64,
    stall: Stall,
}

// Count eighths of a nanosecond so even a 1 ns budget survives a long gap.
pub(super) struct Stall {
    budget: u128,
    accrued: u128,
}

impl Stall {
    pub(super) fn new(timeout: Duration) -> Self {
        Self {
            budget: timeout.as_nanos() * 8,
            accrued: 0,
        }
    }

    fn expired(&mut self, delta: Duration, progress: bool) -> bool {
        if progress {
            self.accrued = 0;
            return false;
        }
        let elapsed = delta.min(Duration::from_millis(250)).as_nanos() * 8;
        self.accrued += elapsed.min(self.budget / 8);
        self.accrued >= self.budget
    }
}

// An entry belongs to one camera pose. Losing coverage later must never
// restart the drain, even if the camera returns to that pose.
#[derive(Default)]
enum Entry {
    #[default]
    Done,
    Waiting,
    Filling(bevy::math::DVec3, bevy::math::DMat4, bevy::math::DVec2),
}

/// The regional world being streamed.
#[derive(Resource, Default)]
pub struct AshfoxRegionalState {
    load: Option<Load>,
    entry: Entry,
    /// The world on screen, or the first one on its way there.
    pub(crate) open: Option<OpenWorld>,
    /// A replacement that does not cover its ground yet.
    pub(crate) next: Option<OpenWorld>,
    serial: u64,
    error: Option<String>,
}

impl OpenWorld {
    fn publish_collision(&mut self, commands: &mut Commands) {
        if let Some((world, allowance)) = self.collision.staged.take() {
            commands.insert_resource(world);
            commands.insert_resource(allowance);
            self.installed = true;
        }
    }
}

impl AshfoxRegionalState {
    /// Only the initial cover can drain uploads. A replacement still shares
    /// the frame with the world on screen.
    pub(super) fn filling_spawn(&self) -> bool {
        matches!(self.entry, Entry::Filling(..))
    }

    /// Stage a future host camera in metres and physical pixels on this generation.
    /// Apply it after `stats().prepared`. A new request supersedes the previous one.
    #[cfg(feature = "render")]
    pub fn prepare_view(
        &mut self,
        at: bevy::math::DVec3,
        rotation: bevy::math::Quat,
        projection: &bevy::camera::Projection,
        viewport: bevy::math::UVec2,
    ) -> bool {
        let Some(world) = self.open.as_mut() else {
            return false;
        };
        world.stream.cancel_preparation();
        world.prospective = None;
        if viewport.min_element() == 0 || !at.is_finite() {
            return false;
        }
        let view = Eye {
            at: at / world.index.header.block_meters,
            view: Some(
                projection
                    .compute_frustum(&GlobalTransform::from_rotation(rotation))
                    .0,
            ),
            screen: Some(screen_of(projection, rotation, viewport)),
        };
        world.stream.prepare(
            [view.at.x.floor() as i64, view.at.z.floor() as i64],
            world.reach,
            |tile| view.way_scale(&world.index.header, tile),
        );
        world.prospective = Some(view);
        true
    }

    /// Release the reserved cover without moving the host camera.
    #[cfg(feature = "render")]
    pub fn cancel_preparation(&mut self) {
        if let Some(world) = &mut self.open {
            world.prospective = None;
            world.stream.cancel_preparation();
        }
    }

    /// What the stream holds; `None` before the index is read.
    pub fn stats(&self) -> Option<RegionalStreamStats> {
        self.open.as_ref().map(|o| {
            let mut stats = o.stream.stats();
            // A frame waiting for voxel pages has no tile step to upload.
            stats.uploads = o.step.upload.len();
            let (dependencies, staging, held) = o.source.usage();
            stats.dependencies = dependencies;
            stats.staging_bytes += staging;
            stats.dependency_bytes = held;
            if let Some(why) = self
                .error
                .as_ref()
                .or(o.failure.as_ref())
                .cloned()
                .or_else(|| o.rejected.as_ref().map(|r| r.message.clone()))
            {
                stats.failed += 1;
                stats.last_error = Some(why);
                stats.prepared = false;
                stats.ready_for_view = false;
            }
            if o.loading.is_some() || o.incoming.is_some() {
                stats.loading += 1;
                stats.settled = false;
                stats.ready_for_view = false;
            }
            #[cfg(feature = "render")]
            if !o.stream.query_only {
                o.picture.array_stats(&mut stats);
                stats.staging_bytes += o.picture.projection.staging();
                if let Some(p) = &o.picture.pages {
                    (
                        stats.voxel_gpu_bytes,
                        stats.voxel_upload_peak,
                        stats.voxel_pages,
                    ) = p.usage();
                }
                let rooms = &o.picture.interiors;
                stats.ready_for_view &= o.draw_ready() && !rooms.inside_pending;
                stats.failed += rooms.failed.len();
                if stats.last_error.is_none() {
                    stats.last_error = rooms.failed.values().next().cloned();
                }
                stats.settled &= o.picture.complete() && stats.dependencies == 0;
            }
            stats
        })
    }

    /// The index of the open world.
    pub fn index(&self) -> Option<&Arc<RegionalIndex>> {
        self.open.as_ref().map(|o| &o.index)
    }

    /// Game assets bound by this generation, if it declares custom blocks.
    pub fn block_pack(
        &self,
    ) -> Option<&bevy::asset::Handle<ashfox_bevy_foundation::AshfoxGameManifest>> {
        self.open.as_ref()?.source.pack.as_ref()
    }

    /// The scene file of the open world, which the look plans its stages from.
    pub fn scene(&self) -> Option<&[u8]> {
        self.open.as_ref().map(|o| &o.scene[..])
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

    /// Why the world asked for last could not be loaded.
    pub fn error(&self) -> Option<&str> {
        self.error.as_deref()
    }

    pub(crate) fn fail(&mut self, commands: &mut Commands, message: String) {
        self.entry = Entry::Done;
        self.error = Some(message.clone());
        commands.trigger(AshfoxRegionalWorldFailed { message });
    }

    fn cancel_pending(&mut self, commands: &mut Commands) {
        self.entry = Entry::Done;
        if let Some(next) = self.next.take() {
            next.close(commands);
        }
    }

    /// Takes the world on screen down.
    fn drop_open(&mut self, commands: &mut Commands) {
        if let Some(open) = self.open.take() {
            for key in open.stream.shown() {
                commands.trigger(AshfoxTileLeft { key });
            }
            if open.installed {
                commands.remove_resource::<SpatialWorld>();
                commands.remove_resource::<SpatialAllowance>();
            }
            open.close(commands);
        }
    }

    fn close(&mut self, commands: &mut Commands, tracker: &mut AshfoxAssetTracker) {
        self.cancel_pending(commands);
        self.drop_open(commands);
        if let Some(load) = self.load.take() {
            tracker.cancel(&load.key, commands);
        }
        self.error = None;
    }
}

/// What a load goes through.
#[derive(SystemParam)]
struct Loads<'w> {
    server: Res<'w, AssetServer>,
    generations: Res<'w, Assets<AshfoxRegionalGeneration>>,
    tracker: ResMut<'w, AshfoxAssetTracker>,
}

/// Asks the tracker for what the host names and takes up each generation it settles.
fn follow_request(
    mut commands: Commands,
    world: Option<Res<AshfoxRegionalWorld>>,
    config: Res<AshfoxRegionalConfig>,
    loads: Loads,
    time: Res<Time<Real>>,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
) {
    let Loads {
        server,
        generations,
        mut tracker,
    } = loads;
    let Some(world) = world else {
        if state.load.is_some() {
            state.close(&mut commands, &mut tracker);
            ground.clear();
        }
        return;
    };
    if world.is_changed() || state.load.is_none() {
        if let Some(old) = state.load.take().filter(|old| old.key != world.key) {
            tracker.cancel(&old.key, &mut commands);
        }
        state.cancel_pending(&mut commands);
        state.error = None;
        let key = world.key.clone();
        tracker.request::<AshfoxRegionalGeneration>(&server, key.clone(), world.current.clone());
        // `current.json` moves: a copy that Bevy still holds is read again.
        if matches!(tracker.state(&key), Some(AshfoxAssetState::Ready { .. })) {
            tracker.reload(&server, &key);
        }
        state.load = Some(Load {
            key,
            taken: 0,
            pending: 0,
            stall: Stall::new(config.timeout),
        });
    }
    let Some(load) = state.load.as_mut() else {
        return;
    };
    match tracker.state(&load.key) {
        Some(&AshfoxAssetState::Ready { generation })
            if generation != load.taken
                && let Some(found) = tracker
                    .handle::<AshfoxRegionalGeneration>(&load.key)
                    .and_then(|h| generations.get(&h)) =>
        {
            load.taken = generation;
            let current = &world.current;
            let recorded = world.sha256.as_ref();
            if recorded.is_some_and(|sha256| *sha256 != found.current_sha256) {
                let message = format!("{current} is not the file the game manifest records");
                state.fail(&mut commands, message);
                return;
            }
            state.cancel_pending(&mut commands);
            state.error = None;
            if state.open.is_none() {
                state.entry = Entry::Waiting;
            }
            let shown = state.open.as_ref();
            if shown.is_some_and(|o| {
                o.source.is(current, &found.name)
                    && (world.blocks.is_empty() && o.source.host.is_empty()
                        || std::sync::Arc::ptr_eq(&world.blocks, &o.source.host))
            }) {
                return;
            }
            let server = AssetServer::clone(&server);
            let source = RegionalSource::new(
                config.budget,
                server,
                current.clone(),
                found.name.clone(),
                world.blocks.clone(),
                found.pack.clone(),
                &found.index.header,
            );
            let source = match source {
                Ok(source) => source,
                Err(error) => {
                    state.fail(&mut commands, error.to_string());
                    return;
                }
            };
            #[cfg(feature = "render")]
            let look = match ashfox_bevy_look::LookManifestSection::from_regional_json(&found.scene)
            {
                Ok(section) => section,
                Err(error) => {
                    state.fail(&mut commands, error.to_string());
                    return;
                }
            };
            state.serial += 1;
            let new = OpenWorld::new(
                state.serial,
                found.world.clone(),
                source,
                found,
                #[cfg(feature = "render")]
                look,
                &config,
            );
            if state.open.as_ref().is_some_and(OpenWorld::covers) {
                state.next = Some(new);
            } else if let Some(never_shown) = state.open.replace(new) {
                never_shown.close(&mut commands);
            }
        }
        Some(AshfoxAssetState::Failed {
            generation, reason, ..
        }) if *generation != load.taken => {
            load.taken = *generation;
            let reason = reason.clone();
            state.fail(&mut commands, reason);
        }
        Some(&AshfoxAssetState::Cancelled { generation }) if generation != load.taken => {
            load.taken = generation;
            state.cancel_pending(&mut commands);
        }
        Some(
            &AshfoxAssetState::Pending { generation } | &AshfoxAssetState::Ready { generation },
        ) if generation != load.taken => {
            if load.pending != generation {
                load.pending = generation;
                load.stall = Stall::new(config.timeout);
                load.taken = 0;
            }
            if load.stall.expired(time.delta(), false) {
                tracker.cancel(&load.key, &mut commands);
                state.fail(
                    &mut commands,
                    format!("{}: regional index deadline", world.current),
                );
            }
            if state.next.is_some() {
                state.cancel_pending(&mut commands);
            }
        }
        _ => {}
    }
}

#[derive(QueryData)]
struct Observer {
    cell: &'static GridCell,
    local: &'static CellLocalOffset,
    #[cfg(feature = "render")]
    transform: &'static Transform,
    #[cfg(feature = "render")]
    projection: Option<&'static bevy::camera::Projection>,
    #[cfg(feature = "render")]
    camera: Option<&'static bevy::camera::Camera>,
}

/// What the host sets and the stream only reads.
#[derive(SystemParam)]
struct Host<'w, 's> {
    config: Res<'w, AshfoxRegionalConfig>,
    origin: Res<'w, AshfoxOriginConfig>,
    renderer: Option<Res<'w, RegionalRenderer>>,
    observer: Query<'w, 's, Observer, With<FloatingOriginObserver>>,
    #[cfg(feature = "render")]
    suns: Query<
        'w,
        's,
        (
            &'static ashfox_bevy_look::render::AshfoxLookSun,
            &'static Transform,
            &'static bevy::light::DirectionalLight,
            &'static bevy::light::CascadeShadowConfig,
        ),
    >,
}

#[cfg(feature = "render")]
fn screen_of(
    projection: &bevy::camera::Projection,
    rotation: bevy::math::Quat,
    size: bevy::math::UVec2,
) -> (bevy::math::DMat4, bevy::math::DVec2) {
    let view = bevy::math::Mat4::from_quat(rotation.inverse());
    (
        (projection.get_clip_from_view() * view).as_dmat4(),
        size.as_dvec2() * 0.5,
    )
}

fn drive_regional_world(
    mut commands: Commands,
    host: Host,
    time: Res<Time<Real>>,
    mut spatial: Option<ResMut<SpatialWorld>>,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
) {
    let state = &mut *state;
    for world in state.open.iter_mut().chain(&mut state.next) {
        world.step = Default::default();
    }
    let mut views: Vec<_> = host
        .observer
        .iter()
        .map(|observer| {
            let metres = observer.cell.0.as_dvec3() * host.origin.cell_size_m + observer.local.0;
            // Use this update's rotation and projection, before PostUpdate rebases the camera.
            #[cfg(feature = "render")]
            let view = observer.projection.map(|projection| {
                let rotation = GlobalTransform::from_rotation(observer.transform.rotation);
                projection.compute_frustum(&rotation).0
            });
            #[cfg(not(feature = "render"))]
            let view = None;
            #[cfg(feature = "render")]
            let screen = observer.camera.and_then(|camera| {
                Some(screen_of(
                    observer.projection?,
                    observer.transform.rotation,
                    camera.physical_viewport_size()?,
                ))
            });
            #[cfg(not(feature = "render"))]
            let screen: Option<(bevy::math::DMat4, bevy::math::DVec2)> = None;
            Eye {
                at: metres,
                view,
                screen,
            }
        })
        .collect();
    views.sort_by(|a, b| {
        a.at.to_array()
            .partial_cmp(&b.at.to_array())
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    if let [
        Eye {
            at: metres, screen, ..
        },
    ] = views.as_slice()
    {
        let metres = *metres;
        match (&state.entry, *screen) {
            (Entry::Waiting, Some((matrix, size)))
                if host.renderer.is_some() && size.min_element() > 0. =>
            {
                state.entry = Entry::Filling(metres, matrix, size);
            }
            (Entry::Filling(at, matrix, size), now)
                if *at != metres || now != Some((*matrix, *size)) =>
            {
                state.entry = Entry::Done;
            }
            _ => {}
        }
    } else {
        state.entry = Entry::Done;
    }
    let flush = host.config.still || state.filling_spawn();
    #[cfg(feature = "render")]
    let sun = host
        .suns
        .iter()
        .find_map(|(tag, transform, light, cascades)| {
            let toward = transform.back().as_dvec3();
            (tag.key == state.load.as_ref()?.key
                && light.shadow_maps_enabled
                && light.illuminance > 0.
                && toward.y > 0.)
                .then_some(toward * f64::from(*cascades.bounds.last()?))
        });
    #[cfg(not(feature = "render"))]
    let sun = None;
    let by = |index: &RegionalIndex| Drive {
        sun,
        eyes: views
            .iter()
            .map(|v| Eye {
                at: v.at / index.header.block_meters,
                ..*v
            })
            .collect(),
        reach: host.config.reach,
        still: host.config.still,
        flush,
        draw: host.renderer.is_some() && !views.is_empty(),
    };
    let stalled = |world: &mut OpenWorld| {
        !world.announced
            && world
                .stall
                .expired(time.delta(), std::mem::take(&mut world.stream.progressed))
    };
    let mut failed = Vec::new();
    let mut arrived = false;
    if let Some(mut next) = state.next.take() {
        // A query-only cover may exist without any active mover. Replacing a live
        // simulation additionally requires the replacement's exact collision.
        let live = state.open.as_ref().is_some_and(|open| open.installed);
        if (live || views.is_empty())
            && let Err(why) = next.update_collision(None)
        {
            next.failure = Some(why.message);
        }
        next.stream.hold = live && !next.collision.ready;
        #[cfg(feature = "render")]
        {
            next.stream.hold |= next.picture.interiors.pending
                || (host.renderer.is_some() && !next.picture.voxel_ready);
        }
        failed = next.drive(&mut commands, by(&next.index));
        let covered = next.covers();
        if next.failure.is_none() && !covered && stalled(&mut next) {
            next.failure = Some("replacement spawn deadline".into());
        }
        if let Some(why) = next.failure.take() {
            next.close(&mut commands);
            state.fail(&mut commands, why);
        } else if covered {
            state.drop_open(&mut commands);
            next.publish_collision(&mut commands);
            state.open = Some(next);
            arrived = true;
        } else {
            state.next = Some(next);
        }
    }
    let Some(open) = state.open.as_mut() else {
        return;
    };
    if !arrived {
        let covered = open.covers();
        failed.extend(open.drive(&mut commands, by(&open.index)));
        arrived = !covered && open.covers();
    }
    if open.failure.is_none()
        && !(arrived && open.installed)
        && let Err(why) = open.update_collision(spatial.as_deref_mut())
    {
        open.reject(None, why);
    }
    for (key, message) in failed {
        commands.trigger(AshfoxTileFailed { key, message });
    }
    if arrived || (!open.announced && open.covers()) {
        ground.open(&open.index.header, open.voxels.clone());
    }
    for &key in &open.step.hide {
        ground.hide(key);
        commands.trigger(AshfoxTileLeft { key });
    }
    for &key in &open.step.show {
        if let Some(tile) = open.tiles.get(&key) {
            ground.show(key, tile.ground.clone());
        }
        commands.trigger(AshfoxTileShown { key });
    }
    open.collision.ground(&mut ground, &open.stream);
    if open.failure.is_none() {
        let stats = open.stream.stats();
        if stats.ready_for_view || stats.budget_blocked || stats.failed > 0 {
            state.entry = Entry::Done;
        }
        #[cfg(not(feature = "render"))]
        let view = open.covers();
        #[cfg(feature = "render")]
        let view = if host.renderer.is_some() && !views.is_empty() {
            open.picture.presented() && stats.ready_for_view
        } else {
            open.covers()
        };
        #[cfg(feature = "render")]
        let view =
            view && (!host.config.still || open.stream.query_only || open.picture.complete());
        if open.collision.ready && (open.announced || view && (!host.config.still || stats.settled))
        {
            open.publish_collision(&mut commands);
            if !open.announced {
                open.announced = true;
                commands.trigger(AshfoxRegionalWorldReady);
            }
        } else if stalled(open) {
            let dependency = if !open.collision.ready {
                "collision"
            } else if !open.covers() {
                "terrain or exterior"
            } else {
                "first view"
            };
            open.failure = Some(format!("{dependency}: spawn deadline"));
        }
    }
    if let Some(why) = &open.failure {
        // The retained cover cannot answer a pending or failed replacement request.
        if state.error.is_none()
            && state.next.is_none()
            && state.load.as_ref().is_some_and(|load| load.taken != 0)
        {
            let message = why.clone();
            state.fail(&mut commands, message);
        }
    }
}

fn close_on_exit(
    mut commands: Commands,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
) {
    state.close(&mut commands, &mut tracker);
    ground.clear();
    commands.remove_resource::<AshfoxRegionalWorld>();
}

/// Streams [`AshfoxRegionalWorld`] around the [`FloatingOriginObserver`] while the world phase is
/// active.
#[derive(Default)]
pub struct AshfoxRegionalPlugin;

impl Plugin for AshfoxRegionalPlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<AshfoxAssetsPlugin>() {
            app.add_plugins(AshfoxAssetsPlugin);
        }
        if !app.is_plugin_added::<SpatialPlugin>() {
            app.add_plugins(SpatialPlugin);
        }
        app.init_resource::<AshfoxOriginConfig>()
            .init_resource::<AshfoxRegionalConfig>()
            .init_resource::<AshfoxRegionalState>()
            .init_resource::<AshfoxRegionalGround>();
        configure_ashfox_sets(app);
        #[cfg(feature = "render")]
        app.add_plugins(super::draw::RegionalDrawPlugin);
        app.add_systems(
            Update,
            (follow_request, drive_regional_world)
                .chain()
                .in_set(AshfoxSet::StreamDiff)
                .run_if(in_state(AshfoxWorldPhase::Active)),
        )
        .add_systems(OnExit(AshfoxWorldPhase::Active), close_on_exit);
    }
}
