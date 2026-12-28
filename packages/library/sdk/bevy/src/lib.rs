//! Unified Bevy 0.20.1 integration workspace for Ashfox.
//!
//! Default features provide a headless server profile (`MinimalPlugins` + `AssetPlugin`) with
//! zero rendering, PBR, or meshopt crates. Enable the `client` feature for native glTF
//! instantiation via `WorldAssetRoot` / `GltfAssetLabel`, `ashfox-bevy-foundation`'s normalizing
//! GLB client asset source ([`register_ashfox_glb_source`], registered **before** `AssetPlugin`),
//! and `ashfox-bevy-look`'s native render bindings.
//!
//! ## Sound packs
//! Enable `--features audio` for WAV and Ogg Vorbis. Add `AshfoxPlugins`
//! after Bevy's `DefaultPlugins`, insert `audio::AshfoxSounds::new(manifest)`
//! with the game manifest handle and put a `SpatialListener` on the camera.
//! The generated world example accepts `--features client,audio`.
//! With `MinimalPlugins` and no Bevy AudioPlugin the same decisions run headless.
//!
//! ## Schedule Order (epic #3434)
//! In `Update`, [`configure_ashfox_sets`] enforces explicit [`bevy::ecs::schedule::ApplyDeferred`]
//! boundaries between:
//! `AssetSync -> OriginShift -> StreamDiff -> SpawnBudget -> LookBind -> AnimationSync -> SocketSync`.
//!
//! In `PostUpdate`, [`AshfoxRuntimePlugin`] chains:
//! `AnimationSystems -> TransformSystems::Propagate -> AshfoxPostSet::SocketConsumers`
//! so socket consumers always observe posed bone transforms and propagated global transforms.

pub mod audio;
#[cfg(feature = "audio")]
pub use audio::AshfoxAudioPlugin;

pub mod gameplay;
/// Synchronized direct and posed impact playback.
pub mod impact;
pub use gameplay::SpatialReader;
pub use gameplay::delta::*;
pub use gameplay::interact::*;
pub use gameplay::navigation::NavigationChange;

#[cfg(feature = "client")]
mod vfx;
#[cfg(feature = "client")]
pub use vfx::{AshfoxAttach, AshfoxEffect, AshfoxEffectFailed, AshfoxEffects};

pub use ashfox_bevy_animation as animation;
pub use ashfox_bevy_foundation as foundation;
pub use ashfox_bevy_look as look;
pub use ashfox_bevy_streaming as streaming;

pub use ashfox_bevy_animation::{
    ActorLayer, ActorLifecycleState, AshfoxAnimationActor, AshfoxAnimationCue,
    AshfoxAnimationPlugin, AshfoxGraphCache, AshfoxSocketAttachment, AshfoxSocketMap, ClipSpec,
    CueAuthority, CueEdge, CueKind, CuePayload, CuePosition, CueReason, CueRecord, CueSemantic,
    CueValue, GraphCacheKey, JointDef, MotionPurpose, PlayOptions, PoseBlend, PoseMask,
    SharedActorGraph, SkeletonSchema, shared_actor_graph_handle,
};
#[cfg(feature = "client")]
pub use ashfox_bevy_streaming::regional::AshfoxRegionalLook;
pub use ashfox_bevy_streaming::regional::{
    AshfoxRegionalConfig, AshfoxRegionalGround, AshfoxRegionalPlugin, AshfoxRegionalState,
    AshfoxRegionalWorld, AshfoxRegionalWorldFailed, AshfoxRegionalWorldReady, AshfoxTile,
    AshfoxTileFailed, AshfoxTileLeft, AshfoxTileShown, RegionalVoxels, VoxelError, VoxelRevision,
};

pub use ashfox_bevy_foundation::{
    AshfoxAssetRequest, AshfoxAssetState, AshfoxAssetStatusEvent, AshfoxAssetTracker,
    AshfoxAssetsPlugin, AshfoxGameManifest, AshfoxManifestError, AshfoxOriginConfig,
    AshfoxOriginPlugin, AshfoxRegionalGeneration, AshfoxSet, AshfoxWorldEntry, AshfoxWorldPhase,
    AssetKey, CellLocalOffset, FloatingOriginObserver, FloatingOriginRoot, GridCell, ImpactMatrix,
    ImpactMatrixLoader, InterpolationHistory, OriginAnchor, OriginShiftEvent, SocketId,
    SpriteAtlas, SpriteAtlasLoader, SpritePlayer, SpriteSample, UiLoader, UiProduct,
    configure_ashfox_sets,
};
pub use ashfox_bevy_look::{
    AshfoxLookBinding, AshfoxLookPlan, AshfoxLookPlugin, AshfoxLookRegistry, BrdfSample,
    EnvironmentEnergySource, LookDiagnostic, LookError, LookStage, ResolvedPhysicalMaterial,
    bevy_reflectance_from_ior, dielectric_f0_from_ior, evaluate_brdf_angles, plan_world_look,
    plan_world_look_from_json, resolve_physical_material, schlick_fresnel,
};

#[cfg(feature = "client")]
pub use ashfox_bevy_foundation::{
    AshfoxGlbAssetReader, GlbDecodeLimits, GlbNormalizeError, GlbNormalizeStats, ashfox_glb_source,
    normalize_glb, register_ashfox_glb_source,
};
#[cfg(feature = "client")]
pub use ashfox_bevy_look::materials::{
    apply_physical_material_to_standard, calibrate_standard_material,
};
#[cfg(feature = "client")]
pub use ashfox_bevy_look::render::{
    AshfoxBoundMaterial, AshfoxGltfMaterialSource, AshfoxLookCamera, AshfoxLookDiagnostics,
    AshfoxLookEnvironmentMaps, AshfoxLookRenderStats, AshfoxLookSceneRoot, AshfoxLookSun,
    AshfoxMaterialCache, resolve_gltf_materials,
};

use bevy::MinimalPlugins;
use bevy::app::{
    AnimationSystems, App, Plugin, PluginGroup, PluginGroupBuilder, PostUpdate, Update,
};
use bevy::asset::AssetPlugin;
use bevy::ecs::{
    component::Component,
    entity::Entity,
    event::Event,
    lifecycle::Remove,
    observer::On,
    resource::Resource,
    schedule::{IntoScheduleConfigs, SystemSet},
    system::{Commands, Query, ResMut},
};
use bevy::state::state::OnExit;
use bevy::transform::{TransformPlugin, TransformSystems};
use std::collections::{HashMap, HashSet, VecDeque};

#[cfg(feature = "client")]
use bevy::asset::{AssetPath, AssetServer, Handle};
#[cfg(feature = "client")]
use bevy::gltf::GltfAssetLabel;
#[cfg(feature = "client")]
use bevy::state::state_scoped::DespawnOnExit;
#[cfg(feature = "client")]
use bevy::world_serialization::{WorldAsset, WorldAssetRoot, WorldSerializationPlugin};

/// `PostUpdate` ordering set for consumers reading posed bone and socket world transforms.
#[derive(Debug, Hash, PartialEq, Eq, Clone, Copy, SystemSet)]
pub enum AshfoxPostSet {
    /// Runs after [`AnimationSystems`] and [`TransformSystems::Propagate`].
    SocketConsumers,
}

/// Binds an ephemeral ECS entity to an authored stable [`AssetKey`] with a monotonic owner token.
#[derive(Component, Debug, Clone)]
pub struct AshfoxInstance {
    /// Stable authored identifier (never a persisted `Entity`).
    pub key: AssetKey,
    /// Immutable owner token preventing despawn of a superseded entity from clobbering its replacement.
    pub owner: u64,
}

/// Observer [`Event`] emitted when a mounted [`AshfoxInstance`] finishes scene instantiation.
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxInstanceReady {
    /// Authored stable identifier.
    pub key: AssetKey,
    /// Ephemeral mounted entity.
    pub entity: Entity,
}

/// Observer [`Event`] dispatched exactly once per deduplicated queued change in [`AshfoxSet::SpawnBudget`].
#[derive(Event, Debug, Clone, PartialEq, Eq)]
pub struct AshfoxChangeDispatched {
    /// Target authored stable identifier.
    pub key: AssetKey,
    /// Live ephemeral entity currently bound to `key`, if any.
    pub entity: Option<Entity>,
    /// Change payload label.
    pub label: String,
    /// World session generation when this change was accepted.
    pub generation: u64,
}

struct InstanceEntry {
    owner: u64,
    entity: Entity,
    ready: bool,
    resident: bool,
}

/// Runtime-only registry mapping authored stable [`AssetKey`] values to ephemeral entities.
///
/// Cleared automatically on `OnExit(AshfoxWorldPhase::Active)`.
#[derive(Resource, Default)]
pub struct AshfoxInstanceMap {
    next_owner: u64,
    pending: Vec<(AshfoxInstance, gameplay::entities::Pending)>,
    entries: HashMap<AssetKey, InstanceEntry>,
}

impl AshfoxInstanceMap {
    /// Iterate bound roots only when all queued changes and loads have settled.
    pub fn settled(&self) -> Option<impl Iterator<Item = (&AssetKey, Entity, u64)> + '_> {
        (self.pending.is_empty() && self.entries.values().all(|e| e.ready))
            .then(|| self.entries.iter().map(|(k, e)| (k, e.entity, e.owner)))
    }

    /// Reserves a fresh owner token for `key`.
    pub fn reserve_owner(&mut self, _key: &AssetKey) -> u64 {
        self.next_owner = self.next_owner.wrapping_add(1).max(1);
        self.next_owner
    }

    /// Binds `(key, owner)` to `entity`, returning any superseded entity to despawn.
    pub fn bind(&mut self, key: AssetKey, owner: u64, entity: Entity) -> Option<Entity> {
        self.entries
            .insert(
                key,
                InstanceEntry {
                    owner,
                    entity,
                    ready: false,
                    resident: true,
                },
            )
            .map(|prev| prev.entity)
    }

    /// Marks `(key, owner)` ready if it still owns `key`.
    pub fn mark_ready(&mut self, key: &AssetKey, owner: u64) -> bool {
        if let Some(entry) = self.entries.get_mut(key)
            && entry.owner == owner
        {
            entry.ready = true;
            return true;
        }
        false
    }

    /// Returns the live ephemeral entity bound to `key`.
    pub fn entity(&self, key: &AssetKey) -> Option<Entity> {
        self.entries.get(key).map(|e| e.entity)
    }

    /// Returns whether `key` is bound and ready.
    pub fn is_ready(&self, key: &AssetKey) -> bool {
        self.entries.get(key).is_some_and(|e| e.ready)
    }

    /// Returns the count of currently tracked live instances.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Returns `true` when no instances are tracked.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    fn release_if_owner(&mut self, key: &AssetKey, owner: u64) -> bool {
        if self.entries.get(key).is_some_and(|e| e.owner == owner) {
            self.entries.remove(key);
            true
        } else {
            false
        }
    }

    fn clear(&mut self) {
        self.pending.clear();
        self.entries.clear();
    }
}

struct QueuedChange {
    key: AssetKey,
    label: String,
    generation: u64,
}

/// Deduplicated, session-scoped change queue drained once per frame in [`AshfoxSet::SpawnBudget`].
#[derive(Resource, Default)]
pub struct AshfoxChangeQueue {
    generation: u64,
    pending: VecDeque<QueuedChange>,
    pending_keys: HashSet<(u64, AssetKey, String)>,
    /// Total changes dispatched across sessions.
    pub dispatched_total: u64,
    /// Total stale or duplicate changes dropped.
    pub dropped_total: u64,
}

impl AshfoxChangeQueue {
    /// Returns the active world session generation.
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Returns the number of changes waiting to be dispatched.
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// Enqueues `(key, label)` for the current session generation, ignoring duplicates.
    pub fn enqueue(&mut self, key: AssetKey, label: impl Into<String>) -> bool {
        self.enqueue_for_generation(self.generation, key, label)
    }

    /// Enqueues `(key, label)` for an explicit session `generation`, dropping stale or duplicate items.
    pub fn enqueue_for_generation(
        &mut self,
        generation: u64,
        key: AssetKey,
        label: impl Into<String>,
    ) -> bool {
        let label = label.into();
        if generation != self.generation
            || !self
                .pending_keys
                .insert((generation, key.clone(), label.clone()))
        {
            self.dropped_total += 1;
            return false;
        }
        self.pending.push_back(QueuedChange {
            key,
            label,
            generation,
        });
        true
    }

    fn reset_session(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.dropped_total += self.pending.len() as u64;
        self.pending.clear();
        self.pending_keys.clear();
    }
}

fn dispatch_queued_changes(
    mut queue: ResMut<AshfoxChangeQueue>,
    instances: bevy::ecs::system::Res<AshfoxInstanceMap>,
    mut commands: Commands,
) {
    while let Some(item) = queue.pending.pop_front() {
        queue
            .pending_keys
            .remove(&(item.generation, item.key.clone(), item.label.clone()));
        if item.generation != queue.generation {
            queue.dropped_total += 1;
            continue;
        }
        queue.dispatched_total += 1;
        commands.trigger(AshfoxChangeDispatched {
            entity: instances.entity(&item.key),
            key: item.key,
            label: item.label,
            generation: item.generation,
        });
    }
}

fn on_instance_removed(
    removed: On<Remove<AshfoxInstance>>,
    instances: Query<&AshfoxInstance>,
    mut map: ResMut<AshfoxInstanceMap>,
) {
    if let Ok(inst) = instances.get(removed.entity) {
        map.release_if_owner(&inst.key, inst.owner);
    }
}

fn cleanup_host_on_exit(mut map: ResMut<AshfoxInstanceMap>, mut queue: ResMut<AshfoxChangeQueue>) {
    map.clear();
    queue.reset_session();
}

#[cfg(feature = "client")]
fn failed_instances(
    mut failures: bevy::prelude::MessageReader<bevy::asset::AssetLoadFailedEvent<WorldAsset>>,
    roots: Query<(&AshfoxInstance, &WorldAssetRoot)>,
    mut map: ResMut<AshfoxInstanceMap>,
) {
    for failure in failures.read() {
        for (instance, root) in &roots {
            if root.0.id() == failure.id {
                map.command(instance, gameplay::entities::EntityCommand::Remove);
            }
        }
    }
}

#[cfg(feature = "client")]
fn on_gltf_instance_ready(
    ready: On<animation::gltf::ActorSceneReady>,
    instances: Query<&AshfoxInstance>,
    mut map: ResMut<AshfoxInstanceMap>,
) {
    let Ok(inst) = instances.get(ready.entity) else {
        return;
    };
    map.command(inst, gameplay::entities::EntityCommand::Ready);
}

/// Loads a glTF scene via [`GltfAssetLabel::Scene`] and binds it to `key` under `AshfoxWorldPhase::Active`.
///
/// On [`AshfoxInstanceReady`], a scene with an animated rig exposes its [`AshfoxAnimationActor`],
/// [`bevy::animation::AnimationPlayer`] and [`AshfoxSocketMap`] on the returned entity.
/// Play an authored action with [`AshfoxAnimationActor::play`]. Static scenes have no controller.
///
/// Replaces and despawns any prior entity registered for the same `key` without allowing the
/// superseded entity's removal observer to clear the new entry.
#[cfg(feature = "client")]
pub fn spawn_gltf_instance(
    commands: &mut Commands,
    asset_server: &AssetServer,
    instances: &mut AshfoxInstanceMap,
    key: AssetKey,
    glb_path: impl Into<AssetPath<'static>>,
    scene_index: usize,
) -> Entity {
    let handle: Handle<WorldAsset> =
        asset_server.load(GltfAssetLabel::Scene(scene_index).from_asset(glb_path));
    let entity = commands
        .spawn((
            WorldAssetRoot(handle),
            animation::gltf::ActorScene,
            AshfoxLookSceneRoot { key: key.clone() },
            bevy::prelude::Visibility::Hidden,
        ))
        .id();
    let instance = instances.adopt(key, entity);
    commands.entity(entity).insert((
        instance,
        animation::FixedActor::default(),
        DespawnOnExit(AshfoxWorldPhase::Active),
    ));
    entity
}

/// Non-empty runtime coordinator enforcing `PostUpdate` pose/transform ordering, instance
/// mapping, single-dispatch change queues, and state-exit cleanup.
#[derive(Default)]
pub struct AshfoxRuntimePlugin;

impl Plugin for AshfoxRuntimePlugin {
    fn build(&self, app: &mut App) {
        if !app.is_plugin_added::<TransformPlugin>() {
            app.add_plugins(TransformPlugin);
        }
        #[cfg(feature = "client")]
        if !app.is_plugin_added::<WorldSerializationPlugin>() {
            app.add_plugins(WorldSerializationPlugin);
        }
        gameplay::entities::install(app);
        gameplay::feedback::install(app);
        impact::install(app);
        configure_ashfox_sets(app);
        app.configure_sets(
            PostUpdate,
            (
                AnimationSystems,
                TransformSystems::Propagate,
                AshfoxPostSet::SocketConsumers,
            )
                .chain(),
        )
        .init_resource::<AshfoxInstanceMap>()
        .init_resource::<AshfoxChangeQueue>()
        .add_systems(
            Update,
            dispatch_queued_changes.in_set(AshfoxSet::SpawnBudget),
        )
        .add_systems(OnExit(AshfoxWorldPhase::Active), cleanup_host_on_exit)
        .add_observer(on_instance_removed);
        #[cfg(any(feature = "audio", feature = "client"))]
        app.add_observer(block_cues);
        #[cfg(not(feature = "audio"))]
        app.add_systems(Update, audio::report_disabled);
        #[cfg(feature = "client")]
        app.add_observer(on_gltf_instance_ready)
            .add_systems(Update, failed_instances.in_set(AshfoxSet::AssetSync))
            .add_plugins(vfx::EffectsPlugin);
    }
}

#[cfg(any(feature = "audio", feature = "client"))]
fn block_cues(
    event: On<VoxelRevision>,
    state: bevy::prelude::Res<AshfoxRegionalState>,
    origin: bevy::prelude::Res<OriginAnchor>,
    config: bevy::prelude::Res<AshfoxOriginConfig>,
    packs: bevy::prelude::Res<bevy::asset::Assets<AshfoxGameManifest>>,
    mut commands: Commands,
) {
    use foundation::assets::game::StateCueKind;
    let Some(index) = state.index() else { return };
    let offset = origin.cell.0.as_dvec3() * config.cell_size_m;
    for (cell, cue) in &event.1 {
        let pack = state
            .block_pack()
            .filter(|handle| {
                packs
                    .get(*handle)
                    .is_some_and(|p| p.assets.iter().any(|entry| entry.id().as_str() == cue.name))
            })
            .cloned();
        let point = ((bevy::math::IVec3::from_array(*cell).as_dvec3() + 0.5)
            * index.header.block_meters
            - offset)
            .as_vec3();
        let name = cue.name.clone();
        match cue.kind {
            StateCueKind::Sound => {
                #[cfg(feature = "audio")]
                {
                    let owner = event.observer();
                    commands.queue(move |world: &mut bevy::prelude::World| {
                        if !world.contains_resource::<audio::AshfoxSounds>()
                            && let Some(handle) = &pack
                        {
                            world.insert_resource(audio::AshfoxSounds::new(handle.clone()));
                        }
                        if let Some(mut sounds) = world.get_resource_mut::<audio::AshfoxSounds>() {
                            sounds.block(owner, point, name, pack.as_ref());
                        }
                    });
                }
            }
            StateCueKind::Vfx => {
                #[cfg(feature = "client")]
                {
                    let mut effect =
                        commands.spawn(bevy::prelude::Transform::from_translation(point));
                    let mut fx = AshfoxEffect::new(name, effect.id());
                    fx.attach = AshfoxAttach::World;
                    if let Some(handle) = pack {
                        effect.insert(AshfoxEffects(handle));
                    }
                    effect.insert(fx);
                }
            }
        }
    }
}

/// Canonical Bevy 0.20.1 plugin group composing all Ashfox domains exactly once.
///
/// Includes Assets, Origin, Regional world, Look, Animation, and Runtime
/// ordering/lifecycle.
#[derive(Default)]
pub struct AshfoxPlugins;

impl PluginGroup for AshfoxPlugins {
    fn build(self) -> PluginGroupBuilder {
        let group = PluginGroupBuilder::start::<Self>()
            .add(AshfoxAssetsPlugin)
            .add(AshfoxOriginPlugin)
            .add(AshfoxRegionalPlugin)
            .add(AshfoxLookPlugin::new())
            .add(AshfoxAnimationPlugin)
            .add(AshfoxRuntimePlugin);
        #[cfg(feature = "audio")]
        let group = group.add(AshfoxAudioPlugin);
        group
    }
}

/// Builds a headless server [`App`] using `MinimalPlugins`, `AssetPlugin`, and [`AshfoxPlugins`].
pub fn build_server_app(asset_plugin: AssetPlugin) -> App {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, asset_plugin, AshfoxPlugins));
    app
}
