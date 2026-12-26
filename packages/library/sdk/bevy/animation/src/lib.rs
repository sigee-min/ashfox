//! Renderer-free Bevy 0.20.1 masked actor layer blending and deterministic cue delivery.
//!
//! Matches the single canonical layer, mask, crossfade, cue, and socket contract used by
//! `packages/library/sdk/three/core/actor.ts`:
//! - Role masks resolve from validated skeleton identities into disjoint `Base` and `Upper`
//!   sets plus `Full` (all validated joints).
//! - Independent `Base` and `Upper` clocks and weights ensure fading one layer never stops
//!   the other; `Full` takes priority and fades out lower/upper weights without pops or
//!   orphan weights.
//! - One immutable `Handle<AnimationGraph>` is shared per `(archetype, clip_set)` in
//!   [`AshfoxGraphCache`]; handles are released when unused or unloaded.
//! - Cues follow `CueAuthority::Incoming`, retain time across wraps and multi-loop ticks,
//!   reconcile active windows, and trigger [`AshfoxAnimationCue`] via observers.
//! - Sockets resolve via [`ChildOf`] in [`AshfoxSet::SocketSync`] after pose updates.

use ashfox_bevy_foundation::{AshfoxSet, AssetKey, SocketId, configure_ashfox_sets};
use bevy::animation::{
    AnimationClip, AnimationPlayer, AnimationPlugin, AnimationTargetId, RepeatAnimation,
    graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex},
};
use bevy::app::{App, Plugin, PostUpdate, Update};
use bevy::asset::{AssetId, Assets, Handle};
use bevy::ecs::{
    component::Component,
    entity::Entity,
    event::EntityEvent,
    hierarchy::ChildOf,
    lifecycle::Discard,
    observer::On,
    resource::Resource,
    schedule::IntoScheduleConfigs,
    system::{Commands, Query, Res, ResMut},
};
use bevy::math::Vec3;
use bevy::platform::collections::{HashMap, HashSet};
use bevy::time::Time;
use bevy::transform::components::Transform;
use bevy::transform::{TransformSystems, components::GlobalTransform};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use thiserror::Error;

/// Mask group index assigned to lower-body/locomotion joints.
pub const MASK_GROUP_LOWER: u32 = 0;
/// Mask group index assigned to upper-body/action joints.
pub const MASK_GROUP_UPPER: u32 = 1;
/// Exclusion bitmask applied to upper-body clip nodes (masks out lower-body bones).
pub const MASK_EXCLUDE_LOWER: u64 = 1 << MASK_GROUP_LOWER;
/// Exclusion bitmask applied to lower-body clip nodes (masks out upper-body bones).
pub const MASK_EXCLUDE_UPPER: u64 = 1 << MASK_GROUP_UPPER;

const MAX_LOOP_WRAPS: u64 = 1_000_000;

/// Independent animation layer roles shared across Three.js and Bevy.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActorLayer {
    /// Lower-body locomotion layer (root, pelvis, legs, tail).
    Base,
    /// Upper-body action layer (spine, chest, neck, head, arms, hands, weapon, digits).
    Upper,
    /// Full-body priority layer (death, dodge rolls, full-body overrides).
    Full,
}

impl ActorLayer {
    /// Canonical evaluation order.
    pub const ALL: [Self; 3] = [Self::Base, Self::Upper, Self::Full];
}

/// Authority rule specifying who emits cues during a crossfade.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueAuthority {
    /// Only the incoming clip on a layer emits cues; outgoing fading clips are silent.
    #[default]
    Incoming,
}

/// Cue category matching `AshfoxCueRecord.kind` in the Three.js runtime.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueKind {
    /// Visual effect spawn cue.
    Vfx,
    /// Audio playback cue.
    Sound,
    /// Gameplay observer event cue.
    Event,
}

/// Motion purpose used to determine compatible stride phase-matching.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MotionPurpose {
    /// Looping locomotion stride eligible for phase matching on `Base`.
    Stride,
    /// Symmetric locomotion cycle.
    SymmetricStride,
    /// Neutral resting pose.
    Rest,
    /// Full-body collapse.
    Collapse,
    /// Discrete action clip.
    Action,
    /// Resting aim pose.
    AimRest,
    /// Active aim pose.
    Aim,
}

/// Nominal joint roles matching Ashfox `rig_contract` declarations.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JointRole {
    /// Root joint.
    Root,
    /// Pelvis / hips joint.
    Hips,
    /// Spine joint.
    Spine,
    /// Chest joint.
    Chest,
    /// Neck joint.
    Neck,
    /// Head joint.
    Head,
    /// Upper limb segment.
    UpperLimb,
    /// Lower limb segment.
    LowerLimb,
    /// Terminal limb segment.
    EndLimb,
    /// Digit / ear / jaw accessory joint.
    Digit,
    /// Tail segment.
    Tail,
    /// Wing joint, distinct from a segment of a wing limb.
    Wing,
    /// Held prop / weapon joint.
    Prop,
}

/// Limb kind disambiguating upper vs lower limb segments.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimbKind {
    /// Arm limb (upper body).
    Arm,
    /// Leg limb (base/lower body).
    Leg,
    /// Tentacle limb without an implicit layer.
    Tentacle,
    /// Wing limb (upper body).
    Wing,
}

/// Authored identity and optional semantics on a glTF node.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointBinding {
    /// Resolved partial-body membership. Unclassified joints play on Full only.
    pub layer: Option<ActorLayer>,
    /// Stable rig identifier.
    pub id: String,
    /// Authored parent, absent on the root.
    pub parent_id: Option<String>,
    /// Role for masked playback.
    pub role: Option<JointRole>,
    /// Limb classification.
    pub limb: Option<LimbKind>,
    /// Left, right or explicitly unsided.
    pub side: Option<String>,
    /// Front or back limb pair.
    pub pair: Option<String>,
    /// Rig locomotion family.
    pub locomotion: Option<String>,
    /// Authored attachment identifier.
    pub attachment: Option<String>,
}

/// A joint bound to a native animation target.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct JointDef {
    /// Authored semantics.
    pub binding: JointBinding,
    /// Native path identity shared by the graph and clip curves.
    pub target_id: AnimationTargetId,
}

impl JointDef {
    /// Creates a validated joint definition deriving [`AnimationTargetId`] from its name.
    pub fn new(
        id: impl Into<String>,
        role: JointRole,
        limb: Option<LimbKind>,
        layer: ActorLayer,
    ) -> Self {
        let id = id.into();
        let target_id = AnimationTargetId::from_iter([id.as_str()]);
        Self {
            binding: JointBinding {
                id,
                role: Some(role),
                layer: Some(layer),
                limb,
                ..Default::default()
            },
            target_id,
        }
    }
}

/// Validated skeleton mask schema mapping joint identities to disjoint `Base`/`Upper` groups.
#[derive(Clone, Debug)]
pub struct SkeletonSchema {
    all: HashSet<String>,
    base: HashSet<String>,
    upper: HashSet<String>,
    joints: Vec<JointDef>,
}

impl SkeletonSchema {
    /// Builds and validates a skeleton schema, rejecting empty/duplicate joints.
    pub fn new(joints: Vec<JointDef>) -> Result<Self, AnimationError> {
        let mut all = HashSet::new();
        let mut base = HashSet::new();
        let mut upper = HashSet::new();
        for JointDef { binding: joint, .. } in &joints {
            if joint.id.trim().is_empty() {
                return Err(AnimationError::UnknownJoint {
                    joint: joint.id.clone(),
                    layer: ActorLayer::Full,
                });
            }
            if !all.insert(joint.id.clone()) {
                return Err(AnimationError::DuplicateJoint {
                    joint: joint.id.clone(),
                });
            }
            match joint.layer {
                Some(ActorLayer::Base) => {
                    base.insert(joint.id.clone());
                }
                Some(ActorLayer::Upper) => {
                    upper.insert(joint.id.clone());
                }
                Some(ActorLayer::Full) | None => {}
            }
        }
        Ok(Self {
            all,
            base,
            upper,
            joints,
        })
    }

    /// Returns all validated joints in declaration order.
    pub fn joints(&self) -> &[JointDef] {
        &self.joints
    }

    /// Returns the joint IDs assigned to `layer`.
    pub fn role_mask(&self, layer: ActorLayer) -> &HashSet<String> {
        match layer {
            ActorLayer::Base => &self.base,
            ActorLayer::Upper => &self.upper,
            ActorLayer::Full => &self.all,
        }
    }

    /// Validates an optional explicit sub-mask against the skeleton and layer role mask.
    pub fn validate_mask(
        &self,
        layer: ActorLayer,
        explicit: Option<&[String]>,
    ) -> Result<(), AnimationError> {
        let Some(mask) = explicit else {
            return Ok(());
        };
        if mask.is_empty() {
            return Err(AnimationError::EmptyMask { layer });
        }
        let allowed = self.role_mask(layer);
        for joint in mask {
            if !self.all.contains(joint) {
                return Err(AnimationError::UnknownJoint {
                    joint: joint.clone(),
                    layer,
                });
            }
            if layer != ActorLayer::Full && !allowed.contains(joint) {
                return Err(AnimationError::ChannelOutsideMask {
                    clip: String::new(),
                    joint: joint.clone(),
                    layer,
                });
            }
        }
        Ok(())
    }

    /// Validates that every joint targeted by `clip` lies within `layer` and optional sub-mask.
    pub fn validate_clip_targets(
        &self,
        clip_name: &str,
        targets: &[String],
        layer: ActorLayer,
        explicit: Option<&[String]>,
    ) -> Result<(), AnimationError> {
        self.validate_mask(layer, explicit)?;
        let allowed = self.role_mask(layer);
        let sub: Option<HashSet<&str>> = explicit.map(|m| m.iter().map(String::as_str).collect());
        for joint in targets {
            let in_mask = sub
                .as_ref()
                .map_or_else(|| allowed.contains(joint), |s| s.contains(joint.as_str()));
            if !in_mask {
                return Err(AnimationError::ChannelOutsideMask {
                    clip: clip_name.to_owned(),
                    joint: joint.clone(),
                    layer,
                });
            }
        }
        Ok(())
    }

    fn applies_to_layer(&self, layer: ActorLayer, targets: &[String]) -> bool {
        let allowed = self.role_mask(layer);
        targets.iter().all(|j| allowed.contains(j))
    }
}

/// Fail-closed validation errors returned before mutating any actor state.
#[derive(Debug, Error, Clone, PartialEq)]
pub enum AnimationError {
    /// A native binding was missing, ambiguous or malformed.
    #[error("animation binding: {0}")]
    Binding(String),
    /// Requested clip is not registered on the actor's shared graph.
    #[error("missing animation clip '{clip}' on layer {layer:?}")]
    MissingClip {
        /// Clip name requested.
        clip: String,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Duration was negative, NaN, or infinite.
    #[error("invalid duration ({value}) on layer {layer:?}")]
    InvalidDuration {
        /// Rejected value.
        value: f32,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Time scale was non-positive, NaN, or infinite.
    #[error("invalid time scale ({value}) on layer {layer:?}")]
    InvalidTimeScale {
        /// Rejected value.
        value: f32,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Weight was outside `[0, 1]`, NaN, or infinite.
    #[error("invalid weight ({value}) on layer {layer:?}")]
    InvalidWeight {
        /// Rejected value.
        value: f32,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Explicit mask was empty.
    #[error("explicit mask must be non-empty on layer {layer:?}")]
    EmptyMask {
        /// Target layer.
        layer: ActorLayer,
    },
    /// Joint name does not belong to the validated skeleton schema.
    #[error("unknown skeleton joint '{joint}' on layer {layer:?}")]
    UnknownJoint {
        /// Rejected joint name.
        joint: String,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Duplicate joint ID in skeleton schema.
    #[error("duplicate skeleton joint '{joint}'")]
    DuplicateJoint {
        /// Duplicate joint name.
        joint: String,
    },
    /// Clip channel or explicit mask targets a joint outside the resolved layer mask.
    #[error("clip '{clip}' channel '{joint}' is outside layer {layer:?} mask")]
    ChannelOutsideMask {
        /// Clip name (empty for mask validation).
        clip: String,
        /// Out-of-mask joint name.
        joint: String,
        /// Target layer.
        layer: ActorLayer,
    },
    /// Archetype graph key is not registered in [`AshfoxGraphCache`].
    #[error("unknown animation graph key '{archetype}' / '{clip_set}'")]
    UnknownArchetype {
        /// Archetype key.
        archetype: String,
        /// Clip set identifier.
        clip_set: String,
    },
    /// Requested socket ID is absent from the host's [`AshfoxSocketMap`].
    #[error("unknown socket '{socket}'")]
    UnknownSocket {
        /// Missing socket identifier.
        socket: String,
    },
    /// Actor lifecycle does not permit playback transitions.
    #[error("cannot mutate actor in lifecycle state {state:?}")]
    InvalidState {
        /// Current lifecycle state.
        state: ActorLifecycleState,
    },
}

mod timeline;
mod travel;
pub use travel::{TravelCurve, LocalTravel};
pub use timeline::{CueEdge, CuePayload, CuePosition, CueReason, CueRecord, CueSemantic, CueValue};

/// Clip registration metadata bound into a shared [`AnimationGraph`].
#[derive(Clone, Debug)]
pub struct ClipSpec {
    /// Canonical native clip identity.
    pub id: String,
    /// Authored actions, all sharing this handle.
    pub actions: Vec<String>,
    /// Clip duration in seconds (`>= 0`).
    pub duration: f32,
    /// Whether the clip loops by default.
    pub looping: bool,
    /// Optional motion purpose controlling stride phase-matching.
    pub purpose: Option<MotionPurpose>,
    /// Validated joint IDs animated by this clip's channels.
    pub target_joints: Vec<String>,
    /// Authored/generated cue records in normalized timeline order.
    pub cues: Vec<CueRecord>,
    /// Shared Bevy [`AnimationClip`] handle.
    pub handle: Handle<AnimationClip>,
}

#[derive(Clone, Debug)]
struct ClipMeta {
    duration: f32,
    looping: bool,
    purpose: Option<MotionPurpose>,
    target_joints: Vec<String>,
    cues: Arc<[CueRecord]>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum ClipSource {
    Asset(AssetId<AnimationClip>),
    #[cfg(feature = "client")]
    Baked(Arc<str>),
}

type BoundClip = (String, Vec<String>, ClipSource);

/// Cache key identifying one immutable shared [`AnimationGraph`] instance.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct GraphCacheKey {
    /// Rig archetype asset key.
    pub archetype: AssetKey,
    rig: Arc<[JointDef]>,
    clips: Arc<[BoundClip]>,
}

impl GraphCacheKey {
    fn unknown(&self) -> AnimationError {
        AnimationError::UnknownArchetype {
            archetype: self.archetype.as_str().to_owned(),
            clip_set: self
                .clips
                .iter()
                .map(|c| c.0.as_str())
                .collect::<Vec<_>>()
                .join(", "),
        }
    }
    fn new(
        archetype: AssetKey,
        schema: &SkeletonSchema,
        clips: &[ClipSpec],
        source: impl Fn(&ClipSpec) -> ClipSource,
    ) -> Self {
        let mut rig = schema.joints().to_vec();
        rig.sort_by(|a, b| a.binding.id.cmp(&b.binding.id));
        let mut selection: Vec<_> = clips
            .iter()
            .map(|c| {
                let mut actions = c.actions.clone();
                actions.sort();
                (c.id.clone(), actions, source(c))
            })
            .collect();
        selection.sort_by(|a, b| a.0.cmp(&b.0));
        Self {
            archetype,
            rig: rig.into(),
            clips: selection.into(),
        }
    }
}

/// Native binding of one spawned glTF actor. Keep this scene's entities separate from other instances.
#[cfg(feature = "client")]
pub mod gltf {
    use super::*;
    use bevy::animation::AnimatedBy;
    use bevy::asset::LoadContext;
    use bevy::ecs::{
        entity::{EntityMapper, MapEntities},
        reflect::ReflectComponent,
        world::World,
    };
    use bevy::gltf::{
        GltfAssetLabel, GltfExtras, GltfLoaderSettings,
        extensions::{ErasedGltfExtensionHandler, GltfExtensionHandler, GltfExtensionHandlers},
        gltf as native,
    };
    use bevy::reflect::Reflect;
    use bevy::world_serialization::{WorldAssetRoot, WorldInstanceReady, WorldInstanceSpawner};

    /// Opts this scene root into actor binding. Placed scenery owns its own playback.
    #[derive(Component)]
    pub struct ActorScene;

    /// The scene has its own player and targets, or is static and needs none.
    #[derive(EntityEvent)]
    pub struct ActorSceneReady {
        /// Mounted scene root.
        pub entity: Entity,
    }

    /// A reference to the same validated clip metadata used for individual playback.
    #[derive(Clone)]
    pub struct CrowdRig(Arc<Rig>);

    impl CrowdRig {
        /// Obtain a rig without instantiating a scene or building an animation graph.
        pub fn from_world(world: &World) -> Option<Self> {
            world
                .iter_entities()
                .find_map(|e| e.get::<Binding>().map(|b| Self(b.0.clone())))
        }

        /// Resolve the same layer, duration and events as the individual player.
        pub fn clip(&self, action: &str) -> Option<(&ClipSpec, ActorLayer)> {
            let clip = self
                .0
                .clips
                .iter()
                .find(|c| c.actions.iter().any(|a| a == action))?;
            let layer = ActorLayer::ALL
                .into_iter()
                .find(|&l| self.0.schema.applies_to_layer(l, &clip.target_joints))?;
            Some((clip, layer))
        }

        /// Start or cut to one action. The previous clip closes its windows first.
        pub fn start(
            &self,
            previous: Option<(&str, PlaybackCursor)>,
            action: &str,
            phase: f32,
            entity: Entity,
            out: &mut Vec<AshfoxAnimationCue>,
        ) -> PlaybackCursor {
            let mut generation = 1;
            if let Some((old, mut cursor)) = previous {
                generation = cursor.generation + 1;
                self.track(old, entity, out)
                    .deliver(&mut cursor, None, false);
            }
            let mut cursor = PlaybackCursor {
                time: phase,
                generation,
                ..Default::default()
            };
            let mut track = self.track(action, entity, out);
            let position = cursor.position(track.duration);
            track.deliver(&mut cursor, Some(position), phase != 0.);
            cursor
        }

        fn track<'a>(
            &'a self,
            action: &str,
            entity: Entity,
            out: &'a mut Vec<AshfoxAnimationCue>,
        ) -> Track<'a> {
            let (clip, layer) = self.clip(action).expect("checked crowd action");
            Track {
                layer,
                entity,
                clip_id: &clip.id,
                cues: &clip.cues,
                duration: clip.duration,
                looping: clip.looping,
                out,
            }
        }

        /// Advance one crowd member through the shared cue boundary.
        pub fn advance(
            &self,
            cursor: &mut PlaybackCursor,
            entity: Entity,
            action: &str,
            dt: f32,
            out: &mut Vec<AshfoxAnimationCue>,
        ) {
            if dt > 0. && dt.is_finite() {
                self.track(action, entity, out).advance(cursor, dt, true);
            }
        }
    }

    struct Rig {
        key: GraphCacheKey,
        schema: SkeletonSchema,
        clips: Vec<ClipSpec>,
    }

    // Bevy remaps the scene entities as it clones this component into each instance.
    #[derive(Component, Clone, Reflect)]
    #[reflect(opaque)]
    #[reflect(Component, Clone)]
    #[component(map_entities)]
    struct Binding(Arc<Rig>, AshfoxSocketMap);

    impl MapEntities for Binding {
        fn map_entities<M: EntityMapper>(&mut self, mapper: &mut M) {
            for e in self
                .1
                .joints
                .values_mut()
                .chain(self.1.sockets.values_mut())
            {
                *e = mapper.get_mapped(*e);
            }
        }
    }

    #[derive(Default)]
    struct Loader {
        fingerprints: HashMap<String, Arc<str>>,
        clips: Vec<(String, String, Vec<AnimationTargetId>)>,
    }

    impl GltfExtensionHandler for Loader {
        fn dyn_clone(&self) -> Box<dyn ErasedGltfExtensionHandler> {
            Box::<Self>::default()
        }

        fn on_root(&mut self, _: &mut LoadContext, file: &native::Gltf, _: &GltfLoaderSettings) {
            // Clip ids identify motion declarations. Different binds can bake different curves
            // under the same id. Hash the actual sampler data once, independent of asset paths.
            let Some(blob) = &file.blob else { return };
            for animation in file.animations() {
                let Some(id) = animation.name() else { continue };
                let mut bytes = Vec::new();
                for channel in animation.channels() {
                    let target = channel.target();
                    let sampler = channel.sampler();
                    let name = target.node().name();
                    let track = (name, target.property(), sampler.interpolation());
                    serde_json::to_writer(&mut bytes, &track).unwrap();
                    for accessor in [sampler.input(), sampler.output()] {
                        let Some(view) = accessor.view() else { return };
                        if accessor.sparse().is_some()
                            || !matches!(view.buffer().source(), native::buffer::Source::Bin)
                        {
                            return;
                        }
                        let layout = (
                            accessor.offset(),
                            accessor.count(),
                            accessor.data_type(),
                            accessor.dimensions(),
                            accessor.normalized(),
                            view.stride(),
                            view.length(),
                        );
                        serde_json::to_writer(&mut bytes, &layout).unwrap();
                        let Some(data) =
                            blob.get(view.offset()..view.offset().saturating_add(view.length()))
                        else {
                            return;
                        };
                        bytes.extend_from_slice(data);
                    }
                }
                if let Some(extras) = animation.extras() {
                    bytes.extend_from_slice(extras.get().as_bytes());
                }
                self.fingerprints.insert(
                    id.into(),
                    ashfox_bevy_foundation::assets::sha256_hex(&bytes).into(),
                );
            }
        }

        fn on_animation(
            &mut self,
            _: &mut LoadContext,
            animation: &native::Animation,
            clip: &mut AnimationClip,
        ) {
            let extras = animation.extras().as_ref().map_or("", |raw| raw.get());
            self.clips.push((
                animation.name().unwrap_or_default().into(),
                extras.into(),
                clip.curves().keys().copied().collect(),
            ));
        }

        fn on_scene_completed(
            &mut self,
            context: &mut LoadContext,
            scene: &native::Scene,
            root: Entity,
            world: &mut World,
        ) {
            if self.clips.is_empty() {
                return;
            }
            let Some(raw) = scene.extras() else { return };
            let Ok(meta) = serde_json::from_str::<serde_json::Value>(raw.get()) else {
                return;
            };
            let Some(contract) = meta["ashfox"]["rig"]["contract"].as_str() else {
                return;
            };
            let mut nodes = world.query::<(Entity, &GltfExtras, Option<&AnimationTargetId>)>();
            match bind(self, context, contract, nodes.iter(world)) {
                Ok(binding) => {
                    world.entity_mut(root).insert(binding);
                }
                Err(error) => bevy::log::error!("{}: {error}", context.path()),
            }
        }
    }

    pub(super) fn install(app: &mut App) {
        app.init_resource::<GltfExtensionHandlers>()
            .register_type::<Binding>()
            .add_observer(unmount)
            .add_observer(ready);
        app.world()
            .resource::<GltfExtensionHandlers>()
            .0
            .write_blocking()
            .push(Box::<Loader>::default());
    }

    fn unmount(
        event: On<Discard<WorldAssetRoot>>,
        roots: Query<(), bevy::ecs::query::With<ActorScene>>,
        mut commands: Commands,
    ) {
        if roots.contains(event.entity) {
            commands.entity(event.entity).try_remove::<(
                AshfoxAnimationActor,
                AshfoxSocketMap,
                AnimationPlayer,
                AnimationGraphHandle,
            )>();
        }
    }

    fn ready(
        event: On<WorldInstanceReady>,
        roots: Query<(), bevy::ecs::query::With<ActorScene>>,
        spawner: Res<WorldInstanceSpawner>,
        scene: (Query<(Entity, &Binding)>, Query<&AnimatedBy>),
        mut cache: ResMut<AshfoxGraphCache>,
        mut graphs: ResMut<Assets<AnimationGraph>>,
        mut commands: Commands,
    ) -> bevy::ecs::error::Result {
        let entity = event.entity;
        if !roots.contains(entity) {
            return Ok(());
        }
        let members = || spawner.iter_instance_entities(event.instance_id);
        let (bindings, targets) = scene;
        if let Some((source, Binding(rig, sockets))) = members().find_map(|e| bindings.get(e).ok())
        {
            commands.entity(source).remove::<Binding>();
            let key = cache.register(
                rig.key.clone(),
                || (rig.schema.clone(), rig.clips.clone()),
                &mut graphs,
            )?;
            let handle = shared_actor_graph_handle(&mut cache, &key)?;
            for e in members().filter(|&e| targets.contains(e)) {
                commands
                    .entity(e)
                    .remove::<AnimationPlayer>()
                    .insert(AnimatedBy(entity));
            }
            commands.entity(entity).insert((
                AshfoxAnimationActor::new(key),
                AnimationPlayer::default(),
                handle,
                sockets.clone(),
            ));
        }
        commands.trigger(ActorSceneReady { entity });
        Ok(())
    }

    #[derive(Deserialize)]
    struct ClipExtras {
        #[serde(rename = "ashfoxActions")]
        actions: Vec<String>,
        #[serde(rename = "ashfoxDurationSeconds")]
        duration: f32,
        #[serde(rename = "ashfoxLoop")]
        mode: String,
        #[serde(rename = "ashfoxPurpose")]
        purpose: Option<MotionPurpose>,
        #[serde(rename = "ashfoxCues", default)]
        cues: Vec<CueRecord>,
    }

    fn bind<'a>(
        loader: &Loader,
        context: &mut LoadContext,
        contract: &str,
        nodes: impl IntoIterator<Item = (Entity, &'a GltfExtras, Option<&'a AnimationTargetId>)>,
    ) -> Result<Binding, AnimationError> {
        let mut sockets = AshfoxSocketMap::new();
        let mut joints = Vec::new();
        let mut targets = HashMap::new();

        for (entity, extras, target) in nodes {
            let invalid = |e| AnimationError::Binding(format!("node {entity} extras: {e}"));
            let mut node: serde_json::Value =
                serde_json::from_str(&extras.value).map_err(invalid)?;
            let data = &node["ashfox"];
            if data["hook"]["kind"] == "anchor" {
                let id = data["hook"]["id"].as_str().unwrap_or_default();
                let socket = SocketId::new(id)
                    .map_err(|e| AnimationError::Binding(format!("node {entity} socket: {e}")))?;
                if sockets.sockets.insert(socket.into(), entity).is_some() {
                    return Err(AnimationError::Binding(format!(
                        "ambiguous socket '{id}' at node {entity}"
                    )));
                }
                continue;
            }
            let Some(&target_id) = target else { continue };
            let binding: JointBinding = if data.get("id").is_some() {
                serde_json::from_value(node["ashfox"].take()).map_err(invalid)?
            } else if node["ashfoxTags"]
                .as_array()
                .is_some_and(|tags| tags.iter().any(|tag| tag == "expression-variant"))
            {
                let id = node["ashfoxId"].as_str().unwrap_or_default().to_owned();

                JointBinding {
                    id,
                    layer: Some(ActorLayer::Upper),
                    ..Default::default()
                }
            } else {
                continue;
            };
            if targets.insert(target_id, binding.id.clone()).is_some() {
                return Err(AnimationError::Binding(format!(
                    "ambiguous target for '{}' at node {entity}",
                    binding.id
                )));
            }
            sockets.joints.insert(binding.id.clone(), entity);
            joints.push(JointDef { binding, target_id });
        }
        let schema = SkeletonSchema::new(joints)?;
        let mut clips = Vec::new();
        for (index, (name, raw, curves)) in loader.clips.iter().enumerate() {
            let error = |detail: &str| {
                AnimationError::Binding(format!("animation {index} '{name}': {detail}"))
            };
            let handle = context.get_label_handle(GltfAssetLabel::Animation(index).to_string());
            let extras: ClipExtras =
                serde_json::from_str(raw).map_err(|e| error(&e.to_string()))?;
            let target_joints = curves
                .iter()
                .map(|target| {
                    targets
                        .get(target)
                        .cloned()
                        .ok_or_else(|| error(&format!("unbound target {target:?}")))
                })
                .collect::<Result<_, _>>()?;
            for cue in &extras.cues {
                let Some(anchor) = &cue.anchor else { continue };
                sockets
                    .cue_target(anchor)
                    .map_err(|e| error(&format!("cue '{}': {e}", cue.name)))?;
            }
            clips.push(ClipSpec {
                id: name.to_owned(),
                actions: extras.actions,
                handle,
                duration: extras.duration,
                looping: extras.mode == "loop",
                purpose: extras.purpose,
                cues: extras.cues,
                target_joints,
            });
        }
        let archetype =
            AssetKey::new(contract).map_err(|e| AnimationError::Binding(e.to_string()))?;
        let key = GraphCacheKey::new(archetype, &schema, &clips, |clip| {
            match loader.fingerprints.get(&clip.id) {
                Some(digest) => ClipSource::Baked(digest.clone()),
                None => ClipSource::Asset(clip.handle.id()),
            }
        });
        Ok(Binding(Arc::new(Rig { key, schema, clips }), sockets))
    }
}

/// Shared immutable animation graph metadata owned by [`AshfoxGraphCache`].
#[derive(Clone, Debug)]
pub struct SharedActorGraph {
    /// Shared handle cloned across every actor using this archetype and clip set.
    pub handle: Handle<AnimationGraph>,
    /// Validated skeleton mask schema.
    pub schema: SkeletonSchema,
    nodes: HashMap<(ActorLayer, String, usize), AnimationNodeIndex>,
    collapse: Vec<String>,
    clips: HashMap<String, ClipMeta>,
    actions: HashMap<String, String>,
    ref_count: usize,
}

impl SharedActorGraph {
    /// Returns the number of live actors referencing this shared graph.
    pub fn ref_count(&self) -> usize {
        self.ref_count
    }

    /// Returns the graph node index for `(layer, clip_name, slot)`.
    pub fn node_index(
        &self,
        layer: ActorLayer,
        clip_name: &str,
        slot: usize,
    ) -> Option<AnimationNodeIndex> {
        self.nodes
            .get(&(layer, self.actions.get(clip_name)?.clone(), slot))
            .copied()
    }
}

/// Resource owning one immutable `Handle<AnimationGraph>` per `(archetype, clip_set)`.
#[derive(Resource, Default)]
pub struct AshfoxGraphCache {
    graphs: HashMap<GraphCacheKey, SharedActorGraph>,
}

impl AshfoxGraphCache {
    /// Registers or reuses a shared graph and returns the key for spawning actors.
    pub fn register_archetype(
        &mut self,
        archetype: AssetKey,
        schema: SkeletonSchema,
        clips: Vec<ClipSpec>,
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> Result<GraphCacheKey, AnimationError> {
        let key = GraphCacheKey::new(archetype, &schema, &clips, |clip| {
            ClipSource::Asset(clip.handle.id())
        });
        self.register(key, || (schema, clips), graph_assets)
    }

    fn register(
        &mut self,
        key: GraphCacheKey,
        inputs: impl FnOnce() -> (SkeletonSchema, Vec<ClipSpec>),
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> Result<GraphCacheKey, AnimationError> {
        if let Some((existing, _)) = self.graphs.get_key_value(&key) {
            return Ok(existing.clone());
        }
        let (schema, clips) = inputs();
        let mut graph = AnimationGraph::new();
        for joint in schema.joints() {
            let id = &joint.binding.id;
            if schema.base.contains(id) {
                graph.add_target_to_mask_group(joint.target_id, MASK_GROUP_LOWER);
            } else if schema.upper.contains(id) {
                graph.add_target_to_mask_group(joint.target_id, MASK_GROUP_UPPER);
            }
        }
        let mut nodes = HashMap::new();
        let mut collapse = Vec::new();
        let mut clip_meta = HashMap::new();
        let mut actions = HashMap::new();
        for clip in clips {
            if clip.actions.is_empty() || clip.id.is_empty() || clip_meta.contains_key(&clip.id) {
                return Err(AnimationError::Binding(format!("invalid clip {}", clip.id)));
            }
            for action in &clip.actions {
                if action.is_empty() || actions.insert(action.clone(), clip.id.clone()).is_some() {
                    return Err(AnimationError::Binding(format!("invalid action {action}")));
                }
            }
            if !clip.duration.is_finite() || clip.duration < 0.0 {
                return Err(AnimationError::InvalidDuration {
                    value: clip.duration,
                    layer: ActorLayer::Full,
                });
            }
            for layer in ActorLayer::ALL {
                if !schema.applies_to_layer(layer, &clip.target_joints) {
                    continue;
                }
                let mask = match layer {
                    ActorLayer::Base => MASK_EXCLUDE_UPPER,
                    ActorLayer::Upper => MASK_EXCLUDE_LOWER,
                    ActorLayer::Full => 0,
                };
                for slot in 0..2 {
                    let idx = graph.add_clip_with_mask(clip.handle.clone(), mask, 1.0, graph.root);
                    nodes.insert((layer, clip.id.clone(), slot), idx);
                }
            }
            if !clip.cues.is_empty()
                && (clip.duration <= 0.0
                    || clip.cues.iter().any(|c| !(0.0..=1.0).contains(&c.phase))
                    || !clip
                        .cues
                        .is_sorted_by(|a, b| (a.phase, a.edge) <= (b.phase, b.edge)))
            {
                return Err(AnimationError::Binding(format!(
                    "invalid cue timeline {}",
                    clip.id
                )));
            }
            if clip.purpose == Some(MotionPurpose::Collapse) {
                collapse.push(clip.actions[0].clone());
            }
            clip_meta.insert(
                clip.id,
                ClipMeta {
                    duration: clip.duration,
                    looping: clip.looping,
                    purpose: clip.purpose,
                    target_joints: clip.target_joints,
                    cues: clip.cues.into(),
                },
            );
        }
        let handle = graph_assets.add(graph);
        self.graphs.insert(
            key.clone(),
            SharedActorGraph {
                handle,
                schema,
                nodes,
                collapse,
                clips: clip_meta,
                actions,
                ref_count: 0,
            },
        );
        Ok(key)
    }

    /// Returns a shared graph entry by key.
    pub fn get(&self, key: &GraphCacheKey) -> Option<&SharedActorGraph> {
        self.graphs.get(key)
    }

    /// Increments the active actor count for `key` and returns its handle.
    pub fn acquire(
        &mut self,
        key: &GraphCacheKey,
    ) -> Result<Handle<AnimationGraph>, AnimationError> {
        let entry = self.graphs.get_mut(key).ok_or_else(|| key.unknown())?;
        entry.ref_count += 1;
        Ok(entry.handle.clone())
    }

    /// Decrements the active actor count for `key`.
    pub fn release(&mut self, key: &GraphCacheKey) {
        if let Some(entry) = self.graphs.get_mut(key) {
            entry.ref_count = entry.ref_count.saturating_sub(1);
        }
    }

    /// Drops cached graphs with zero active actors, returning the number removed.
    pub fn release_unused(&mut self, graph_assets: &mut Assets<AnimationGraph>) -> usize {
        let drop_keys: Vec<GraphCacheKey> = self
            .graphs
            .iter()
            .filter(|(_, v)| v.ref_count == 0)
            .map(|(k, _)| k.clone())
            .collect();
        for key in &drop_keys {
            if let Some(entry) = self.graphs.remove(key) {
                graph_assets.remove(&entry.handle);
            }
        }
        drop_keys.len()
    }

    /// Explicitly removes a cached graph entry and releases its asset handle.
    pub fn unload_archetype(
        &mut self,
        key: &GraphCacheKey,
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> bool {
        if let Some(entry) = self.graphs.remove(key) {
            graph_assets.remove(&entry.handle);
            true
        } else {
            false
        }
    }

    /// Returns the number of cached shared graphs.
    pub fn len(&self) -> usize {
        self.graphs.len()
    }

    /// Returns true when no shared graphs are cached.
    pub fn is_empty(&self) -> bool {
        self.graphs.is_empty()
    }
}

/// Playback parameters matching `AshfoxPlayOptions` in the Three.js runtime.
#[derive(Clone, Debug)]
pub struct PlayOptions {
    /// Target animation layer (`Base`, `Upper`, or `Full`).
    pub layer: ActorLayer,
    /// Optional explicit joint sub-mask validated against the skeleton and layer role.
    pub mask: Option<Vec<String>>,
    /// Explicit loop override (`None` uses the clip's authored default).
    pub looping: Option<bool>,
    /// Playback speed multiplier (`> 0`).
    pub time_scale: f32,
    /// Target layer weight in `[0, 1]`.
    pub weight: f32,
    /// Crossfade duration in seconds (`>= 0`; `0.0` is an explicit hard cut).
    pub transition_duration: f32,
    /// Optional motion purpose override for stride phase-matching.
    pub purpose: Option<MotionPurpose>,
    /// Enables phase-matching between compatible looping stride clips on `Base`.
    pub phase_match: bool,
}

impl Default for PlayOptions {
    fn default() -> Self {
        Self {
            layer: ActorLayer::Full,
            mask: None,
            looping: None,
            time_scale: 1.0,
            weight: 1.0,
            transition_duration: 0.0,
            purpose: None,
            phase_match: true,
        }
    }
}

/// Lifecycle state matching `AshfoxActorLifecycleState`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum ActorLifecycleState {
    /// Active and accepting playback transitions.
    #[default]
    Alive,
    /// Playing a death clip on `Full`.
    Dying,
    /// Death clip finished; holding pose.
    Dead,
    /// Despawning / fading out.
    Despawning,
    /// Disposed / unloaded.
    Disposed,
}

/// Read-only snapshot of one actor layer matching `AshfoxActorLayerState`.
#[derive(Clone, Debug, PartialEq)]
pub struct LayerState {
    /// Layer identifier.
    pub layer: ActorLayer,
    /// Active clip name, if any.
    pub clip: Option<String>,
    /// Outgoing fading clip name, if any.
    pub outgoing_clip: Option<String>,
    /// Current local clock in seconds.
    pub time: f32,
    /// Active clip duration in seconds.
    pub duration: f32,
    /// Completed loop count.
    pub cycle: u64,
    /// Whether the active clip loops.
    pub looping: bool,
    /// Active playback speed multiplier.
    pub time_scale: f32,
    /// Independent layer weight in `[0, 1]`.
    pub weight: f32,
    /// Effective weight after `Full`-body priority scaling.
    pub effective_weight: f32,
    /// Elapsed crossfade time in seconds.
    pub fade_elapsed: f32,
    /// Total crossfade duration in seconds.
    pub fade_duration: f32,
    /// Cue emission authority rule.
    pub cue_authority: CueAuthority,
}

/// Observer event emitted deterministically from an actor's active layer clocks.
#[derive(EntityEvent, Clone, Debug, PartialEq)]
pub struct AshfoxAnimationCue {
    /// World position after pose propagation, populated for ECS observers.
    pub world_position: Option<Vec3>,
    /// Actor-local joint or socket entity, or the actor for unanchored cues.
    pub target: Option<Entity>,
    /// Target actor entity carrying [`AshfoxAnimationActor`].
    #[event_target]
    pub instance: Entity,
    /// Layer whose incoming clip emitted this cue.
    pub layer: ActorLayer,
    /// Monotonic play identity within the actor.
    pub generation: u64,
    /// Clip, cycle and delivered edge.
    pub cue: CuePosition,
    /// Clip-local authored or generated event identity.
    pub event_id: String,
    /// Window reconciliation cause, absent on ordinary crossings.
    pub reason: Option<CueReason>,
    /// Authored scalar fields.
    pub payload: CuePayload,
    /// Cue kind (`Vfx`, `Sound`, or `Event`).
    pub kind: CueKind,
    /// Clip-local timestamp in seconds.
    pub time: f32,
    /// Cue name.
    pub name: String,
    /// Authored event meaning.
    pub semantic: CueSemantic,
    /// Foot identity from the compiler's contact schedule.
    pub foot: Option<String>,
    /// Optional anchor/socket name.
    pub anchor: Option<String>,
}

/// Portable clock and cue ownership for one playing action.
#[derive(Clone, Debug, Default)]
pub struct PlaybackCursor {
    time: f32,
    cycle: u64,
    generation: u64,
    owns_cues: bool,
}
impl PlaybackCursor {
    /// Seconds into the current cycle.
    pub fn seconds(&self) -> f32 {
        self.time
    }
    fn position(&self, duration: f32) -> (u64, f64) {
        (self.cycle, f64::from(self.time) / f64::from(duration))
    }
}

#[derive(Clone, Debug)]
struct LayerSlot {
    cursor: PlaybackCursor,
    layer: ActorLayer,
    clip_name: Option<String>,
    active_node: Option<AnimationNodeIndex>,
    slot_index: usize,
    outgoing_name: Option<String>,
    outgoing_node: Option<AnimationNodeIndex>,
    cues: Arc<[CueRecord]>,
    clip_id: String,
    pending: Vec<AshfoxAnimationCue>,
    duration: f32,
    looping: bool,
    time_scale: f32,
    purpose: Option<MotionPurpose>,
    weight: f32,
    weight_from: f32,
    weight_to: f32,
    weight_elapsed: f32,
    weight_duration: f32,
    fade_elapsed: f32,
    fade_duration: f32,
    in_weight: f32,
    out_weight: f32,
    out_start_weight: f32,
    out_scale: f32,
    out_scale_from: f32,
    stop_when_weight_zero: bool,
}

impl LayerSlot {
    fn new(layer: ActorLayer) -> Self {
        Self {
            layer,
            cursor: PlaybackCursor::default(),
            clip_name: None,
            active_node: None,
            slot_index: 0,
            outgoing_name: None,
            outgoing_node: None,
            cues: Arc::default(),
            clip_id: String::new(),
            pending: Vec::new(),
            duration: 0.0,
            looping: false,
            time_scale: 1.0,
            purpose: None,
            weight: 0.0,
            weight_from: 0.0,
            weight_to: 0.0,
            weight_elapsed: 0.0,
            weight_duration: 0.0,
            fade_elapsed: 0.0,
            fade_duration: 0.0,
            in_weight: 0.0,
            out_weight: 0.0,
            out_start_weight: 0.0,
            out_scale: 0.0,
            out_scale_from: 0.0,
            stop_when_weight_zero: false,
        }
    }

    fn clear(&mut self, player: &mut AnimationPlayer) {
        if let Some(node) = self.active_node.take() {
            player.stop(node);
        }
        if let Some(node) = self.outgoing_node.take() {
            player.stop(node);
        }
        self.clip_name = None;
        self.outgoing_name = None;
        self.interrupt();
        self.cues = Arc::default();
        self.cursor.time = 0.0;
        self.duration = 0.0;
        self.cursor.cycle = 0;
        self.looping = false;
        self.time_scale = 1.0;
        self.purpose = None;

        self.weight = 0.0;
        self.weight_from = 0.0;
        self.weight_to = 0.0;
        self.weight_elapsed = 0.0;
        self.weight_duration = 0.0;
        self.fade_elapsed = 0.0;
        self.fade_duration = 0.0;
        self.in_weight = 0.0;
        self.out_weight = 0.0;
        self.out_start_weight = 0.0;
        self.out_scale = 0.0;
        self.out_scale_from = 0.0;
        self.stop_when_weight_zero = false;
    }

    fn set_weight_target(&mut self, weight: f32, duration: f32, stop: bool) {
        self.weight_from = self.weight;
        self.out_scale_from = self.out_scale;
        self.weight_to = weight;
        self.weight_elapsed = 0.0;
        self.weight_duration = duration;
        self.stop_when_weight_zero = stop;
        if duration == 0.0 {
            self.weight = weight;
            self.out_scale = weight;
        }
    }

    fn advance_fade(&mut self, dt: f32, player: &mut AnimationPlayer) {
        if self.weight_duration > 0.0 && self.weight_elapsed < self.weight_duration {
            self.weight_elapsed = (self.weight_elapsed + dt).min(self.weight_duration);
            let t = self.weight_elapsed / self.weight_duration;
            self.weight = self.weight_from + (self.weight_to - self.weight_from) * t;
            self.out_scale = self.out_scale_from + (self.weight_to - self.out_scale_from) * t;
            if self.weight_elapsed >= self.weight_duration {
                self.weight = self.weight_to;
                self.out_scale = self.weight_to;
                self.weight_duration = 0.0;
                if self.stop_when_weight_zero && self.weight == 0.0 {
                    self.clear(player);
                }
            }
        }
        if self.fade_duration > 0.0 && self.fade_elapsed < self.fade_duration {
            self.fade_elapsed = (self.fade_elapsed + dt).min(self.fade_duration);
            let t = self.fade_elapsed / self.fade_duration;
            self.in_weight = t;
            self.out_weight = self.out_start_weight * (1.0 - t);
            if self.fade_elapsed >= self.fade_duration {
                self.fade_duration = 0.0;
                self.in_weight = 1.0;
                self.out_weight = 0.0;
                self.out_start_weight = 0.0;
                if let Some(out) = self.outgoing_node.take() {
                    player.stop(out);
                }
                self.outgoing_name = None;
            }
        }
    }

    fn contributions(&self) -> (f32, f32) {
        let incoming = if self.active_node.is_some() {
            self.weight * self.in_weight
        } else {
            0.0
        };
        let outgoing = if self.outgoing_node.is_some() {
            self.out_weight * self.out_scale
        } else {
            0.0
        };
        (incoming, outgoing)
    }

    fn apply_player_state(&self, player: &mut AnimationPlayer, scale: f32) {
        let (incoming, outgoing) = self.contributions();
        if let Some(node) = self.active_node
            && let Some(anim) = player.animation_mut(node)
        {
            anim.set_weight(incoming * scale);
            anim.seek_to(self.cursor.time);
            anim.pause();
        }
        if let Some(node) = self.outgoing_node
            && let Some(anim) = player.animation_mut(node)
        {
            anim.set_weight(outgoing * scale);
            anim.pause();
        }
    }
}

/// Per-entity masked actor animation controller paired with a shared `AnimationGraphHandle`.
#[derive(Component, Debug)]
#[require(Transform)]
pub struct AshfoxAnimationActor {
    generation: u64,
    graph_key: GraphCacheKey,
    lifecycle: ActorLifecycleState,
    base: LayerSlot,
    upper: LayerSlot,
    full: LayerSlot,
}

impl AshfoxAnimationActor {
    /// Creates a new actor controller bound to `graph_key`.
    ///
    /// Call [`AshfoxGraphCache::acquire`] when spawning so handle lifetimes remain tracked.
    pub fn new(graph_key: GraphCacheKey) -> Self {
        Self {
            graph_key,
            generation: 0,
            lifecycle: ActorLifecycleState::Alive,
            base: LayerSlot::new(ActorLayer::Base),
            upper: LayerSlot::new(ActorLayer::Upper),
            full: LayerSlot::new(ActorLayer::Full),
        }
    }

    /// Returns the shared graph cache key bound to this actor.
    pub fn graph_key(&self) -> &GraphCacheKey {
        &self.graph_key
    }

    /// Returns the current lifecycle state.
    pub fn lifecycle_state(&self) -> ActorLifecycleState {
        self.lifecycle
    }

    fn slot(&self, layer: ActorLayer) -> &LayerSlot {
        match layer {
            ActorLayer::Base => &self.base,
            ActorLayer::Upper => &self.upper,
            ActorLayer::Full => &self.full,
        }
    }

    fn slot_mut(&mut self, layer: ActorLayer) -> &mut LayerSlot {
        match layer {
            ActorLayer::Base => &mut self.base,
            ActorLayer::Upper => &mut self.upper,
            ActorLayer::Full => &mut self.full,
        }
    }

    fn full_override(&self) -> f32 {
        let (incoming, outgoing) = self.full.contributions();
        (incoming + outgoing).clamp(0.0, 1.0)
    }

    fn sync_player_weights(&self, player: &mut AnimationPlayer) {
        let override_w = self.full_override();
        self.full.apply_player_state(player, 1.0);
        self.base.apply_player_state(player, 1.0 - override_w);
        self.upper.apply_player_state(player, 1.0 - override_w);
    }

    /// Starts a regional action on its narrowest compatible layer. An initial offset
    /// skips past cues without replaying them. Subsequent strides retain their phase.
    pub fn follow(
        &mut self,
        previous: Option<&str>,
        (action, clip): (&str, &str),
        phase: f32,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Ok(());
        }
        let graph = cache
            .get(&self.graph_key)
            .ok_or_else(|| self.graph_key.unknown())?;
        if graph.actions.get(action).map(String::as_str) != Some(clip) {
            return Err(AnimationError::Binding(format!(
                "action '{action}' does not bind '{clip}'"
            )));
        }
        let meta = &graph.clips[clip];
        let layer = ActorLayer::ALL
            .into_iter()
            .find(|&l| graph.schema.applies_to_layer(l, &meta.target_joints))
            .ok_or_else(|| AnimationError::Binding(format!("unbound joints in '{action}'")))?;
        if let Some(old) = previous {
            for other in ActorLayer::ALL {
                if other != layer && self.slot(other).clip_name.as_deref() == Some(old) {
                    self.stop_layer(other, 0., player)?;
                }
            }
        }
        let offset = (previous.is_none() && phase.is_finite() && phase != 0. && meta.duration > 0.)
            .then(|| phase.rem_euclid(meta.duration));
        self.start_clip(
            action,
            PlayOptions {
                layer,
                ..Default::default()
            },
            cache,
            player,
            offset,
        )
    }

    /// Resume a single regional action on the existing graph without replaying its boundary.
    pub fn resume_action(
        &mut self,
        action: &str,
        cursor: PlaybackCursor,
        player: &mut AnimationPlayer,
    ) {
        for layer in ActorLayer::ALL {
            let slot = self.slot_mut(layer);
            if slot.clip_name.as_deref() == Some(action) {
                slot.pending.clear();
                let generation = cursor.generation;
                slot.cursor = cursor;
                self.generation = generation;
                self.sync_player_weights(player);
                return;
            }
        }
    }

    /// Only an ordinary unblended regional action can move to a rigid batch.
    pub fn crowd_cursor(&self, action: &str) -> Option<PlaybackCursor> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return None;
        }
        let mut active = ActorLayer::ALL
            .into_iter()
            .map(|layer| self.slot(layer))
            .filter(|s| s.active_node.is_some() || s.outgoing_node.is_some());
        let s = active.next()?;
        (active.next().is_none()
            && s.clip_name.as_deref() == Some(action)
            && s.outgoing_node.is_none()
            && s.pending.is_empty()
            && s.time_scale == 1.
            && s.weight == 1.
            && s.weight_to == 1.)
            .then(|| s.cursor.clone())
    }

    /// Validates inputs fail-closed before starting or crossfading `clip_name` on `opts.layer`.
    pub fn play(
        &mut self,
        clip_name: &str,
        opts: PlayOptions,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Err(AnimationError::InvalidState {
                state: self.lifecycle,
            });
        }
        self.start_clip(clip_name, opts, cache, player, None)
    }

    fn start_clip(
        &mut self,
        clip_name: &str,
        opts: PlayOptions,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
        offset: Option<f32>,
    ) -> Result<(), AnimationError> {
        let layer = opts.layer;
        if !opts.transition_duration.is_finite() || opts.transition_duration < 0.0 {
            return Err(AnimationError::InvalidDuration {
                value: opts.transition_duration,
                layer,
            });
        }
        if !opts.time_scale.is_finite() || opts.time_scale <= 0.0 {
            return Err(AnimationError::InvalidTimeScale {
                value: opts.time_scale,
                layer,
            });
        }
        if !opts.weight.is_finite() || opts.weight < 0.0 || opts.weight > 1.0 {
            return Err(AnimationError::InvalidWeight {
                value: opts.weight,
                layer,
            });
        }
        let graph = cache
            .get(&self.graph_key)
            .ok_or_else(|| self.graph_key.unknown())?;
        let (id, meta) = graph
            .actions
            .get(clip_name)
            .and_then(|id| graph.clips.get_key_value(id))
            .ok_or_else(|| AnimationError::MissingClip {
                clip: clip_name.to_owned(),
                layer,
            })?;
        graph.schema.validate_clip_targets(
            clip_name,
            &meta.target_joints,
            layer,
            opts.mask.as_deref(),
        )?;

        let looping = opts.looping.unwrap_or(meta.looping);
        let purpose = opts.purpose.or(meta.purpose);
        self.generation += 1;
        let generation = self.generation;
        let owns = if layer == ActorLayer::Full {
            opts.weight > 0.
        } else {
            !self.full.cursor.owns_cues
        };
        if owns && layer == ActorLayer::Full {
            self.base.interrupt();
            self.upper.interrupt();
        }
        let slot = self.slot_mut(layer);
        let stride = |p| {
            matches!(
                p,
                Some(MotionPurpose::Stride | MotionPurpose::SymmetricStride)
            )
        };
        let should_phase_match = layer == ActorLayer::Base
            && opts.phase_match
            && slot.active_node.is_some()
            && slot.looping
            && looping
            && slot.duration > 0.0
            && meta.duration > 0.0
            && !slot.stop_when_weight_zero
            && stride(slot.purpose)
            && stride(purpose);
        let next_time = if let Some(time) = offset {
            time
        } else if should_phase_match {
            (slot.cursor.time / slot.duration) * meta.duration
        } else {
            0.0
        };

        let next_slot_index = if opts.transition_duration > 0.0 && slot.active_node.is_some() {
            let (incoming, outgoing) = slot.contributions();
            if let Some(old_out) = slot.outgoing_node.take() {
                player.stop(old_out);
            }
            slot.outgoing_node = slot.active_node.take();
            slot.outgoing_name = slot.clip_name.take();
            slot.out_start_weight = (incoming + outgoing).clamp(0.0, 1.0);
            slot.out_weight = slot.out_start_weight;
            slot.in_weight = 0.0;
            slot.fade_elapsed = 0.0;
            slot.fade_duration = opts.transition_duration;
            1 - slot.slot_index
        } else {
            if let Some(old_out) = slot.outgoing_node.take() {
                player.stop(old_out);
            }
            if let Some(old_in) = slot.active_node.take() {
                player.stop(old_in);
            }
            slot.outgoing_name = None;
            slot.out_start_weight = 0.0;
            slot.out_weight = 0.0;
            slot.in_weight = if opts.transition_duration > 0.0 {
                0.0
            } else {
                1.0
            };
            slot.fade_elapsed = 0.0;
            slot.fade_duration = opts.transition_duration;
            slot.slot_index
        };

        let node = graph
            .node_index(layer, clip_name, next_slot_index)
            .ok_or_else(|| AnimationError::MissingClip {
                clip: clip_name.to_owned(),
                layer,
            })?;
        let anim = player.start(node);
        anim.set_repeat(if looping {
            RepeatAnimation::Forever
        } else {
            RepeatAnimation::Never
        });
        anim.set_speed(opts.time_scale);
        anim.seek_to(next_time);
        anim.pause();

        slot.interrupt();
        slot.slot_index = next_slot_index;
        slot.active_node = Some(node);
        slot.clip_name = Some(clip_name.to_owned());
        slot.cues = meta.cues.clone();
        slot.cursor.time = next_time;
        slot.duration = meta.duration.max(0.0);
        slot.cursor.cycle = 0;
        slot.looping = looping;
        slot.time_scale = opts.time_scale;
        slot.purpose = purpose;
        slot.cursor.generation = generation;
        slot.clip_id.clone_from(id);
        if owns {
            slot.deliver(
                Some(slot.position()),
                should_phase_match || offset.is_some(),
            );
        }
        slot.weight = opts.weight;
        slot.weight_from = opts.weight;
        slot.weight_to = opts.weight;
        slot.out_scale = 1.0;
        slot.out_scale_from = 1.0;
        slot.weight_elapsed = 0.0;
        slot.weight_duration = 0.0;
        slot.stop_when_weight_zero = false;
        self.sync_player_weights(player);
        Ok(())
    }

    /// Sets an independent layer weight (with optional fade duration) without stopping other layers.
    pub fn set_layer_weight(
        &mut self,
        layer: ActorLayer,
        weight: f32,
        transition_duration: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if !transition_duration.is_finite() || transition_duration < 0.0 {
            return Err(AnimationError::InvalidDuration {
                value: transition_duration,
                layer,
            });
        }
        if !(0.0..=1.0).contains(&weight) {
            return Err(AnimationError::InvalidWeight {
                value: weight,
                layer,
            });
        }
        self.slot_mut(layer)
            .set_weight_target(weight, transition_duration, false);
        self.sync_player_weights(player);
        Ok(())
    }

    /// Stops or fades out one layer without affecting the others.
    pub fn stop_layer(
        &mut self,
        layer: ActorLayer,
        transition_duration: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if !transition_duration.is_finite() || transition_duration < 0.0 {
            return Err(AnimationError::InvalidDuration {
                value: transition_duration,
                layer,
            });
        }
        let slot = self.slot_mut(layer);
        if transition_duration == 0.0 {
            slot.clear(player);
        } else {
            slot.set_weight_target(0.0, transition_duration, true);
        }
        self.sync_player_weights(player);
        Ok(())
    }

    /// Seek in seconds, reconciling active windows without replaying points.
    pub fn seek_layer(
        &mut self,
        layer: ActorLayer,
        seconds: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        let slot = self.slot_mut(layer);
        if !seconds.is_finite() || seconds < 0. {
            return Err(AnimationError::InvalidDuration {
                value: seconds,
                layer,
            });
        }
        if slot.active_node.is_none() || slot.duration <= 0. {
            return Ok(());
        }
        let (cycle, time) = if slot.looping {
            let cycles = (seconds / slot.duration).floor();
            if cycles >= u64::MAX as f32 {
                return Err(AnimationError::InvalidDuration {
                    value: seconds,
                    layer,
                });
            }
            (cycles as u64, seconds % slot.duration)
        } else {
            (0, seconds.min(slot.duration))
        };
        if slot.cursor.owns_cues {
            slot.deliver(
                Some((cycle, f64::from(time) / f64::from(slot.duration))),
                true,
            );
        }
        slot.cursor.cycle = cycle;
        slot.cursor.time = time;
        self.sync_player_weights(player);
        Ok(())
    }

    /// Stop all layers, closing owned windows once.
    pub fn stop(&mut self, player: &mut AnimationPlayer) {
        self.base.clear(player);
        self.upper.clear(player);
        self.full.clear(player);
    }

    /// Transitions into `Dying`, clears base/upper, and starts the death clip on `Full`.
    pub fn die(
        &mut self,
        clip_name: Option<&str>,
        transition_duration: f32,
        cache: &AshfoxGraphCache,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        if self.lifecycle != ActorLifecycleState::Alive {
            return Ok(());
        }
        if !transition_duration.is_finite() || transition_duration < 0.0 {
            return Err(AnimationError::InvalidDuration {
                value: transition_duration,
                layer: ActorLayer::Full,
            });
        }
        let name = match (
            clip_name,
            cache.get(&self.graph_key).map(|g| g.collapse.as_slice()),
        ) {
            (Some(action), _) => Some(action),
            (None, Some([action])) => Some(action.as_str()),
            (None, None | Some([])) => None,
            _ => return Err(AnimationError::Binding("Specify a collapse action".into())),
        };
        if let Some(name) = name {
            self.start_clip(
                name,
                PlayOptions {
                    layer: ActorLayer::Full,
                    looping: Some(false),
                    transition_duration,
                    ..PlayOptions::default()
                },
                cache,
                player,
                None,
            )?;
            self.lifecycle = ActorLifecycleState::Dying;
        } else {
            self.full.clear(player);
            self.lifecycle = ActorLifecycleState::Dead;
        }
        self.base.clear(player);
        self.upper.clear(player);
        Ok(())
    }

    /// Returns a snapshot of `layer`'s clock, clip, fade, and effective weight state.
    pub fn layer_state(&self, layer: ActorLayer) -> LayerState {
        let override_w = self.full_override();
        let slot = self.slot(layer);
        let scale = if layer == ActorLayer::Full {
            1.0
        } else {
            1.0 - override_w
        };
        let (incoming, _) = slot.contributions();
        LayerState {
            layer,
            clip: slot.clip_name.clone(),
            outgoing_clip: slot.outgoing_name.clone(),
            time: slot.cursor.time,
            duration: slot.duration,
            cycle: slot.cursor.cycle,
            looping: slot.looping,
            time_scale: slot.time_scale,
            weight: slot.weight,
            effective_weight: incoming * scale,
            fade_elapsed: slot.fade_elapsed,
            fade_duration: slot.fade_duration,
            cue_authority: CueAuthority::Incoming,
        }
    }

    /// Advances layer fades, clocks, and `AnimationPlayer`, returning emitted deterministic cues.
    pub fn advance(
        &mut self,
        entity: Entity,
        dt: f32,
        player: &mut AnimationPlayer,
    ) -> Vec<AshfoxAnimationCue> {
        let mut out = Vec::new();
        for slot in [&mut self.base, &mut self.upper, &mut self.full] {
            slot.flush(entity, &mut out);
        }
        if !dt.is_finite()
            || dt <= 0.0
            || matches!(
                self.lifecycle,
                ActorLifecycleState::Dead | ActorLifecycleState::Disposed
            )
            || !can_advance_slot(&self.full, dt)
            || !can_advance_slot(&self.base, dt)
            || !can_advance_slot(&self.upper, dt)
        {
            return out;
        }
        self.base.advance_fade(dt, player);
        self.upper.advance_fade(dt, player);
        self.full.advance_fade(dt, player);

        let full_owns_cues = self.full.active_node.is_some() && self.full.weight > 0.0;

        collect_slot_cues(&mut self.full, entity, dt, full_owns_cues, &mut out);
        collect_slot_cues(&mut self.base, entity, dt, !full_owns_cues, &mut out);
        collect_slot_cues(&mut self.upper, entity, dt, !full_owns_cues, &mut out);
        self.sync_player_weights(player);

        if self.lifecycle == ActorLifecycleState::Dying
            && (self.full.active_node.is_none()
                || (self.full.duration > 0.0 && self.full.cursor.time >= self.full.duration))
        {
            self.lifecycle = ActorLifecycleState::Dead;
        }
        out
    }
}

fn compute_loop_advance(prev: f32, delta: f32, dur: f32, cycle: u64) -> Option<(u64, f32)> {
    let total = prev + delta;
    if !total.is_finite() || total < prev {
        return None;
    }
    let q = total / dur;
    if !q.is_finite() || q < 0.0 {
        return None;
    }
    let wraps_f = q.floor();
    if !wraps_f.is_finite() || wraps_f < 0.0 || wraps_f > MAX_LOOP_WRAPS as f32 {
        return None;
    }
    let mut wraps = wraps_f as u64;
    let mut next_local = total - (wraps as f32) * dur;
    if next_local >= dur {
        wraps = wraps.checked_add(1)?;
        next_local -= dur;
    } else if next_local < 0.0 {
        wraps = wraps.saturating_sub(1);
        next_local = total - (wraps as f32) * dur;
    }
    if !next_local.is_finite() || next_local < 0.0 || next_local >= dur {
        next_local = 0.0;
    }
    if wraps > MAX_LOOP_WRAPS || cycle.checked_add(wraps).is_none() {
        return None;
    }
    Some((wraps, next_local))
}

fn can_advance_slot(slot: &LayerSlot, dt: f32) -> bool {
    if slot.active_node.is_none() {
        return true;
    }
    let dur = slot.duration.max(0.0);
    let delta = dt * slot.time_scale;
    if !dur.is_finite() || !delta.is_finite() || delta <= 0.0 {
        return false;
    }
    let total = slot.cursor.time + delta;
    if !total.is_finite() || total < slot.cursor.time {
        return false;
    }
    !(slot.looping && dur > 0.0)
        || compute_loop_advance(slot.cursor.time, delta, dur, slot.cursor.cycle).is_some()
}

impl LayerSlot {
    fn position(&self) -> (u64, f64) {
        self.cursor.position(self.duration)
    }
    fn interrupt(&mut self) {
        if self.cursor.owns_cues {
            self.deliver(None, false);
        }
    }
    fn flush(&mut self, entity: Entity, out: &mut Vec<AshfoxAnimationCue>) {
        for mut event in self.pending.drain(..) {
            event.instance = entity;
            out.push(event);
        }
    }

    fn track(&mut self) -> (Track<'_>, &mut PlaybackCursor) {
        (
            Track {
                entity: Entity::PLACEHOLDER,
                layer: self.layer,
                clip_id: &self.clip_id,
                cues: &self.cues,
                duration: self.duration,
                looping: self.looping,
                out: &mut self.pending,
            },
            &mut self.cursor,
        )
    }
    fn deliver(&mut self, to: Option<(u64, f64)>, seek: bool) {
        let (mut track, cursor) = self.track();
        track.deliver(cursor, to, seek);
    }
}

struct Track<'a> {
    entity: Entity,
    layer: ActorLayer,
    clip_id: &'a str,
    cues: &'a [CueRecord],
    duration: f32,
    looping: bool,
    out: &'a mut Vec<AshfoxAnimationCue>,
}
impl Track<'_> {
    fn deliver(&mut self, cursor: &mut PlaybackCursor, to: Option<(u64, f64)>, seek: bool) {
        let from = cursor.owns_cues.then(|| cursor.position(self.duration));
        cursor.owns_cues = to.is_some();
        for crossing in timeline::crossings(self.cues, from, to, seek) {
            let cue = &self.cues[crossing.index];
            let phase = if crossing.reason.is_some() {
                to.or(from).unwrap().1
            } else {
                cue.phase
            };
            self.out.push(AshfoxAnimationCue {
                instance: self.entity,
                generation: cursor.generation,
                cue: CuePosition {
                    clip: self.clip_id.to_owned(),
                    cycle: crossing.cycle,
                    edge: crossing.edge,
                },
                event_id: cue.event_id.clone(),
                reason: crossing.reason,
                layer: self.layer,
                kind: cue.kind,
                time: (phase * f64::from(self.duration)) as f32,
                name: cue.name.clone(),
                anchor: cue.anchor.clone(),
                foot: cue.foot.clone(),
                semantic: cue.semantic,
                payload: cue.payload.clone(),
                target: None,
                world_position: None,
            });
        }
    }
    fn advance(&mut self, cursor: &mut PlaybackCursor, delta: f32, allow_emit: bool) {
        let dur = self.duration;
        let (wraps, next) = if self.looping && dur > 0. {
            compute_loop_advance(cursor.time, delta, dur, cursor.cycle).expect("validated advance")
        } else {
            (0, (cursor.time + delta).min(dur))
        };
        if allow_emit {
            if !cursor.owns_cues {
                self.deliver(cursor, Some(cursor.position(self.duration)), true);
            }
            self.deliver(
                cursor,
                Some((cursor.cycle + wraps, f64::from(next) / f64::from(dur))),
                false,
            );
        } else {
            self.deliver(cursor, None, false);
        }
        cursor.time = next;
        cursor.cycle += wraps;
    }
}

fn collect_slot_cues(
    slot: &mut LayerSlot,
    entity: Entity,
    dt: f32,
    allow_emit: bool,
    out: &mut Vec<AshfoxAnimationCue>,
) {
    if slot.active_node.is_some() {
        let delta = dt * slot.time_scale;
        let (mut track, cursor) = slot.track();
        track.advance(cursor, delta, allow_emit);
    }
    slot.flush(entity, out);
}

/// Mapping from validated [`SocketId`] names to bone entities on an actor rig.
#[derive(Component, Debug, Default, Clone)]
pub struct AshfoxSocketMap {
    sockets: HashMap<String, Entity>,
    joints: HashMap<String, Entity>,
}

impl AshfoxSocketMap {
    /// Creates an empty socket map.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a bone entity for a typed [`SocketId`].
    pub fn insert(&mut self, socket: SocketId, bone_entity: Entity) {
        self.sockets.insert(socket.into(), bone_entity);
    }

    fn cue_target(&self, anchor: &str) -> Result<Entity, AnimationError> {
        let socket = self.sockets.get(anchor);
        match (self.joints.get(anchor), socket) {
            (Some(e), None) | (None, Some(e)) => Ok(*e),
            (None, None) => Err(AnimationError::Binding(format!(
                "missing cue target '{anchor}'"
            ))),
            _ => Err(AnimationError::Binding(format!(
                "ambiguous cue target '{anchor}'"
            ))),
        }
    }

    /// Resolves the bone entity for `socket`.
    pub fn resolve(&self, socket: &SocketId) -> Result<Entity, AnimationError> {
        self.sockets
            .get(socket.as_str())
            .copied()
            .ok_or_else(|| AnimationError::UnknownSocket {
                socket: socket.as_str().to_owned(),
            })
    }
}

/// Attaches an entity to a host actor's typed socket via Bevy [`ChildOf`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxSocketAttachment {
    /// Host actor entity carrying [`AshfoxSocketMap`].
    pub host: Entity,
    /// Target socket identifier on the host rig.
    pub socket: SocketId,
    /// Local transform offset relative to the socket bone.
    pub local_transform: Transform,
}

#[derive(Resource, Default)]
/// Pose-dependent cues waiting for transform propagation.
pub struct PendingCues(Vec<AshfoxAnimationCue>);

impl PendingCues {
    /// Resolve an event-only joint at its sampled local position. It follows
    /// propagation just like the individual skeleton and lives through dispatch.
    pub fn queue_crowd(
        &mut self,
        commands: &mut Commands,
        mut cue: AshfoxAnimationCue,
        position: Option<Vec3>,
    ) {
        cue.target = Some(position.map_or(cue.instance, |pos| {
            commands
                .spawn((ChildOf(cue.instance), Transform::from_translation(pos)))
                .id()
        }));
        self.0.push(cue);
    }
}

fn sync_actor_animations(
    time: Res<Time>,
    mut pending: ResMut<PendingCues>,
    mut actors: Query<(Entity, &mut AshfoxAnimationActor, &mut AnimationPlayer)>,
) {
    for (entity, mut actor, mut player) in &mut actors {
        pending
            .0
            .extend(actor.advance(entity, time.delta_secs(), &mut player));
    }
}

fn dispatch_cues(
    mut commands: Commands,
    mut pending: ResMut<PendingCues>,
    maps: Query<&AshfoxSocketMap>,
    poses: Query<&GlobalTransform>,
) -> bevy::ecs::error::Result {
    for mut cue in pending.0.drain(..) {
        let temporary = cue.target.filter(|&e| e != cue.instance);
        let target = if let Some(target) = cue.target {
            target
        } else {
            match &cue.anchor {
                Some(anchor) => maps.get(cue.instance)?.cue_target(anchor)?,
                None => cue.instance,
            }
        };
        cue.target = Some(target);
        cue.world_position = Some(poses.get(target)?.translation());
        commands.trigger(cue);
        if let Some(e) = temporary {
            commands.entity(e).try_despawn();
        }
    }
    Ok(())
}

fn sync_actor_sockets(
    mut commands: Commands,
    hosts: Query<&AshfoxSocketMap>,
    attachments: Query<(Entity, &AshfoxSocketAttachment, Option<&ChildOf>)>,
) {
    for (entity, attachment, current_parent) in &attachments {
        let Ok(socket_map) = hosts.get(attachment.host) else {
            continue;
        };
        let Ok(bone) = socket_map.resolve(&attachment.socket) else {
            continue;
        };
        let already_bound = current_parent.is_some_and(|c| c.parent() == bone);
        if !already_bound {
            commands
                .entity(entity)
                .insert((ChildOf(bone), attachment.local_transform));
        }
    }
}

fn on_actor_removed(
    removed: On<Discard<AshfoxAnimationActor>>,
    mut pending: ResMut<PendingCues>,
    actors: Query<&AshfoxAnimationActor>,
    #[cfg(feature = "client")] scenes: Query<(), bevy::ecs::query::With<gltf::ActorScene>>,
    mut cache: ResMut<AshfoxGraphCache>,
) {
    if let Ok(actor) = actors.get(removed.entity) {
        pending
            .0
            .retain(|cue| cue.target.is_some() || cue.instance != removed.entity);
        cache.release(actor.graph_key());
        #[cfg(feature = "client")]
        if scenes.contains(removed.entity)
            && cache
                .get(actor.graph_key())
                .is_some_and(|g| g.ref_count() == 0)
        {
            cache.graphs.remove(actor.graph_key());
        }
    }
}

/// Registers Ashfox masked actor animation and socket sync on Bevy 0.20.1.
#[derive(Default)]
pub struct AshfoxAnimationPlugin;

impl Plugin for AshfoxAnimationPlugin {
    fn build(&self, app: &mut App) {
        configure_ashfox_sets(app);
        if !app.is_plugin_added::<AnimationPlugin>() {
            app.add_plugins(AnimationPlugin);
        }
        #[cfg(feature = "client")]
        gltf::install(app);
        app.init_resource::<AshfoxGraphCache>()
            .init_resource::<PendingCues>()
            .add_systems(PostUpdate, dispatch_cues.after(TransformSystems::Propagate))
            .add_systems(
                Update,
                sync_actor_animations.in_set(AshfoxSet::AnimationSync),
            )
            .add_systems(Update, sync_actor_sockets.in_set(AshfoxSet::SocketSync))
            .add_observer(on_actor_removed);
    }
}

/// Convenience helper returning the canonical `Handle<AnimationGraph>` component bundle
/// for spawning an actor attached to a cached shared graph.
pub fn shared_actor_graph_handle(
    cache: &mut AshfoxGraphCache,
    key: &GraphCacheKey,
) -> Result<AnimationGraphHandle, AnimationError> {
    cache.acquire(key).map(AnimationGraphHandle)
}
