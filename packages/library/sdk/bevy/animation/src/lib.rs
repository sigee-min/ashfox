//! Renderer-free Bevy 0.20.1 masked actor layer blending and deterministic cue delivery.
//!
//! One actor tick advances all incoming layer cursors, cues, travel and graph weights.
//! - Masks bind ordered joint selections to named playback slots. An exclusive action
//!   may temporarily own the pose and cue clock.
//! - One immutable `Handle<AnimationGraph>` is shared per `(archetype, clip_set)` in
//!   [`AshfoxGraphCache`]; handles are released when unused or unloaded.
//! - Cues follow `CueAuthority::Incoming`, retain time across wraps and multi-loop ticks,
//!   reconcile active windows, and trigger [`AshfoxAnimationCue`] via observers.
//! - [`AshfoxSet::SocketSync`] parents equipment before animation. Live controls and grip IK
//!   precede transform propagation. Observers read the resulting global socket frames.

use ashfox_bevy_foundation::{AshfoxSet, AssetKey, SocketId, configure_ashfox_sets};
pub use ashfox_pose as evaluation;
use bevy::animation::{
    AnimationPlayer, AnimationPlugin, AnimationTargetId, RepeatAnimation,
    graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex},
};
use bevy::app::{App, Plugin, PostUpdate, Update};
use bevy::asset::{Assets, Handle};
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

const MAX_LOOP_WRAPS: u64 = 1_000_000;

/// Dense identifier resolved by the immutable skeleton schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ActorLayer(usize);
impl ActorLayer {
    /// Exclusive action slot affecting every joint.
    pub const FULL: Self = Self(0);
}

/// A named selection delivered with the bind pose.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Hash)]
pub struct PoseMask {
    /// Stable author-facing identifier.
    pub id: String,
    /// Order of composition, ascending.
    pub priority: i32,
    #[serde(deserialize_with = "mask_strength")]
    weight: u32,
    #[serde(skip)]
    ordered: bool,
    /// How the sample contributes.
    pub mode: PoseBlend,
    /// Resolved rig joint IDs.
    pub joints: Vec<String>,
}
/// Operation on the accumulated pose.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum PoseBlend {
    /// Weighted replacement.
    Override,
    /// Weighted local delta.
    Additive,
}
fn mask_strength<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    let weight = f32::deserialize(d)?;
    if !(0.0..=1.0).contains(&weight) {
        return Err(serde::de::Error::custom("invalid mask weight"));
    }
    Ok(weight.to_bits())
}
impl PoseMask {
    /// Construct a full-strength override on concrete joints.
    pub fn new(id: &str, joints: &[&str]) -> Self {
        Self {
            id: id.into(),
            priority: 0,
            mode: PoseBlend::Override,
            weight: 1f32.to_bits(),
            ordered: false,
            joints: joints.iter().map(|j| String::from(*j)).collect(),
        }
    }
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

/// Authored identity and optional semantics on a glTF node.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JointBinding {
    /// Named masks carried once on the rig root.
    #[serde(default)]
    pub masks: Vec<PoseMask>,
    /// Stable rig identifier.
    pub id: String,
    /// Authored parent, absent on the root.
    pub parent_id: Option<String>,
}

/// A joint bound to a native animation target.
#[derive(Clone, Debug)]
pub struct JointDef {
    /// Authored semantics.
    pub binding: JointBinding,
    /// Local rest channels retained when rebinding masks.
    pub rest: evaluation::Local,
    /// Native target identity.
    pub target_id: AnimationTargetId,
}

impl JointDef {
    /// Creates a validated joint definition deriving [`AnimationTargetId`] from its name.
    pub fn new(id: impl Into<String>) -> Self {
        let id = id.into();
        let target_id = AnimationTargetId::from_iter([id.as_str()]);
        Self {
            binding: JointBinding {
                id,
                ..Default::default()
            },
            target_id,
            rest: Default::default(),
        }
    }
}

/// Validated membership and stable playback order.
#[derive(Clone, Debug)]
pub struct SkeletonSchema {
    all: HashSet<String>,
    paint_masks: Arc<[(String, u32)]>,
    masks: Vec<(PoseMask, HashSet<String>)>,
    joints: Vec<JointDef>,
}

impl SkeletonSchema {
    /// Resolve authored masks in priority and ID order.
    pub fn new(joints: Vec<JointDef>) -> Result<Self, AnimationError> {
        let mut all = HashSet::new();
        let mut masks = Vec::new();
        let mut ids = HashSet::new();
        for joint in &joints {
            let id = &joint.binding.id;
            if id.trim().is_empty() || !all.insert(id.clone()) {
                return Err(AnimationError::DuplicateJoint { joint: id.clone() });
            }
        }
        for mask in joints.iter().flat_map(|j| &j.binding.masks) {
            let members: HashSet<_> = mask.joints.iter().cloned().collect();
            if mask.id.is_empty()
                || mask.id == "full"
                || !ids.insert(mask.id.clone())
                || members.is_empty()
                || members.len() != mask.joints.len()
                || !members.is_subset(&all)
            {
                return Err(AnimationError::Binding(format!(
                    "invalid pose mask {}",
                    mask.id
                )));
            }
            masks.push((mask.clone(), members));
        }
        masks.sort_by(|(a, _), (b, _)| a.priority.cmp(&b.priority).then_with(|| a.id.cmp(&b.id)));
        let mut covered = HashSet::new();
        for (mask, members) in &mut masks {
            mask.ordered = mask.mode == PoseBlend::Additive
                || f32::from_bits(mask.weight) != 1.
                || !members.is_disjoint(&covered);
            covered.extend(members.iter().cloned());
        }
        Ok(Self {
            all,
            masks,
            joints,
            paint_masks: Arc::default(),
        })
    }
    /// Resolve a mask ID once before playback.
    pub fn layer(&self, id: &str) -> Option<ActorLayer> {
        if id == "full" {
            return Some(ActorLayer::FULL);
        }
        self.masks
            .iter()
            .position(|(m, _)| m.id == id)
            .map(|i| ActorLayer(i + 1))
    }
    /// Resolve the author-facing ID for a cue or playback slot.
    pub fn layer_name(&self, layer: ActorLayer) -> Option<&str> {
        if layer == ActorLayer::FULL {
            return Some("full");
        }
        self.masks.get(layer.0 - 1).map(|(m, _)| m.id.as_str())
    }
    fn layers(&self) -> impl Iterator<Item = ActorLayer> + use<> {
        (1..=self.masks.len())
            .map(ActorLayer)
            .chain([ActorLayer::FULL])
    }

    /// Returns all validated joints in declaration order.
    pub fn joints(&self) -> &[JointDef] {
        &self.joints
    }

    fn role_mask(&self, layer: ActorLayer) -> &HashSet<String> {
        if layer == ActorLayer::FULL {
            &self.all
        } else {
            &self.masks[layer.0 - 1].1
        }
    }

    fn validate_clip_targets(
        &self,
        clip_name: &str,
        targets: &[String],
        layer: ActorLayer,
        explicit: Option<&[String]>,
    ) -> Result<(), AnimationError> {
        if layer.0 > self.masks.len() {
            return Err(AnimationError::Binding("unknown mask".into()));
        }
        if let Some(mask) = explicit {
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
                if layer != ActorLayer::FULL && !allowed.contains(joint) {
                    return Err(AnimationError::ChannelOutsideMask {
                        clip: String::new(),
                        joint: joint.clone(),
                        layer,
                    });
                }
            }
        }
        for joint in targets {
            if !self.all.contains(joint) {
                return Err(AnimationError::ChannelOutsideMask {
                    clip: clip_name.to_owned(),
                    joint: joint.clone(),
                    layer,
                });
            }
        }
        if !self.applies_to_layer(layer, targets, explicit) {
            return Err(AnimationError::ChannelOutsideMask {
                clip: clip_name.to_owned(),
                joint: targets[0].clone(),
                layer,
            });
        }
        Ok(())
    }

    fn selected(&self, layer: ActorLayer, explicit: Option<&[String]>, joint: &String) -> bool {
        explicit.map_or_else(
            || self.role_mask(layer).contains(joint),
            |members| members.contains(joint),
        )
    }

    fn paint_mask(&self, layer: ActorLayer, explicit: Option<&[String]>) -> u32 {
        self.paint_masks
            .iter()
            .filter(|(joint, _)| self.selected(layer, explicit, joint))
            .fold(0, |mask, (_, bits)| mask | bits)
    }

    // The loader maps expression curves to their owning joints alongside pose curves.
    fn automatic_layer(&self, targets: &[String]) -> Option<ActorLayer> {
        self.layers().find(|&layer| {
            let members = self.role_mask(layer);
            targets.iter().all(|joint| members.contains(joint))
        })
    }

    fn applies_to_layer(
        &self,
        layer: ActorLayer,
        targets: &[String],
        explicit: Option<&[String]>,
    ) -> bool {
        targets.is_empty() || targets.iter().any(|j| self.selected(layer, explicit, j))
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

mod pose;
pub use pose::{LiveChannels, PoseControls, Reaction};
mod timeline;
mod travel;
pub use timeline::{
    AshfoxStateBinding, CueEdge, CuePayload, CuePosition, CueReason, CueRecord, CueSemantic,
    CueValue,
};
pub use travel::{LocalTravel, TravelCurve};

/// Authored playback policy for a full-body gameplay action.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ClipMode {
    /// Release the final sample at the next fixed boundary.
    Once,
    /// Repeat from the start.
    Loop,
    /// Retain the final sample until replaced or stopped.
    HoldOnLastFrame,
}

/// Clip registration metadata bound into a shared [`AnimationGraph`].
#[derive(Clone, Debug)]
pub struct ClipSpec {
    /// Canonical native clip identity.
    pub id: String,
    /// Authored actions, all sharing this handle.
    pub actions: Vec<String>,
    /// Clip duration in seconds (`>= 0`).
    pub duration: f32,
    /// Authored playback policy.
    pub mode: ClipMode,
    /// Optional motion purpose controlling stride phase-matching.
    pub purpose: Option<MotionPurpose>,
    /// Validated joint IDs animated by this clip's channels.
    pub target_joints: Vec<String>,
    /// Authored/generated cue records in normalized timeline order.
    pub cues: Vec<CueRecord>,
    /// Compiled root trajectory in local metres.
    pub travel: Option<Arc<TravelCurve>>,
    /// Shared channels in skeleton order.
    pub tracks: Arc<[evaluation::Track]>,
}

#[derive(Clone, Debug)]
struct ClipMeta {
    duration: f32,
    mode: ClipMode,
    purpose: Option<MotionPurpose>,
    target_joints: Vec<String>,
    cues: Arc<[Arc<CueRecord>]>,
    travel: Option<Arc<TravelCurve>>,
}

/// Cache key identifying one immutable shared [`AnimationGraph`] instance.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GraphCacheKey {
    /// Rig archetype asset key.
    pub archetype: AssetKey,
    masks: Arc<[PoseMask]>,
    fingerprint: Arc<str>,
    clip_set: Arc<str>,
}
impl std::hash::Hash for GraphCacheKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.fingerprint.hash(state)
    }
}
impl GraphCacheKey {
    fn unknown(&self) -> AnimationError {
        AnimationError::UnknownArchetype {
            archetype: self.archetype.as_str().to_owned(),
            clip_set: self.clip_set.to_string(),
        }
    }
    fn new(archetype: AssetKey, schema: &SkeletonSchema, pose: &evaluation::Rig) -> Self {
        let bytes = serde_json::to_vec(&(&pose.joints, &pose.clips, &schema.paint_masks)).unwrap();
        Self {
            archetype,
            masks: schema.masks.iter().map(|(m, _)| m.clone()).collect(),
            fingerprint: ashfox_bevy_foundation::assets::sha256_hex(&bytes).into(),
            clip_set: pose
                .clips
                .iter()
                .map(|c| c.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
                .into(),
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
        GltfLoaderSettings,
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
    pub struct CrowdRig(Arc<Rig>, Arc<HashMap<String, PlaybackCursor>>);

    impl CrowdRig {
        /// Immutable source shared by all instances.
        pub fn data(&self) -> &evaluation::Rig {
            &self.0.pose
        }
        fn new(rig: Arc<Rig>) -> Self {
            let clocks = rig
                .clips
                .iter()
                .filter_map(|clip| {
                    let layer = rig.schema.automatic_layer(&clip.target_joints)?;
                    Some((
                        clip.id.clone(),
                        PlaybackCursor {
                            layer,
                            paint_mask: rig.schema.paint_mask(layer, None),
                            duration: clip.duration,
                            mode: clip.mode,
                            clip_id: Arc::from(clip.id.as_str()),
                            cues: clip.cues.iter().cloned().map(Arc::new).collect(),
                            ..Default::default()
                        },
                    ))
                })
                .collect();
            Self(rig, Arc::new(clocks))
        }

        /// Obtain a rig without instantiating a scene or building an animation graph.
        pub fn from_world(world: &World) -> Option<Self> {
            world
                .iter_entities()
                .find_map(|e| e.get::<Binding>().map(|b| Self::new(b.0.clone())))
        }

        /// Resolve the same layer, duration and events as the individual player.
        pub fn clip(&self, action: &str) -> Option<(&ClipSpec, ActorLayer)> {
            let clip = self
                .0
                .clips
                .iter()
                .find(|c| c.actions.iter().any(|a| a == action))?;
            Some((clip, self.1.get(&clip.id)?.layer))
        }

        /// Replace playback only after validation, closing the previous windows first.
        pub fn start(
            &self,
            current: &mut Option<PlaybackCursor>,
            action: &str,
            phase: f32,
            options: &PlayOptions,
            entity: Entity,
            out: &mut Vec<AshfoxAnimationCue>,
        ) -> Result<(), AnimationError> {
            let (clip, layer) = self
                .clip(action)
                .ok_or_else(|| AnimationError::Binding(format!("unknown crowd action {action}")))?;
            if !options.valid_offset(phase) {
                return Err(AnimationError::Binding(
                    "Invalid crowd rate or phase".into(),
                ));
            }
            if options.needs_individual() {
                return Err(AnimationError::Binding(
                    "Action requires individual playback".into(),
                ));
            }
            let mode = options.clip_mode(clip.mode);
            let travel = select_travel(
                options.extract_travel,
                &clip.travel,
                "Extraction requires locomotion",
            )?;
            let (cycle, time) = mode.offset(phase, clip.duration, layer)?;
            let mut cursor = self.1[&clip.id].clone();
            cursor.time_scale = options.time_scale;
            cursor.mode = mode;
            cursor.cycle = cycle;
            cursor.time = f64::from(time);
            cursor.travel = travel;
            cursor.paint = current
                .as_mut()
                .and_then(|c| c.paint.take())
                .or_else(|| self.0.paint(entity));
            cursor.generation = 1;
            if let Some(mut old) = current.take() {
                cursor.delta = old.take_travel();
                cursor.generation = old.generation + 1;
                old.cancel(entity, out);
            }
            cursor.deliver(Some(cursor.position()), phase != 0.);
            cursor.flush(entity, out);
            *current = Some(cursor);
            Ok(())
        }
    }

    impl Rig {
        fn paint(&self, entity: Entity) -> Option<Box<PaintPlayback>> {
            if self.tracks.is_empty() {
                return None;
            }
            let seed = entity.index_u32().wrapping_mul(0x9e3779b1);
            let ambient = self
                .clips
                .iter()
                .find(|c| {
                    c.actions.iter().any(|a| a == "ambient") && self.tracks.contains_key(&c.id)
                })
                .map(|clip| PlaybackCursor {
                    duration: clip.duration,
                    mode: clip.mode,
                    clip_id: Arc::from(clip.id.as_str()),
                    time: f64::from(seed) / 4294967296. * f64::from(clip.duration),
                    ..Default::default()
                });
            Some(Box::new(PaintPlayback {
                tracks: self.tracks.clone(),
                offset: ambient.as_ref().map_or(0., |a| a.time),
                ambient,
            }))
        }
    }

    struct Rig {
        pose: Arc<evaluation::Rig>,
        tracks: Arc<PaintTracks>,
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
        nodes: HashMap<usize, Entity>,
        pose: Option<Result<Arc<evaluation::Rig>, String>>,
    }
    impl GltfExtensionHandler for Loader {
        fn dyn_clone(&self) -> Box<dyn ErasedGltfExtensionHandler> {
            Box::<Self>::default()
        }
        fn on_root(
            &mut self,
            _: &mut LoadContext,
            file: &native::Gltf,
            settings: &GltfLoaderSettings,
        ) {
            if settings.load_animations {
                return;
            }
            self.pose = Some(
                serde_json::to_value(file.as_json())
                    .map_err(|e| e.to_string())
                    .and_then(|doc| {
                        evaluation::read_document(
                            &doc,
                            file.blob.as_deref().unwrap_or_default(),
                            vec![],
                        )
                        .map(Arc::new)
                    }),
            );
        }
        fn on_gltf_node(
            &mut self,
            _: &mut LoadContext,
            node: &native::Node,
            entity: &mut bevy::ecs::world::EntityWorldMut,
        ) {
            if self.pose.is_some() {
                self.nodes.insert(node.index(), entity.id());
            }
        }
        fn on_scene_completed(
            &mut self,
            context: &mut LoadContext,
            scene: &native::Scene,
            root: Entity,
            world: &mut World,
        ) {
            if self.pose.is_none() {
                return;
            }
            let Some(raw) = scene.extras() else { return };
            let Ok(meta) = serde_json::from_str::<serde_json::Value>(raw.get()) else {
                return;
            };
            let Some(contract) = meta["ashfox"]["rig"]["contract"].as_str() else {
                return;
            };
            match bind(self, contract, world) {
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
        bindings: Query<(Entity, &Binding)>,
        mut cache: ResMut<AshfoxGraphCache>,
        mut graphs: ResMut<Assets<AnimationGraph>>,
        mut commands: Commands,
    ) -> bevy::ecs::error::Result {
        let entity = event.entity;
        if !roots.contains(entity) {
            return Ok(());
        }
        let members = || spawner.iter_instance_entities(event.instance_id);

        if let Some((source, Binding(rig, sockets))) = members().find_map(|e| bindings.get(e).ok())
        {
            commands.entity(source).remove::<Binding>();
            if rig.clips.is_empty() {
                commands.entity(entity).insert(sockets.clone());
                commands.trigger(ActorSceneReady { entity });
                return Ok(());
            }
            let key = cache.register(
                rig.key.clone(),
                || (rig.schema.clone(), rig.clips.clone(), rig.pose.clone()),
                &mut graphs,
            )?;
            let handle = shared_actor_graph_handle(&mut cache, &key)?;
            for &e in sockets.joints.values() {
                commands
                    .entity(e)
                    .remove::<AnimationPlayer>()
                    .insert(AnimatedBy(entity));
            }
            commands.entity(entity).insert((
                AshfoxAnimationActor {
                    paint: rig.paint(entity),
                    ..AshfoxAnimationActor::new(key)
                },
                AnimationPlayer::default(),
                handle,
                sockets.clone(),
            ));
        }
        commands.trigger(ActorSceneReady { entity });
        Ok(())
    }

    fn bind(loader: &Loader, contract: &str, world: &mut World) -> Result<Binding, AnimationError> {
        let pose = loader
            .pose
            .clone()
            .ok_or_else(|| AnimationError::Binding("missing rig".into()))?
            .map_err(AnimationError::Binding)?;
        let mut sockets = AshfoxSocketMap {
            pose: pose.clone(),
            ..Default::default()
        };
        let mut joints = Vec::new();
        let invalid = |e: serde_json::Error| AnimationError::Binding(e.to_string());
        for j in &pose.joints {
            let entity = *loader
                .nodes
                .get(&j.node)
                .ok_or_else(|| AnimationError::Binding("missing scene node".into()))?;
            if let Some(id) = &j.socket {
                let socket =
                    SocketId::new(id).map_err(|e| AnimationError::Binding(e.to_string()))?;
                sockets.sockets.insert(socket.into(), entity);
            }
            if let Some(id) = &j.id {
                let target_id = AnimationTargetId::from_iter([id.as_str()]);
                world.entity_mut(entity).insert(target_id);
                sockets.joints.insert(id.clone(), entity);
                joints.push(JointDef {
                    rest: j.rest,
                    binding: serde_json::from_value(j.data.clone()).map_err(invalid)?,
                    target_id,
                });
            }
        }
        let mut schema = SkeletonSchema::new(joints)?;
        let mut paint_masks = std::collections::BTreeMap::new();
        let mut tracks = PaintTracks::new();
        let mut clips = vec![];
        for clip in &pose.clips {
            let mut targets = Vec::new();
            for i in clip
                .tracks
                .iter()
                .map(|t| t.joint)
                .chain(clip.paint.iter().map(|p| p.0))
            {
                let id = pose.joints[i]
                    .id
                    .as_ref()
                    .ok_or_else(|| AnimationError::Binding("missing target".into()))?;
                if !targets.contains(id) {
                    targets.push(id.clone())
                }
            }
            for (i, choice, keys) in &clip.paint {
                let choice: PaintChoice =
                    serde_json::from_value(choice.clone()).map_err(invalid)?;
                *paint_masks
                    .entry(pose.joints[*i].id.clone().unwrap())
                    .or_insert(0) |= choice.mask;
                tracks
                    .entry(clip.name.clone())
                    .or_default()
                    .push((choice, keys.clone()));
            }
            let extras = &clip.extras;
            let cues: Vec<CueRecord> = extras
                .get("ashfoxCues")
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()
                .map_err(invalid)?
                .unwrap_or_default();
            for cue in &cues {
                if let Some(anchor) = &cue.anchor {
                    sockets.cue_target(anchor)?;
                }
            }
            clips.push(ClipSpec {
                id: clip.name.clone(),
                actions: clip.actions.clone(),
                duration: clip.duration as f32,
                mode: serde_json::from_value(extras["ashfoxLoop"].clone()).map_err(invalid)?,
                purpose: serde_json::from_value(extras["ashfoxPurpose"].clone())
                    .map_err(invalid)?,
                travel: serde_json::from_value(extras["ashfoxTravel"].clone()).map_err(invalid)?,
                target_joints: targets,
                cues,
                tracks: clip.tracks.clone(),
            });
        }
        schema.paint_masks = paint_masks.into_iter().collect();
        let archetype =
            AssetKey::new(contract).map_err(|e| AnimationError::Binding(e.to_string()))?;
        let key = GraphCacheKey::new(archetype, &schema, &pose);
        Ok(Binding(
            Arc::new(Rig {
                key,
                schema,
                clips,
                tracks: Arc::new(tracks),
                pose,
            }),
            sockets,
        ))
    }
}

/// Shared immutable animation graph metadata owned by [`AshfoxGraphCache`].
#[derive(Clone, Debug)]
pub struct SharedActorGraph {
    pose: Arc<evaluation::Rig>,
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
    /// Read the same rig used for live playback without accessing a scene.
    pub fn rig(&self) -> &evaluation::Rig {
        &self.pose
    }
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
        let mut pose =
            evaluation::Rig::from_joints(schema.joints.iter().map(|j| j.binding.id.clone()))
                .map_err(AnimationError::Binding)?;
        for (i, j) in schema.joints.iter().enumerate() {
            let joint = &mut pose.joints[i];
            joint.rest = j.rest;
            if let Some(parent) = &j.binding.parent_id {
                joint.parent = Some(
                    *pose
                        .bindings
                        .get(parent)
                        .filter(|&&p| p < i)
                        .ok_or_else(|| AnimationError::Binding("invalid parent order".into()))?,
                );
            }
        }
        for c in &clips {
            pose.clips.push(evaluation::Clip {
                name: c.id.clone(),
                extras: serde_json::Value::Null,
                duration: c.duration.into(),
                looping: c.mode == ClipMode::Loop,
                actions: c.actions.clone(),
                tracks: c.tracks.clone(),
                paint: vec![],
            });
        }
        let key = GraphCacheKey::new(archetype, &schema, &pose);
        self.register(key, || (schema, clips, Arc::new(pose)), graph_assets)
    }

    fn register(
        &mut self,
        key: GraphCacheKey,
        inputs: impl FnOnce() -> (SkeletonSchema, Vec<ClipSpec>, Arc<evaluation::Rig>),
        graph_assets: &mut Assets<AnimationGraph>,
    ) -> Result<GraphCacheKey, AnimationError> {
        if let Some((existing, _)) = self.graphs.get_key_value(&key) {
            return Ok(existing.clone());
        }
        let (schema, clips, pose) = inputs();
        let mut graph = AnimationGraph::new();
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
            if !clip.duration.is_finite()
                || clip.duration < 0.0
                || clip
                    .travel
                    .as_ref()
                    .is_some_and(|t| t.duration_seconds() as f32 != clip.duration)
            {
                return Err(AnimationError::InvalidDuration {
                    value: clip.duration,
                    layer: ActorLayer::FULL,
                });
            }
            for layer in schema.layers() {
                if !schema.applies_to_layer(layer, &clip.target_joints, None) {
                    continue;
                }
                for slot in 0..2 {
                    let idx = graph.add_blend(1.0, graph.root);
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
                    mode: clip.mode,
                    purpose: clip.purpose,
                    target_joints: clip.target_joints,
                    cues: clip.cues.into_iter().map(Arc::new).collect(),
                    travel: clip.travel,
                },
            );
        }
        let handle = graph_assets.add(graph);
        self.graphs.insert(
            key.clone(),
            SharedActorGraph {
                pose,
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

    /// Returns true when no shared graphs are cached.
    pub fn is_empty(&self) -> bool {
        self.graphs.is_empty()
    }
}

/// Playback parameters matching `AshfoxPlayOptions` in the Three.js runtime.
#[derive(Clone, Debug)]
pub struct PlayOptions {
    /// Target animation layer resolved by the skeleton schema.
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
    /// Extract the highest-priority incoming travel for host collision.
    pub extract_travel: bool,
    /// Higher full-body priorities preempt lower ones, ties favor the latest play.
    pub priority: i32,
    /// Live operations permitted by a full-body owner.
    pub allow: LiveChannels,
}

impl Default for PlayOptions {
    fn default() -> Self {
        Self {
            layer: ActorLayer::FULL,
            mask: None,
            looping: None,
            time_scale: 1.0,
            weight: 1.0,
            transition_duration: 0.0,
            purpose: None,
            phase_match: true,
            extract_travel: false,
            priority: 0,
            allow: LiveChannels::default(),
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
    /// Immutable authored boundary, shared by every instance.
    pub record: Arc<CueRecord>,
    /// Normalized delivery time, including reconciliation.
    pub phase: f64,
    /// Posed anchor in world space.
    pub world_transform: Option<GlobalTransform>,
    /// Window reconciliation cause.
    pub reason: Option<CueReason>,
    /// Delivery time in clip seconds.
    pub time: f32,
}

impl AshfoxAnimationCue {
    fn same_window(&self, generation: u64, cycle: u64, event_id: &str) -> bool {
        self.generation == generation && self.cue.cycle == cycle && self.event_id == event_id
    }
}

impl std::ops::Deref for AshfoxAnimationCue {
    type Target = CueRecord;
    fn deref(&self) -> &CueRecord {
        &self.record
    }
}

/// Host control of a regional actor. A missing request leaves locomotion to the world.
/// Read motion once after animation, then resolve collision in the host.
#[derive(Component, Default)]
pub struct CrowdMember {
    archetype: usize,
    /// Keep the individual player mounted even for a batchable action.
    pub individual: bool,
    request: Option<CrowdAction>,
    revision: u64,
    motion: Option<LocalTravel>,
}

/// An action selected once at the host boundary, independent of render distance.
pub struct CrowdAction {
    /// Selected action binding.
    pub action: String,
    /// Stable host variation seed.
    pub seed: u32,
    /// Initial offset in clip seconds.
    pub phase: f32,
    /// Dynamic contacts need the individual player before the first sample.
    pub contacts: bool,
    /// Native actor playback parameters.
    pub options: PlayOptions,
}

impl CrowdMember {
    /// Bind the member to a generation-local index in the regional header.
    pub fn new(archetype: usize) -> Self {
        Self {
            archetype,
            ..Default::default()
        }
    }

    /// The pack archetype supplying actions, skeleton and materials.
    pub fn archetype(&self) -> usize {
        self.archetype
    }

    /// Select one authored binding and request a cut on the next simulation tick.
    pub fn play(
        &mut self,
        variants: &[&str],
        seed: u32,
        phase: f32,
        contacts: bool,
        options: PlayOptions,
    ) -> Result<(), AnimationError> {
        if variants.is_empty() || !options.valid_offset(phase) {
            return Err(AnimationError::Binding(
                "Invalid crowd selection, phase or rate".into(),
            ));
        }
        let index = seed.wrapping_mul(0x9e3779b1) as usize % variants.len();
        self.request = Some(CrowdAction {
            action: variants[index].to_owned(),
            seed,
            phase,
            contacts,
            options,
        });
        self.revision += 1;
        Ok(())
    }
    /// Return control to ordinary placement behaviour.
    pub fn release(&mut self) {
        self.request = None;
        self.revision += 1;
    }
    /// Current host request and its play identity.
    pub fn request(&self) -> (u64, Option<&CrowdAction>) {
        (self.revision, self.request.as_ref())
    }

    /// Add a movement step in the prior local frame.
    pub fn accumulate(&mut self, step: LocalTravel) {
        LocalTravel::accumulate(&mut self.motion, step);
    }
    /// Take all motion since the previous consumption.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.motion.take()
    }
}

impl ClipMode {
    fn offset(
        self,
        seconds: f32,
        duration: f32,
        layer: ActorLayer,
    ) -> Result<(u64, f32), AnimationError> {
        evaluation::local_time(seconds.into(), duration.into(), self == Self::Loop)
            .map(|(n, t)| (n, t as f32))
            .map_err(|_| AnimationError::InvalidDuration {
                value: seconds,
                layer,
            })
    }
}

impl PlayOptions {
    fn valid_offset(&self, phase: f32) -> bool {
        phase.is_finite() && phase >= 0. && self.time_scale.is_finite() && self.time_scale > 0.
    }

    fn clip_mode(&self, authored: ClipMode) -> ClipMode {
        match self.looping {
            Some(true) => ClipMode::Loop,
            Some(false) => ClipMode::Once,
            None => authored,
        }
    }

    /// Whether this play needs the native graph before it starts.
    pub fn needs_individual(&self) -> bool {
        self.mask.is_some()
            || self.allow.grip
            || self.transition_duration != 0.
            || self.weight != 1.
    }
}

#[derive(Clone, Debug, Deserialize)]
struct PaintChoice {
    mask: u32,
    value: u32,
}
type PaintTracks = HashMap<String, Vec<(PaintChoice, Vec<(f32, bool)>)>>;
#[derive(Clone, Debug)]
struct PaintPlayback {
    tracks: Arc<PaintTracks>,
    ambient: Option<PlaybackCursor>,
    offset: f64,
}
impl PaintPlayback {
    fn advance(&mut self, dt: f32) {
        if let Some(a) = &mut self.ambient
            && let Some((cycle, time)) = a.next(dt)
        {
            a.cycle = cycle;
            a.time = time;
        }
    }
    fn select(&self, cursor: &PlaybackCursor, mut word: u32) -> u32 {
        if let Some(tracks) = self.tracks.get(cursor.clip_id.as_ref()) {
            for (choice, keys) in tracks {
                if choice.mask & cursor.paint_mask == 0 {
                    continue;
                }
                let end = keys.partition_point(|(t, _)| *t <= cursor.seconds());
                if end > 0 && keys[end - 1].1 {
                    word = (word & !choice.mask) | choice.value;
                }
            }
        }
        word
    }
    fn initial(&self) -> u32 {
        self.ambient.as_ref().map_or(0, |a| self.select(a, 0))
    }
}

/// Portable action clock shared by graph and crowd playback.
#[derive(Clone, Debug)]
pub struct PlaybackCursor {
    paint: Option<Box<PaintPlayback>>,
    paint_mask: u32,
    layer: ActorLayer,
    cues: Arc<[Arc<CueRecord>]>,
    clip_id: Arc<str>,
    generation: u64,
    pending: Vec<AshfoxAnimationCue>,
    time: f64,
    duration: f32,
    cycle: u64,
    mode: ClipMode,
    time_scale: f32,
    owns_cues: bool,
    travel: Option<Arc<TravelCurve>>,
    delta: Option<LocalTravel>,
    individual: bool,
}
impl Default for PlaybackCursor {
    fn default() -> Self {
        Self {
            paint: None,
            paint_mask: u32::MAX,
            layer: ActorLayer::FULL,
            cues: Arc::default(),
            clip_id: Arc::default(),
            generation: 0,
            pending: Vec::new(),
            time: 0.0,
            duration: 0.0,
            cycle: 0,
            mode: ClipMode::Once,
            time_scale: 1.0,
            owns_cues: false,
            travel: None,
            delta: None,
            individual: false,
        }
    }
}
fn select_travel(
    extract: bool,
    travel: &Option<Arc<TravelCurve>>,
    message: &str,
) -> Result<Option<Arc<TravelCurve>>, AnimationError> {
    if !extract {
        return Ok(None);
    }
    travel
        .clone()
        .map(Some)
        .ok_or_else(|| AnimationError::Binding(message.into()))
}

fn check_non_negative(value: f32, layer: ActorLayer) -> Result<(), AnimationError> {
    if !value.is_finite() || value < 0.0 {
        return Err(AnimationError::InvalidDuration { value, layer });
    }
    Ok(())
}

fn check_weight(value: f32, layer: ActorLayer) -> Result<(), AnimationError> {
    if !(0.0..=1.0).contains(&value) {
        return Err(AnimationError::InvalidWeight { value, layer });
    }
    Ok(())
}

impl PlaybackCursor {
    /// Consume any outstanding motion, including motion from the previous representation.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.delta.take()
    }

    /// Number of complete cycles before the current sample.
    pub fn cycle(&self) -> u64 {
        self.cycle
    }

    /// Packed atlas selection for the native instance buffer.
    pub fn paint_word(&self) -> u32 {
        self.paint
            .as_ref()
            .map_or(0, |p| p.select(self, p.initial()))
    }

    /// Advance a detached action without instantiating a graph or evaluating joints.
    pub fn advance(&mut self, entity: Entity, dt: f32, out: &mut Vec<AshfoxAnimationCue>) {
        if dt > 0.
            && dt.is_finite()
            && let Some(next) = self.next(dt)
        {
            if let Some(p) = &mut self.paint {
                p.advance(dt);
            }
            self.collect(next, true);
            self.flush(entity, out);
        }
    }

    /// Close outstanding windows when removing a crowd member.
    pub fn cancel(mut self, entity: Entity, out: &mut Vec<AshfoxAnimationCue>) {
        self.interrupt();
        self.flush(entity, out);
    }

    /// Seconds into the current cycle.
    pub fn seconds(&self) -> f32 {
        self.time as f32
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct LayerStart(u64, f64, f64, f64);
impl LayerStart {
    fn time(self, cue: &AshfoxAnimationCue) -> (f64, bool, CueEdge) {
        (
            ((cue.cue.cycle.saturating_sub(self.0) as f64 + cue.phase) * self.2 - self.1) / self.3,
            cue.phase == 0.,
            cue.cue.edge,
        )
    }
}

#[derive(Clone, Debug, Default)]
struct LayerSlot {
    seeked: bool,
    cursor: PlaybackCursor,
    selection: Option<Vec<String>>,
    outgoing_selection: Option<Vec<String>>,
    clip_name: Option<String>,
    active_node: Option<AnimationNodeIndex>,
    slot_index: usize,
    outgoing_name: Option<String>,
    outgoing_node: Option<AnimationNodeIndex>,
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
            cursor: PlaybackCursor {
                layer,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn clear(&mut self, player: &mut AnimationPlayer) {
        if let Some(node) = self.active_node.take() {
            player.stop(node);
        }
        if let Some(node) = self.outgoing_node.take() {
            player.stop(node);
        }
        self.cursor.interrupt();
        let (layer, slot_index) = (self.cursor.layer, self.slot_index);
        let pending = std::mem::take(&mut self.cursor.pending);
        *self = Self::new(layer);
        self.slot_index = slot_index;
        self.cursor.pending = pending;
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
                self.outgoing_selection = None;
                self.outgoing_name = None;
            }
        }
    }

    fn owns_full_body(&self) -> bool {
        self.active_node.is_some() && self.weight > 0. && !self.stop_when_weight_zero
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
            anim.seek_to(self.cursor.time as f32);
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
    frames: Vec<(Entity, evaluation::Mat4)>,
    paint: Option<Box<PaintPlayback>>,
    generation: u64,
    graph_key: GraphCacheKey,
    lifecycle: ActorLifecycleState,
    layers: Vec<LayerSlot>,
    starts: Vec<(LayerStart, (u64, f64))>,
    full: LayerSlot,
    delta: Option<LocalTravel>,
    observed: Vec<AshfoxAnimationCue>,
    /// Live pose inputs for this instance.
    pub controls: PoseControls,

    priority: i32,
    allow: LiveChannels,
}

impl AshfoxAnimationActor {
    /// Creates a new actor controller bound to `graph_key`.
    ///
    /// Call [`AshfoxGraphCache::acquire`] when spawning so handle lifetimes remain tracked.
    pub fn new(graph_key: GraphCacheKey) -> Self {
        Self {
            paint: None,
            frames: Vec::new(),
            starts: vec![(LayerStart::default(), (0, 0.0)); graph_key.masks.len()],
            layers: graph_key
                .masks
                .iter()
                .enumerate()
                .map(|(i, _)| LayerSlot::new(ActorLayer(i + 1)))
                .collect(),
            graph_key,
            generation: 0,
            lifecycle: ActorLifecycleState::Alive,
            full: LayerSlot::new(ActorLayer::FULL),
            delta: None,
            observed: Vec::new(),
            controls: PoseControls::default(),

            priority: 0,
            allow: LiveChannels::default(),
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
        if layer == ActorLayer::FULL {
            &self.full
        } else {
            &self.layers[layer.0 - 1]
        }
    }
    fn slot_mut(&mut self, layer: ActorLayer) -> &mut LayerSlot {
        if layer == ActorLayer::FULL {
            &mut self.full
        } else {
            &mut self.layers[layer.0 - 1]
        }
    }
    fn all_slots(&self) -> impl Iterator<Item = &LayerSlot> {
        self.layers.iter().chain([&self.full])
    }
    fn all_slots_mut(&mut self) -> impl Iterator<Item = &mut LayerSlot> {
        self.layers.iter_mut().chain([&mut self.full])
    }
    fn clear_layer_effects(&mut self, layer: ActorLayer, clear_overlays: bool) {
        if layer == ActorLayer::FULL || self.slot(layer).cursor.travel.is_some() {
            self.delta = None;
        }
        if clear_overlays && layer == ActorLayer::FULL {
            self.controls.clear_overlays();
        }
    }
    fn mask_scale(&self, layer: ActorLayer) -> f32 {
        if layer == ActorLayer::FULL {
            1.
        } else {
            f32::from_bits(self.graph_key.masks[layer.0 - 1].weight) * (1. - self.full_override())
        }
    }

    fn full_override(&self) -> f32 {
        let (incoming, outgoing) = self.full.contributions();
        (incoming + outgoing).clamp(0.0, 1.0)
    }

    fn sync_player_weights(&self, player: &mut AnimationPlayer) {
        self.full.apply_player_state(player, 1.0);
        for slot in &self.layers {
            slot.apply_player_state(player, self.mask_scale(slot.cursor.layer));
        }
    }

    /// Starts a regional action on the first layer covering every target. An initial offset
    /// skips past cues without replaying them. Subsequent strides retain their phase.
    pub fn follow(
        &mut self,
        previous: Option<&str>,
        (action, clip): (&str, &str),
        (phase, options): (f32, Option<&PlayOptions>),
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
        let layer = graph
            .schema
            .automatic_layer(&meta.target_joints)
            .ok_or_else(|| AnimationError::Binding(format!("unbound joints in '{action}'")))?;
        if let Some(old) = previous {
            for other in graph.schema.layers() {
                if other != layer && self.slot(other).clip_name.as_deref() == Some(old) {
                    self.stop_layer(other, 0., player)?;
                }
            }
        }
        let offset = ((previous.is_none() || options.is_some()) && phase.is_finite() && phase > 0.)
            .then_some(phase);
        self.start_clip(
            action,
            PlayOptions {
                layer,
                ..options.cloned().unwrap_or_default()
            },
            cache,
            player,
            offset,
        )
    }

    /// Current atlas choice. Incoming STEP samples have exclusive ownership
    /// of their slots from the start of a transition.
    pub fn paint_word(&self) -> Option<u32> {
        let p = self.paint.as_ref()?;
        let mut word = p.initial();
        for slot in self.all_slots() {
            if slot.active_node.is_some() && slot.weight > 0. {
                word = p.select(&slot.cursor, word);
            }
        }
        Some(word)
    }

    /// Resume a single regional action on the existing graph without replaying its boundary.
    pub fn resume_action(
        &mut self,
        action: &str,
        mut cursor: PlaybackCursor,
        player: &mut AnimationPlayer,
    ) {
        let layer = cursor.layer;
        let slot = self.slot(layer);
        if slot.clip_name.as_deref() != Some(action) || slot.cursor.clip_id != cursor.clip_id {
            return;
        }
        // A batch already dispatched these opens. Restore ownership silently
        // so the individual can close them even if interrupted on its first tick.
        if cursor.owns_cues {
            cursor.owns_cues = false;
            cursor.deliver(Some(cursor.position()), true);
            self.observed.append(&mut cursor.pending);
        }
        self.paint = cursor.paint.take();
        self.delta = cursor.take_travel();
        self.generation = cursor.generation;
        self.slot_mut(layer).cursor = cursor;
        self.sync_player_weights(player);
    }

    /// Move the sole unblended action out before retiring the graph. Its open
    /// windows now belong to the batch, so graph removal must not close them.
    pub fn crowd_cursor(&mut self, action: &str) -> Option<PlaybackCursor> {
        if self.lifecycle != ActorLifecycleState::Alive || self.controls.grip {
            return None;
        }
        let mut active = self
            .all_slots()
            .filter(|s| s.active_node.is_some() || s.outgoing_node.is_some());
        let s = active.next()?;
        if active.next().is_some()
            || s.clip_name.as_deref() != Some(action)
            || s.outgoing_node.is_some()
            || s.cursor.individual
            || !s.cursor.pending.is_empty()
            || s.weight != 1.
            || s.weight_to != 1.
            || s.stop_when_weight_zero
        {
            return None;
        }
        let layer = s.cursor.layer;
        drop(active);
        self.observed.clear();
        self.slot_mut(layer).clip_name = None;
        let mut cursor = std::mem::replace(
            &mut self.slot_mut(layer).cursor,
            PlaybackCursor {
                layer,
                ..Default::default()
            },
        );
        cursor.paint = self.paint.take();
        cursor.delta = self.delta.take();
        Some(cursor)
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
        check_non_negative(opts.transition_duration, layer)?;
        if !opts.time_scale.is_finite() || opts.time_scale <= 0.0 {
            return Err(AnimationError::InvalidTimeScale {
                value: opts.time_scale,
                layer,
            });
        }
        check_weight(opts.weight, layer)?;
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
        let travel = select_travel(
            opts.extract_travel,
            &meta.travel,
            "Extraction requires an authored travel curve",
        )?;
        if layer == ActorLayer::FULL && self.full.owns_full_body() && opts.priority < self.priority
        {
            return Ok(());
        }
        let mode = opts.clip_mode(meta.mode);
        let looping = mode == ClipMode::Loop;
        let purpose = opts.purpose.or(meta.purpose);
        let stride = |p| {
            matches!(
                p,
                Some(MotionPurpose::Stride | MotionPurpose::SymmetricStride)
            )
        };
        let slot_ref = self.slot(layer);
        let should_phase_match = opts.phase_match
            && slot_ref.active_node.is_some()
            && slot_ref.cursor.mode == ClipMode::Loop
            && looping
            && slot_ref.cursor.duration > 0.0
            && meta.duration > 0.0
            && !slot_ref.stop_when_weight_zero
            && stride(slot_ref.purpose)
            && stride(purpose);
        let (cycle, next_time) = if let Some(time) = offset {
            mode.offset(time, meta.duration, layer)?
        } else if should_phase_match {
            (
                0,
                (slot_ref.cursor.time / f64::from(slot_ref.cursor.duration)
                    * f64::from(meta.duration)) as f32,
            )
        } else {
            (0, 0.0)
        };
        let crossfade = opts.transition_duration > 0.0 && slot_ref.active_node.is_some();
        let next_slot_index = if crossfade {
            1 - slot_ref.slot_index
        } else {
            slot_ref.slot_index
        };
        let node = graph
            .node_index(layer, clip_name, next_slot_index)
            .ok_or_else(|| AnimationError::MissingClip {
                clip: clip_name.to_owned(),
                layer,
            })?;

        let clear_overlays = self.slot(layer).active_node.is_some();
        if layer == ActorLayer::FULL {
            self.priority = opts.priority;
            self.allow.clone_from(&opts.allow);
        }
        self.clear_layer_effects(layer, clear_overlays);
        self.generation += 1;
        let generation = self.generation;
        let owns = if layer == ActorLayer::FULL {
            opts.weight > 0.
        } else {
            !self.full.owns_full_body()
        };
        if owns && layer == ActorLayer::FULL {
            for slot in &mut self.layers {
                slot.cursor.interrupt();
            }
        }

        let slot = self.slot_mut(layer);
        let (incoming, outgoing) = slot.contributions();
        if let Some(old_out) = slot.outgoing_node.take() {
            player.stop(old_out);
        }
        if crossfade {
            slot.outgoing_node = slot.active_node.take();
            slot.outgoing_name = slot.clip_name.take();
            slot.outgoing_selection = slot.selection.take();
            slot.out_start_weight = (incoming + outgoing).clamp(0.0, 1.0);
            slot.out_weight = slot.out_start_weight;
            slot.in_weight = 0.0;
        } else {
            if let Some(old_in) = slot.active_node.take() {
                player.stop(old_in);
            }
            slot.outgoing_name = None;
            slot.outgoing_selection = None;
            slot.out_start_weight = 0.0;
            slot.out_weight = 0.0;
            slot.in_weight = if opts.transition_duration > 0.0 {
                0.0
            } else {
                1.0
            };
        }
        slot.fade_elapsed = 0.0;
        slot.fade_duration = opts.transition_duration;

        let anim = player.start(node);
        anim.set_repeat(if looping {
            RepeatAnimation::Forever
        } else {
            RepeatAnimation::Never
        });
        anim.set_speed(opts.time_scale);
        anim.seek_to(next_time);
        anim.pause();

        slot.cursor.interrupt();
        slot.seeked = false;
        slot.slot_index = next_slot_index;
        slot.active_node = Some(node);
        slot.clip_name = Some(clip_name.to_owned());
        slot.cursor.cues = meta.cues.clone();
        slot.cursor.travel = travel;
        slot.cursor.individual = opts.mask.is_some() || opts.allow.grip;
        slot.cursor.paint_mask = graph.schema.paint_mask(layer, opts.mask.as_deref());
        slot.selection = opts.mask;
        slot.cursor.pending.reserve(slot.cursor.cues.len());
        slot.cursor.time = f64::from(next_time);
        slot.cursor.duration = meta.duration.max(0.0);
        slot.cursor.cycle = cycle;
        slot.cursor.mode = mode;
        slot.cursor.time_scale = opts.time_scale;
        slot.purpose = purpose;
        slot.cursor.generation = generation;
        slot.cursor.clip_id = Arc::from(id.as_str());
        if owns {
            slot.cursor.deliver(
                Some(slot.cursor.position()),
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
        check_non_negative(transition_duration, layer)?;
        check_weight(weight, layer)?;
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
        check_non_negative(transition_duration, layer)?;
        self.clear_layer_effects(layer, true);
        let slot = self.slot_mut(layer);
        slot.cursor.interrupt();
        if transition_duration == 0.0 {
            slot.clear(player);
        } else {
            slot.set_weight_target(0.0, transition_duration, true);
        }
        self.sync_player_weights(player);
        Ok(())
    }

    /// Exact local seconds, loop and number of delivered boundaries in this loop.
    /// Read after fixed dispatch. An absent or unsettled action has no cut.
    pub fn action_position(&self) -> Option<(f64, u64, usize)> {
        let c = &self.full.cursor;
        (self.full.active_node.is_some() && c.pending.is_empty() && c.owns_cues).then(|| {
            (
                c.time,
                c.cycle,
                c.cues.partition_point(|e| e.phase <= c.position().1),
            )
        })
    }

    /// On a freshly played full action, replace entry cues with the windows
    /// owned at the saved cut. Returns the new local play generation.
    pub fn resume_position(
        &mut self,
        (time, cycle, consumed): (f64, u64, usize),
        player: &mut AnimationPlayer,
    ) -> Option<u64> {
        let c = &mut self.full.cursor;
        let duration = f64::from(c.duration);
        if self.full.active_node.is_none()
            || !c.owns_cues
            || !(0.0..=duration).contains(&time)
            || duration == 0.
            || (c.mode != ClipMode::Loop && cycle != 0)
            || (c.mode == ClipMode::Loop && time == duration)
            || c.cues.partition_point(|e| e.phase <= time / duration) != consumed
        {
            return None;
        }
        c.time = time;
        c.cycle = cycle;
        c.pending.clear();
        c.owns_cues = false;
        c.deliver(Some(c.position()), true);
        self.observed.retain(|e| e.layer != ActorLayer::FULL);
        self.observed.append(&mut c.pending);
        self.delta = None;
        let generation = c.generation;
        self.sync_player_weights(player);
        Some(generation)
    }

    /// Seek in seconds, reconciling active windows without replaying points.
    pub fn seek_layer(
        &mut self,
        layer: ActorLayer,
        seconds: f32,
        player: &mut AnimationPlayer,
    ) -> Result<(), AnimationError> {
        check_non_negative(seconds, layer)?;
        let slot = self.slot_mut(layer);
        if slot.active_node.is_none() || slot.cursor.duration <= 0. {
            return Ok(());
        }
        let (cycle, time) = slot
            .cursor
            .mode
            .offset(seconds, slot.cursor.duration, layer)?;
        if slot.cursor.owns_cues {
            slot.seeked = true;
            slot.cursor.deliver(
                Some((cycle, f64::from(time) / f64::from(slot.cursor.duration))),
                true,
            );
        }
        slot.cursor.cycle = cycle;
        slot.cursor.time = f64::from(time);
        if let Some(p) = &mut self.paint
            && let Some(a) = &mut p.ambient
        {
            a.time = p.offset;
            a.cycle = 0;
            p.advance(seconds);
        }
        self.clear_layer_effects(layer, false);
        self.sync_player_weights(player);
        Ok(())
    }

    fn has_seek(&self) -> bool {
        self.all_slots().any(|slot| slot.seeked)
    }

    // A callback can seek before the remaining crossings reach observers. Reconcile
    // against delivered windows, not the interval end already reached by the clock.
    fn reconcile_seeks(&mut self, id: Entity, queue: &mut Vec<AshfoxAnimationCue>) {
        for slot in self.layers.iter_mut().chain([&mut self.full]) {
            if !std::mem::take(&mut slot.seeked) || !slot.cursor.owns_cues {
                continue;
            }
            let c = &mut slot.cursor;
            let generation = c.generation;
            let layer = c.layer;
            queue.retain(|e| e.instance != id || e.layer != layer || e.generation != generation);
            c.pending.retain(|e| e.generation != generation);
            let begin = queue.len();
            c.owns_cues = false;
            c.deliver(Some(c.position()), true);
            for open in self
                .observed
                .iter()
                .filter(|e| e.layer == layer && e.generation == generation)
            {
                if let Some(i) = c
                    .pending
                    .iter()
                    .position(|e| e.same_window(generation, open.cue.cycle, &open.event_id))
                {
                    c.pending.remove(i);
                } else {
                    let mut close = open.clone();
                    close.target = None;
                    close.cue.edge = CueEdge::Close;
                    close.reason = Some(CueReason::Seek);
                    close.phase = c.position().1;
                    close.time = c.seconds();
                    queue.push(close);
                }
            }
            c.flush(id, queue);
            queue[begin..].reverse();
        }
    }

    /// Stop all layers, closing owned windows once.
    pub fn stop(&mut self, player: &mut AnimationPlayer) {
        self.controls.clear_overlays();
        self.delta = None;
        for slot in self.all_slots_mut() {
            slot.clear(player);
        }
    }

    /// Transitions into `Dying`, clears partial layers, and starts the death clip on `Full`.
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
        check_non_negative(transition_duration, ActorLayer::FULL)?;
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
                    layer: ActorLayer::FULL,
                    looping: Some(false),
                    priority: i32::MAX,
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
        self.controls.clear_overlays();
        self.delta = None;
        for slot in &mut self.layers {
            slot.clear(player);
        }
        Ok(())
    }

    /// Returns a snapshot of `layer`'s clock, clip, fade, and effective weight state.
    pub fn layer_state(&self, layer: ActorLayer) -> LayerState {
        let slot = self.slot(layer);
        let scale = self.mask_scale(layer);
        let (incoming, _) = slot.contributions();
        LayerState {
            layer,
            clip: slot.clip_name.clone(),
            outgoing_clip: slot.outgoing_name.clone(),
            time: slot.cursor.time as f32,
            duration: slot.cursor.duration,
            cycle: slot.cursor.cycle,
            looping: slot.cursor.mode == ClipMode::Loop,
            time_scale: slot.cursor.time_scale,
            weight: slot.weight,
            effective_weight: incoming * scale,
            fade_elapsed: slot.fade_elapsed,
            fade_duration: slot.fade_duration,
            cue_authority: CueAuthority::Incoming,
        }
    }

    /// Consume this tick's displacement once. Discard it when teleporting.
    pub fn take_travel(&mut self) -> Option<LocalTravel> {
        self.delta.take()
    }

    /// Advance a manually driven simulation, appending to caller-owned storage.
    /// The plugin already advances actors paired with an animation player.
    pub fn advance(
        &mut self,
        entity: Entity,
        dt: f32,
        player: &mut AnimationPlayer,
        out: &mut Vec<AshfoxAnimationCue>,
    ) {
        for slot in self.all_slots_mut() {
            slot.seeked = false;
            slot.cursor.flush(entity, out);
        }
        if !dt.is_finite() || dt <= 0.0 || self.lifecycle == ActorLifecycleState::Dead {
            return;
        }
        let Some(full) = self.full.cursor.next(dt) else {
            return;
        };
        for (slot, entry) in self.layers.iter().zip(&mut self.starts) {
            let Some(next) = slot.cursor.next(dt) else {
                return;
            };
            *entry = (slot.cursor.start(), next);
        }
        if let Some(p) = &mut self.paint {
            p.advance(dt);
        }
        self.full.advance_fade(dt, player);
        let owns = self.full.owns_full_body();
        self.full.cursor.collect(full, owns);
        self.full.cursor.flush(entity, out);
        let mut delta = self.full.cursor.take_travel().filter(|_| owns);
        let begin = out.len();
        for (i, slot) in self.layers.iter_mut().enumerate() {
            let (start, next) = self.starts[i];
            slot.advance_fade(dt, player);
            let active = !owns && !slot.stop_when_weight_zero;
            slot.cursor.collect(next, active);
            if let Some(d) = slot.cursor.take_travel()
                && active
                && slot.weight > 0.
            {
                delta = Some(d)
            }
            for mut cue in slot.cursor.pending.drain(..) {
                cue.instance = entity;
                let t = start.time(&cue);
                let index =
                    out[begin..].partition_point(|c| self.starts[c.layer.0 - 1].0.time(c) <= t);
                out.insert(begin + index, cue);
            }
        }
        if let Some(d) = delta {
            LocalTravel::accumulate(&mut self.delta, d);
        }
        self.sync_player_weights(player);

        if self.lifecycle == ActorLifecycleState::Dying
            && (self.full.active_node.is_none()
                || (self.full.cursor.duration > 0.0
                    && self.full.cursor.time >= f64::from(self.full.cursor.duration)))
        {
            self.lifecycle = ActorLifecycleState::Dead;
        }
    }
}

impl PlaybackCursor {
    fn next(&self, dt: f32) -> Option<(u64, f64)> {
        let d = f64::from(self.duration);
        if d == 0. {
            return Some((0, 0.));
        }
        let delta = f64::from(dt) * f64::from(self.time_scale);
        if delta > f64::from(f32::MAX) {
            return None;
        }
        let total = self.time + delta;
        let (wraps, time) = evaluation::local_time(total, d, self.mode == ClipMode::Loop).ok()?;
        if wraps > MAX_LOOP_WRAPS {
            return None;
        }
        Some((self.cycle.checked_add(wraps)?, self.snap(time)))
    }

    // Bevy reports whole nanoseconds and samples f32 clips. Reconcile sub-ULP
    // drift at a boundary on the same clock used by travel and pose sampling.
    fn snap(&self, time: f64) -> f64 {
        let duration = f64::from(self.duration);
        let phase = time / duration;
        let next = self.cues.partition_point(|c| c.phase <= phase);
        match self.cues.get(next) {
            Some(c) if phase > 0. && c.phase - phase <= f64::from(f32::EPSILON) * c.phase => {
                c.phase * duration
            }
            _ => time,
        }
    }

    fn start(&self) -> LayerStart {
        LayerStart(
            self.cycle,
            self.time,
            f64::from(self.duration),
            f64::from(self.time_scale),
        )
    }

    fn collect(&mut self, (cycle, time): (u64, f64), enabled: bool) {
        if self.duration == 0. {
            return;
        }
        if enabled {
            if !self.owns_cues {
                self.deliver(Some(self.position()), true)
            }
            self.deliver(Some((cycle, time / f64::from(self.duration))), false);
        } else {
            self.interrupt()
        }
        if enabled && let Some(curve) = &self.travel {
            let (old, from) = self.position();
            if (old != cycle || self.time != time)
                && let Some(delta) = curve.delta(from, cycle - old, time / f64::from(self.duration))
            {
                LocalTravel::accumulate(&mut self.delta, delta);
            }
        }
        self.time = time;
        self.cycle = cycle;
    }

    fn position(&self) -> (u64, f64) {
        let phase = if self.duration > 0. {
            self.time / f64::from(self.duration)
        } else {
            0.
        };
        (self.cycle, phase)
    }

    fn interrupt(&mut self) {
        if self.owns_cues {
            self.deliver(None, false);
        }
    }

    fn flush(&mut self, entity: Entity, out: &mut Vec<AshfoxAnimationCue>) {
        for mut event in self.pending.drain(..) {
            event.instance = entity;
            out.push(event);
        }
    }

    fn deliver(&mut self, to: Option<(u64, f64)>, seek: bool) {
        let from = self.owns_cues.then(|| self.position());
        self.owns_cues = to.is_some();
        timeline::crossings(&self.cues, from, to, seek, |crossing| {
            let cue = &self.cues[crossing.index];
            let phase = if crossing.reason.is_some() {
                to.or(from).unwrap().1
            } else {
                cue.phase
            };
            self.pending.push(AshfoxAnimationCue {
                instance: Entity::PLACEHOLDER,
                generation: self.generation,
                cue: CuePosition {
                    clip: self.clip_id.clone(),
                    cycle: crossing.cycle,
                    edge: crossing.edge,
                },
                record: cue.clone(),
                reason: crossing.reason,
                layer: self.layer,
                phase,
                time: (phase * f64::from(self.duration)) as f32,
                target: None,
                world_position: None,
                world_transform: None,
            });
        });
    }
}

/// Mapping from validated [`SocketId`] names to bone entities on an actor rig.
#[derive(Component, Debug, Default, Clone)]
pub struct AshfoxSocketMap {
    pose: Arc<evaluation::Rig>,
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

    /// Resolve a joint or socket on this instance.
    pub fn cue_target(&self, anchor: &str) -> Result<Entity, AnimationError> {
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

/// The gameplay schedule owns this clock, including on suspended instances.
#[derive(Component, Default)]
pub struct FixedActor;

/// Sample the paused graph, live controls and hierarchy after fixed movement.
#[derive(bevy::ecs::schedule::SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct FixedPose;

/// Publish queued player crossings after fixed collision.
#[derive(bevy::ecs::schedule::SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct FixedCues;

impl AshfoxAnimationActor {
    /// Advance into the shared native dispatch queue without a second cursor.
    pub fn advance_fixed(
        &mut self,
        id: Entity,
        dt: f32,
        player: &mut AnimationPlayer,
        queue: &mut PendingCues,
    ) -> bool {
        self.advance(id, dt, player, &mut queue.0);
        self.full.active_node.is_some()
            && self.full.cursor.mode == ClipMode::Once
            && self.full.cursor.time >= f64::from(self.full.cursor.duration)
    }

    /// Close observed effects while retaining the authored cursor for re-entry.
    pub fn suspend(&mut self, id: Entity) -> impl Iterator<Item = AshfoxAnimationCue> + '_ {
        let full = &self.full.cursor;
        self.observed.drain(..).map(move |cue| {
            let mut cue = interrupted(cue, id);
            if cue.layer == ActorLayer::FULL && full.duration > 0. {
                cue.time = full.time as f32;
                cue.phase = full.time / f64::from(full.duration);
            }
            cue
        })
    }
}

type FrameRoot = (
    Entity,
    Option<&'static AshfoxSocketMap>,
    Option<&'static AshfoxAnimationActor>,
);

// Full-scene propagation belongs to PostUpdate. Resolve only gameplay frames
// during catch-up, including equipment attached below another animated root.
fn fixed_frames(
    roots: Query<FrameRoot, bevy::ecs::query::With<FixedActor>>,
    helper: bevy::transform::helper::TransformHelper,
    mut globals: Query<&mut GlobalTransform>,
) {
    use bevy::ecs::change_detection::DetectChangesMut;
    let mut write = |id, frame| {
        if let Ok(mut current) = globals.get_mut(id) {
            current.set_if_neq(frame);
        }
    };
    for (id, map, actor) in &roots {
        let Ok(root) = helper.compute_global_transform(id) else {
            continue;
        };
        write(id, root);
        if let Some(actor) = actor.filter(|a| !a.frames.is_empty()) {
            for &(node, matrix) in &actor.frames {
                write(node, root * GlobalTransform::from(matrix));
            }
        } else if let Some(map) = map {
            for &node in map.joints.values().chain(map.sockets.values()) {
                if let Ok(frame) = helper.compute_global_transform(node) {
                    write(node, frame)
                }
            }
        }
    }
}

/// Register the fixed pose and dispatch sets on a gameplay app with TransformPlugin.
pub fn install_fixed(app: &mut App) {
    use bevy::app::FixedUpdate;
    app.add_systems(
        FixedUpdate,
        (pose::sample::<true>, fixed_frames)
            .chain()
            .in_set(FixedPose)
            .run_if(|actors: Query<(), bevy::ecs::query::With<FixedActor>>| !actors.is_empty()),
    )
    .add_systems(FixedUpdate, dispatch_cues.in_set(FixedCues));
}

fn sync_actor_animations(
    time: Res<Time>,
    mut pending: ResMut<PendingCues>,
    mut actors: Query<
        (
            Entity,
            &mut AshfoxAnimationActor,
            &mut AnimationPlayer,
            Option<&mut CrowdMember>,
        ),
        bevy::ecs::query::Without<FixedActor>,
    >,
) {
    for (entity, mut actor, mut player, member) in &mut actors {
        actor.advance(entity, time.delta_secs(), &mut player, &mut pending.0);
        if let Some(mut member) = member
            && let Some(delta) = actor.take_travel()
        {
            member.accumulate(delta);
        }
    }
}

fn interrupted(mut cue: AshfoxAnimationCue, entity: Entity) -> AshfoxAnimationCue {
    cue.instance = entity;
    cue.cue.edge = CueEdge::Close;
    cue.reason = Some(CueReason::Interrupt);
    cue
}

fn pose_cue(world: &bevy::ecs::world::World, cue: &mut AshfoxAnimationCue) {
    let id = cue.instance;
    let target = cue.target.or_else(|| match &cue.anchor {
        Some(anchor) => world
            .get::<AshfoxSocketMap>(id)
            .and_then(|m| m.cue_target(anchor).ok()),
        None => Some(id),
    });
    cue.target = target;
    cue.world_transform = target
        .and_then(|e| world.get::<GlobalTransform>(e))
        .copied();
    cue.world_position = cue.world_transform.map(|t| t.translation());
}

fn dispatch_cues(
    world: &mut bevy::ecs::world::World,
    actors: &mut bevy::ecs::query::QueryState<(Entity, &mut AshfoxAnimationActor)>,
) {
    if world.resource::<PendingCues>().0.is_empty() {
        return;
    }
    let mut queue = std::mem::take(&mut world.resource_mut::<PendingCues>().0);
    queue.reverse();
    loop {
        let Some(mut cue) = queue.pop() else {
            // A callback can also seek a destination with no crossing left.
            // Sweep once per drained batch, never once per event.
            for (id, mut actor) in actors.iter_mut(world) {
                if actor.has_seek() {
                    actor.reconcile_seeks(id, &mut queue);
                }
            }
            if queue.is_empty() {
                break;
            }
            continue;
        };
        let id = cue.instance;
        if let Some(anchor) = cue.target {
            pose_cue(world, &mut cue);
            if world.entities().contains(id) {
                world.trigger(cue);
                world.flush();
            }
            if anchor != id
                && let Ok(entity) = world.get_entity_mut(anchor)
            {
                entity.despawn();
            }
            continue;
        }
        let Some(mut actor) = world.get_mut::<AshfoxAnimationActor>(id) else {
            continue;
        };
        if actor.has_seek() {
            queue.push(cue);
            actor.reconcile_seeks(id, &mut queue);
            continue;
        }
        let slot = actor.slot(cue.layer);
        let reconciling = cue.reason == Some(CueReason::Interrupt);
        if !reconciling && (slot.cursor.generation != cue.generation || !slot.cursor.owns_cues) {
            continue;
        }
        match cue.cue.edge {
            CueEdge::Open => actor.observed.push(cue.clone()),
            CueEdge::Close => {
                let Some(i) = actor
                    .observed
                    .iter()
                    .position(|e| e.same_window(cue.generation, cue.cue.cycle, &cue.event_id))
                else {
                    continue;
                };
                actor.observed.remove(i);
            }
            CueEdge::Point => {}
        }
        pose_cue(world, &mut cue);
        world.trigger(cue);
        world.flush();
        reconcile_callback(world, id);
    }
    world.resource_mut::<PendingCues>().0 = queue;
}

fn reconcile_callback(world: &mut bevy::ecs::world::World, id: Entity) {
    // A callback can replace the action after the clock crossed an entire window.
    while let Some(mut actor) = world.get_mut::<AshfoxAnimationActor>(id) {
        let Some(i) = actor.observed.iter().position(|e| {
            let slot = actor.slot(e.layer);
            slot.cursor.generation != e.generation || !slot.cursor.owns_cues
        }) else {
            break;
        };
        let mut close = interrupted(actor.observed.remove(i), id);
        pose_cue(world, &mut close);
        world.trigger(close);
        world.flush();
    }
}

fn sync_actor_sockets(
    mut commands: Commands,
    hosts: Query<bevy::ecs::change_detection::Ref<AshfoxSocketMap>>,
    attachments: Query<(
        Entity,
        bevy::ecs::change_detection::Ref<AshfoxSocketAttachment>,
        Option<&ChildOf>,
    )>,
) {
    for (entity, attachment, current_parent) in &attachments {
        use bevy::ecs::change_detection::DetectChanges;
        let Ok(socket_map) = hosts.get(attachment.host) else {
            continue;
        };
        if current_parent.is_some() && !attachment.is_changed() && !socket_map.is_changed() {
            continue;
        }
        let Ok(bone) = socket_map.resolve(&attachment.socket) else {
            continue;
        };
        let already_bound = current_parent.is_some_and(|c| c.parent() == bone);
        if !already_bound || attachment.is_changed() {
            commands
                .entity(entity)
                .insert((ChildOf(bone), attachment.local_transform));
        }
    }
}

fn on_actor_removed(
    removed: On<Discard<AshfoxAnimationActor>>,
    mut commands: Commands,
    mut pending: ResMut<PendingCues>,
    actors: Query<&AshfoxAnimationActor>,
    #[cfg(feature = "client")] scenes: Query<(), bevy::ecs::query::With<gltf::ActorScene>>,
    mut cache: ResMut<AshfoxGraphCache>,
) {
    if let Ok(actor) = actors.get(removed.entity) {
        pending
            .0
            .retain(|cue| cue.target.is_some() || cue.instance != removed.entity);
        for cue in &actor.observed {
            commands.trigger(interrupted(cue.clone(), removed.entity));
        }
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
            .add_systems(
                PostUpdate,
                pose::sample::<false>
                    .after(bevy::app::AnimationSystems)
                    .before(TransformSystems::Propagate),
            )
            .add_systems(PostUpdate, dispatch_cues.after(TransformSystems::Propagate))
            .add_systems(
                Update,
                sync_actor_animations.in_set(AshfoxSet::AnimationSync),
            )
            .add_systems(Update, sync_actor_sockets.in_set(AshfoxSet::SocketSync))
            .add_observer(on_actor_removed)
            .add_observer(pose::detach);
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
