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
use bevy::ecs::event::Event;
use bevy::ecs::query::{QueryData, With};
use bevy::ecs::resource::Resource;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Commands, Query, Res, ResMut, SystemParam};
use bevy::math::DVec3;
use bevy::state::condition::in_state;
use bevy::state::state::OnExit;
use bevy::time::{Real, Time};
#[cfg(feature = "render")]
use bevy::transform::components::{GlobalTransform, Transform};
use std::sync::Arc;
use std::time::Duration;

pub use ashfox_bevy_foundation::regional::spatial::GridPlacement;
/// One independently reloadable placement. Its key also identifies its tracker request.
#[derive(Debug, Clone)]
pub struct RegionalRequest {
    /// Immutable models from the selected pack.
    pub blocks: ashfox_bevy_foundation::assets::game::PackBlocks,
    /// Placement identity.
    pub key: AssetKey,
    /// Published current.json.
    pub current: AssetPath<'static>,
    /// Optional digest of current.json.
    pub sha256: Option<String>,
    /// Rigid grid transform.
    pub placement: GridPlacement,
}

/// Host requests. Select a ready placement before releasing its predecessor.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalWorlds {
    requests: Vec<Arc<RegionalRequest>>,
}
impl AshfoxRegionalWorlds {
    /// Start with one query frame.
    pub fn new(request: RegionalRequest) -> Self {
        Self {
            requests: vec![Arc::new(request)],
        }
    }
    /// Start with a world from the game manifest at the presentation origin.
    pub fn of(key: AssetKey, entry: &AshfoxWorldEntry) -> Self {
        Self::new(RegionalRequest {
            key,
            blocks: entry.blocks.clone(),
            current: entry.current.clone(),
            sha256: Some(entry.sha256.clone()),
            placement: Default::default(),
        })
    }
    /// Add or reload a placement. A third distinct key is refused.
    pub fn request(&mut self, request: RegionalRequest) -> bool {
        if let Some(old) = self.requests.iter_mut().find(|r| r.key == request.key) {
            *old = Arc::new(request);
        } else if self.requests.len() < 2 {
            self.requests.push(Arc::new(request));
        } else {
            return false;
        }
        true
    }
    /// Ask to switch query coordinates when this placement is ready.
    pub fn select(&mut self, key: &AssetKey) -> bool {
        let Some(i) = self.requests.iter().position(|r| &r.key == key) else {
            return false;
        };
        self.requests.swap(0, i);
        true
    }
    /// Retire one placement and all work under its key.
    pub fn release(&mut self, key: &AssetKey) {
        self.requests.retain(|r| &r.key != key);
    }
    /// Set the selected current pointer for a hot reload.
    pub fn reload(&mut self, current: AssetPath<'static>) {
        if let Some(request) = self.requests.first_mut() {
            Arc::make_mut(request).current = current;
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
#[derive(Event, Debug, Clone)]
pub struct AshfoxRegionalWorldReady {
    /// Placement that owns this generation.
    pub placement: ashfox_bevy_foundation::AssetKey,
    /// Unique placement generation.
    pub generation: u64,
}

/// A world could not be loaded.
#[derive(Event, Debug, Clone)]
pub struct AshfoxRegionalWorldFailed {
    /// Placement that owns this generation.
    pub placement: ashfox_bevy_foundation::AssetKey,
    /// Unique placement generation.
    pub generation: u64,
    /// Why.
    pub message: String,
}

/// A tile came on screen.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxTileShown {
    /// Placement that owns this generation.
    pub placement: ashfox_bevy_foundation::AssetKey,
    /// Unique placement generation.
    pub generation: u64,
    /// The tile.
    pub key: TileKey,
}

/// A tile is no longer drawn.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxTileLeft {
    /// Placement that owns this generation.
    pub placement: ashfox_bevy_foundation::AssetKey,
    /// Unique placement generation.
    pub generation: u64,
    /// The tile.
    pub key: TileKey,
}

/// A tile could not be read, so what covers it stays and it is tried again; or the interior of a
/// building on it could not be stood, so its exterior stays.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxTileFailed {
    /// Placement that owns this generation.
    pub placement: ashfox_bevy_foundation::AssetKey,
    /// Unique placement generation.
    pub generation: u64,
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
    request: Arc<RegionalRequest>,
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
    pub(crate) slots: [RegionalSlot; 2],
    #[cfg(feature = "render")]
    pub(crate) upload_left: u64,
    schedule: super::source::Schedule,
    serial: u64,
}
impl std::ops::Deref for AshfoxRegionalState {
    type Target = RegionalSlot;
    fn deref(&self) -> &RegionalSlot {
        &self.slots[0]
    }
}
impl std::ops::DerefMut for AshfoxRegionalState {
    fn deref_mut(&mut self) -> &mut RegionalSlot {
        &mut self.slots[0]
    }
}
impl AshfoxRegionalState {
    /// Native voxel bytes reserved across this presentation, including pinned readers.
    pub fn voxel_bytes(&self) -> usize {
        self.schedule.pool.used()
    }
    /// Current or preparing placement by tracker key.
    pub fn get(&self, key: &AssetKey) -> Option<&RegionalSlot> {
        self.slots.iter().find(|s| s.key() == Some(key))
    }
    pub(crate) fn worlds_mut(&mut self) -> impl Iterator<Item = &mut OpenWorld> {
        self.slots
            .iter_mut()
            .flat_map(|s| s.open.iter_mut().chain(&mut s.next))
    }
}
/// State of one placement, including its retained generation while reloading.
#[derive(Default)]
pub struct RegionalSlot {
    pub(crate) ground: AshfoxRegionalGround,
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
    fn local_eye(&self, mut eye: Eye) -> Eye {
        let p = self.placement;
        let meters = self.index.header.block_meters;
        eye.at = p.local(eye.at, meters) / meters;
        if p.turns % 4 != 0 {
            if let Some(view) = &mut eye.view {
                for plane in &mut view.half_spaces {
                    *plane = bevy::shape::HalfSpace::new(
                        p.inverse(plane.normal().as_dvec3())
                            .as_vec3()
                            .extend(plane.d()),
                    );
                }
            }
            if let Some((matrix, _)) = &mut eye.screen {
                *matrix *= bevy::math::DMat4::from_cols(
                    p.rotate(DVec3::X).extend(0.),
                    DVec3::Y.extend(0.),
                    p.rotate(DVec3::Z).extend(0.),
                    bevy::math::DVec4::W,
                );
            }
        }
        eye
    }

    fn publish_collision(&mut self, commands: &mut Commands) {
        if let Some((world, allowance)) = self.collision.staged.take() {
            let mut world = world;
            world.place(self.placement, self.index.header.block_meters);
            commands.insert_resource(world);
            commands.insert_resource(allowance);
            self.installed = true;
        }
    }
}

impl RegionalSlot {
    /// Placement identity.
    pub fn key(&self) -> Option<&AssetKey> {
        self.load.as_ref().map(|l| &l.key)
    }
    #[cfg(feature = "render")]
    pub(crate) fn generation(&self) -> Option<&str> {
        self.open.as_ref().map(|o| o.source.namespace.as_str())
    }
    /// Unique displayed generation, also carried by tile events.
    pub fn serial(&self) -> Option<u64> {
        Some(self.open.as_ref()?.base.generation)
    }
    /// Inverse transform to the coordinates accepted by ground and collision.
    pub fn local(&self, at: DVec3) -> Option<DVec3> {
        let o = self.open.as_ref()?;
        Some(o.placement.local(at, o.index.header.block_meters))
    }
    /// True when the requested cover and collision can take over.
    pub fn ready(&self) -> bool {
        self.load.as_ref().is_some_and(|l| l.taken != 0)
            && self.next.is_none()
            && self.error.is_none()
            && self.open.as_ref().is_some_and(|o| {
                o.announced
                    && o.collision.ready
                    && o.failure.is_none()
                    && (o.stream.query_only || self.stats().is_some_and(|s| s.ready_for_view))
            })
    }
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
        let view = world.local_eye(Eye {
            at,
            view: Some(
                projection
                    .compute_frustum(&GlobalTransform::from_rotation(rotation))
                    .0,
            ),
            screen: Some(screen_of(projection, rotation, viewport)),
        });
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
        commands.trigger(AshfoxRegionalWorldFailed {
            placement: self.key().unwrap().clone(),
            generation: self.serial,
            message,
        });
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
                commands.trigger(AshfoxTileLeft {
                    placement: open.source.key.clone(),
                    generation: open.base.generation,
                    key,
                });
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
    worlds: Option<Res<AshfoxRegionalWorlds>>,
    config: Res<AshfoxRegionalConfig>,
    mut loads: Loads,
    time: Res<Time<Real>>,
    mut registry: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
) {
    let requests = worlds.as_ref().map_or(&[][..], |w| w.requests.as_slice());
    let registry = &mut *registry;
    for (i, slot) in registry.slots.iter_mut().enumerate() {
        if slot
            .key()
            .is_some_and(|key| !requests.iter().any(|r| &r.key == key))
        {
            slot.close(&mut commands, &mut loads.tracker);
            slot.ground.clear();
            if i == 0 {
                ground.clear();
            }
        }
    }
    if registry.slots.iter().all(|slot| slot.load.is_none()) {
        registry.schedule.clear();
    }
    for request in requests {
        let i = registry
            .slots
            .iter()
            .position(|s| s.key() == Some(&request.key))
            .or_else(|| registry.slots.iter().position(|s| s.load.is_none()))
            .unwrap();
        let slot = &mut registry.slots[i];
        if slot
            .load
            .as_ref()
            .is_none_or(|l| !Arc::ptr_eq(&l.request, request))
        {
            slot.cancel_pending(&mut commands);
            slot.error = None;
            let key = request.key.clone();
            loads.tracker.request::<AshfoxRegionalGeneration>(
                &loads.server,
                key.clone(),
                request.current.clone(),
            );
            if matches!(
                loads.tracker.state(&key),
                Some(AshfoxAssetState::Ready { .. })
            ) {
                loads.tracker.reload(&loads.server, &key);
            }
            registry.serial += 1;
            slot.serial = registry.serial;
            slot.load = Some(Load {
                request: request.clone(),
                key,
                taken: 0,
                pending: 0,
                stall: Stall::new(config.timeout),
            });
        }
        follow(
            &mut commands,
            request,
            &config,
            &mut loads,
            time.delta(),
            slot,
            &mut registry.serial,
            &mut registry.schedule,
        );
    }
    if let Some(first) = requests.first()
        && registry.slots[1].key() == Some(&first.key)
        && (registry.slots[0].load.is_none() || registry.slots[1].ready())
    {
        commands.queue(switch_frame);
    }
}

fn switch_frame(ecs: &mut bevy::prelude::World) {
    ecs.resource_scope(|ecs, mut state: bevy::prelude::Mut<AshfoxRegionalState>| {
        let [old, new] = &mut state.slots;
        if let Some(open) = &mut old.open
            && open.installed
        {
            open.collision.staged = ecs
                .remove_resource::<SpatialWorld>()
                .zip(ecs.remove_resource::<SpatialAllowance>());
            open.installed = false;
        }
        if let Some(open) = &mut new.open
            && let Some((mut world, _)) = open.collision.staged.take()
        {
            world.place(open.placement, open.index.header.block_meters);
            let credit = SpatialAllowance(world.next_frame());
            ecs.insert_resource(world);
            ecs.insert_resource(credit);
            open.installed = true;
        }
        old.ground = std::mem::replace(
            &mut *ecs.resource_mut::<AshfoxRegionalGround>(),
            std::mem::take(&mut new.ground),
        );
        state.slots.swap(0, 1);
    });
}

fn follow(
    commands: &mut Commands,
    world: &RegionalRequest,
    config: &AshfoxRegionalConfig,
    loads: &mut Loads,
    delta: Duration,
    state: &mut RegionalSlot,
    serial: &mut u64,
    schedule: &mut super::source::Schedule,
) {
    let Loads {
        server,
        generations,
        tracker,
    } = loads;
    let load = state.load.as_mut().unwrap();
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
                state.fail(commands, message);
                return;
            }
            state.cancel_pending(commands);
            state.error = None;
            if state.open.is_none() {
                state.entry = Entry::Waiting;
            }
            let shown = state.open.as_ref();
            if shown.is_some_and(|o| {
                o.placement == world.placement
                    && o.source.is(current, &found.name)
                    && (world.blocks.is_empty() && o.source.host.is_empty()
                        || std::sync::Arc::ptr_eq(&world.blocks, &o.source.host))
            }) {
                return;
            }
            let server = AssetServer::clone(server);
            *serial += 1;
            state.serial = *serial;
            let source = RegionalSource::new(
                schedule,
                world.key.clone(),
                *serial,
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
                    state.fail(commands, error.to_string());
                    return;
                }
            };
            #[cfg(feature = "render")]
            let look = match ashfox_bevy_look::LookManifestSection::from_regional_json(&found.scene)
            {
                Ok(section) => section,
                Err(error) => {
                    state.fail(commands, error.to_string());
                    return;
                }
            };

            let mut new = OpenWorld::new(
                state.serial,
                world.placement,
                found.world.clone(),
                source,
                found,
                #[cfg(feature = "render")]
                look,
                config,
            );
            new.stream.share(schedule.tiles.clone());
            if state.open.as_ref().is_some_and(OpenWorld::covers) {
                state.next = Some(new);
            } else if let Some(never_shown) = state.open.replace(new) {
                never_shown.close(commands);
            }
        }
        Some(AshfoxAssetState::Failed {
            generation, reason, ..
        }) if *generation != load.taken => {
            load.taken = *generation;
            let reason = reason.clone();
            state.fail(commands, reason);
        }
        Some(&AshfoxAssetState::Cancelled { generation }) if generation != load.taken => {
            load.taken = generation;
            state.cancel_pending(commands);
        }
        Some(
            &AshfoxAssetState::Pending { generation } | &AshfoxAssetState::Ready { generation },
        ) if generation != load.taken => {
            if load.pending != generation {
                load.pending = generation;
                load.stall = Stall::new(config.timeout);
                load.taken = 0;
            }
            if load.stall.expired(delta, false) {
                tracker.cancel(&load.key, commands);
                state.fail(
                    commands,
                    format!("{}: regional index deadline", world.current),
                );
            }
            if state.next.is_some() {
                state.cancel_pending(commands);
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
    look: Res<'w, super::AshfoxRegionalLook>,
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
    for world in state.worlds_mut() {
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
    #[cfg(feature = "render")]
    let sun = host
        .suns
        .iter()
        .find_map(|(tag, transform, light, cascades)| {
            let toward = transform.back().as_dvec3();
            (tag.key == host.look.key
                && light.shadow_maps_enabled
                && light.illuminance > 0.
                && toward.y > 0.)
                .then_some(toward * f64::from(*cascades.bounds.last()?))
        });
    #[cfg(not(feature = "render"))]
    let sun = None;
    state
        .schedule
        .prioritize(state.serial().unwrap_or_default());
    // A replacement loads beside its own placement, it is no second one.
    let shared = state.slots.iter().all(|slot| slot.open.is_some());
    let mut frame = host.config.budget;
    for i in 0..2 {
        let (slot, other) = if i == 0 {
            let [a, b] = &mut state.slots;
            (a, b)
        } else {
            let [a, b] = &mut state.slots;
            (b, a)
        };
        let mut parked = std::mem::take(&mut slot.ground);
        let selected = i == 0;
        let local = if selected { &mut *ground } else { &mut parked };
        let mut budget = frame;
        for o in other.open.iter().chain(&other.next) {
            budget.deduct(&o.stream);
        }
        drive_slot(
            &mut commands,
            &host,
            time.delta(),
            if selected {
                spatial.as_deref_mut()
            } else {
                None
            },
            slot,
            local,
            &views,
            sun,
            selected,
            shared,
            &mut budget,
        );
        frame.uploads = budget.uploads;
        frame.upload_bytes = budget.upload_bytes;
        slot.ground = parked;
    }
    #[cfg(feature = "render")]
    {
        state.upload_left = if host.config.still && !shared {
            u64::MAX
        } else {
            frame.upload_bytes
        };
    }
}
fn drive_slot(
    commands: &mut Commands,
    host: &Host,
    delta: Duration,
    spatial: Option<&mut SpatialWorld>,
    state: &mut RegionalSlot,
    ground: &mut AshfoxRegionalGround,
    views: &[Eye],
    sun: Option<DVec3>,
    selected: bool,
    shared: bool,
    budget: &mut RegionalBudget,
) {
    if let [
        Eye {
            at: metres, screen, ..
        },
    ] = views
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
    let flush = !shared && (host.config.still || state.filling_spawn());
    let by = |o: &OpenWorld| Drive {
        sun: sun.map(|v| o.placement.inverse(v)),
        shared,
        eyes: views.iter().map(|v| o.local_eye(*v)).collect(),
        reach: host.config.reach,
        still: host.config.still,
        flush,
        draw: host.renderer.is_some() && !views.is_empty(),
    };
    let stalled = |world: &mut OpenWorld| {
        !world.announced
            && world
                .stall
                .expired(delta, std::mem::take(&mut world.stream.progressed))
    };
    let Some(placement) = state.key().cloned() else {
        return;
    };
    let report = |commands: &mut Commands, generation, failed: Vec<(TileKey, String)>| {
        for (key, message) in failed {
            commands.trigger(AshfoxTileFailed {
                placement: placement.clone(),
                generation,
                key,
                message,
            });
        }
    };
    let mut arrived = false;
    if let Some(mut next) = state.next.take() {
        // A query-only cover may exist without any active mover. Replacing a live
        // simulation additionally requires the replacement's exact collision.
        let live = state.open.as_ref().is_some_and(|open| open.announced);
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
        let mut available = *budget;
        if let Some(open) = &state.open {
            available.deduct(&open.stream);
        }
        next.stream.allow(available);
        let failed = next.drive(commands, by(&next));
        report(commands, next.base.generation, failed);
        budget.spend(&next.stream);
        let covered = next.covers();
        if next.failure.is_none() && !covered && stalled(&mut next) {
            next.failure = Some("replacement spawn deadline".into());
        }
        if let Some(why) = next.failure.take() {
            next.close(commands);
            state.fail(commands, why);
        } else if covered {
            state.drop_open(commands);
            if selected {
                next.publish_collision(commands);
            }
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
        let mut available = *budget;
        if let Some(next) = &state.next {
            available.deduct(&next.stream);
        }
        open.stream.allow(available);
        let failed = open.drive(commands, by(open));
        report(commands, open.base.generation, failed);
        budget.spend(&open.stream);
        arrived = !covered && open.covers();
    }
    if open.failure.is_none()
        && !(arrived && open.installed)
        && let Err(why) = open.update_collision(spatial)
    {
        open.reject(None, why);
    }

    if ground.owner() != Some((&placement, open.base.generation)) && open.covers() {
        ground.open(
            (placement.clone(), open.base.generation),
            &open.index.header,
            open.voxels.clone(),
        );
    }
    for &key in &open.step.hide {
        ground.hide(key);
        commands.trigger(AshfoxTileLeft {
            placement: open.source.key.clone(),
            generation: open.base.generation,
            key,
        });
    }
    for &key in &open.step.show {
        if let Some(tile) = open.tiles.get(&key) {
            ground.show(key, tile.ground.clone());
        }
        commands.trigger(AshfoxTileShown {
            placement: open.source.key.clone(),
            generation: open.base.generation,
            key,
        });
    }
    open.collision.ground(ground, &open.stream);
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
            if selected {
                open.publish_collision(commands);
            }
            if !open.announced {
                open.announced = true;
                commands.trigger(AshfoxRegionalWorldReady {
                    placement: open.source.key.clone(),
                    generation: open.base.generation,
                });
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
            state.fail(commands, message);
        }
    }
}

fn close_on_exit(
    mut commands: Commands,
    mut tracker: ResMut<AshfoxAssetTracker>,
    mut state: ResMut<AshfoxRegionalState>,
    mut ground: ResMut<AshfoxRegionalGround>,
) {
    for slot in &mut state.slots {
        slot.close(&mut commands, &mut tracker);
        slot.ground.clear();
    }
    ground.clear();
    commands.remove_resource::<AshfoxRegionalWorlds>();
}

/// Streams [`AshfoxRegionalWorlds`] around the [`FloatingOriginObserver`] while the world phase is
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
