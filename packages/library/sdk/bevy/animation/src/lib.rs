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
    /// Named masks carried once on the rig root.
    #[serde(default)]
    pub masks: Vec<PoseMask>,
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
    pub fn new(id: impl Into<String>, role: JointRole, limb: Option<LimbKind>) -> Self {
        let id = id.into();
        let target_id = AnimationTargetId::from_iter([id.as_str()]);
        Self {
            binding: JointBinding {
                id,
                role: Some(role),
                limb,
                ..Default::default()
            },
            target_id,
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

    /// Returns the joint IDs assigned to `layer`.
    pub fn role_mask(&self, layer: ActorLayer) -> &HashSet<String> {
        if layer == ActorLayer::FULL {
            &self.all
        } else {
            &self.masks[layer.0 - 1].1
        }
    }

    /// Validates an optional explicit sub-mask against the skeleton and layer role mask.
    pub fn validate_mask(
        &self,
        layer: ActorLayer,
        explicit: Option<&[String]>,
    ) -> Result<(), AnimationError> {
        if layer.0 > self.masks.len() {
            return Err(AnimationError::Binding("unknown mask".into()));
        }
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
            if layer != ActorLayer::FULL && !allowed.contains(joint) {
                return Err(AnimationError::ChannelOutsideMask {
                    clip: String::new(),
                    joint: joint.clone(),
                    layer,
                });
            }
        }
        Ok(())
    }

    /// Validate the target set before the graph filters out other layers.
    pub fn validate_clip_targets(
        &self,
        clip_name: &str,
        targets: &[String],
        layer: ActorLayer,
        explicit: Option<&[String]>,
    ) -> Result<(), AnimationError> {
        self.validate_mask(layer, explicit)?;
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
    /// Shared Bevy [`AnimationClip`] handle.
    pub handle: Handle<AnimationClip>,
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
    masks: Arc<[PoseMask]>,
    rig: Arc<[JointDef]>,
    paint_masks: Arc<[(String, u32)]>,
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
            masks: schema.masks.iter().map(|(m, _)| m.clone()).collect(),
            rig: rig.into(),
            paint_masks: schema.paint_masks.clone(),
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
    pub struct CrowdRig(Arc<Rig>, Arc<HashMap<String, PlaybackCursor>>);

    impl CrowdRig {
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
            let mut cursor = self.1[&clip.id].clone();
            cursor.time_scale = options.time_scale;
            cursor.mode = options.clip_mode(clip.mode);
            let (cycle, time) = cursor.mode.offset(phase, cursor.duration, layer)?;
            cursor.cycle = cycle;
            cursor.time = f64::from(time);
            if options.extract_travel {
                if clip.travel.is_none() {
                    return Err(AnimationError::Binding(
                        "Extraction requires locomotion".into(),
                    ));
                }
                cursor.travel = clip.travel.clone();
            }
            cursor.paint = current
                .as_mut()
                .and_then(|c| c.paint.take())
                .or_else(|| self.0.paint(entity));
            cursor.generation = 1;
            if let Some(mut old) = current.take() {
                cursor.delta = old.take_travel();
                cursor.generation = old.generation + 1;
                old.interrupt();
                old.flush(entity, out);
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
        tracks: PaintTracks,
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
                    if let Some(raw) = target.node().extras()
                        && let Ok(data) = serde_json::from_str::<serde_json::Value>(raw.get())
                        && let Some(patch) = data.get("ashfoxPatch")
                        && let Ok(choice) = serde_json::from_value::<PaintChoice>(patch.clone())
                    {
                        let reader = channel.reader(|_| Some(blob));
                        if let (
                            Some(times),
                            Some(native::animation::util::ReadOutputs::Scales(scales)),
                        ) = (reader.read_inputs(), reader.read_outputs())
                        {
                            let keys = times.zip(scales).map(|(t, v)| (t, v[0] == 1.)).collect();
                            self.tracks
                                .entry(id.to_owned())
                                .or_default()
                                .push((choice, keys));
                        }
                    }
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
            let Some(raw) = scene.extras() else { return };
            let Ok(meta) = serde_json::from_str::<serde_json::Value>(raw.get()) else {
                return;
            };
            let Some(contract) = meta["ashfox"]["rig"]["contract"].as_str() else {
                return;
            };
            match bind(self, context, contract, world) {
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
            if rig.clips.is_empty() {
                commands.entity(entity).insert(sockets.clone());
                commands.trigger(ActorSceneReady { entity });
                return Ok(());
            }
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

    #[derive(Deserialize)]
    struct ClipExtras {
        #[serde(rename = "ashfoxActions")]
        actions: Vec<String>,
        #[serde(rename = "ashfoxDurationSeconds")]
        duration: f32,
        #[serde(rename = "ashfoxLoop")]
        mode: ClipMode,
        #[serde(rename = "ashfoxPurpose")]
        purpose: Option<MotionPurpose>,
        #[serde(rename = "ashfoxCues", default)]
        cues: Vec<CueRecord>,
        #[serde(rename = "ashfoxTravel")]
        travel: Option<Arc<TravelCurve>>,
    }

    fn bind(
        loader: &Loader,
        context: &mut LoadContext,
        contract: &str,
        world: &mut World,
    ) -> Result<Binding, AnimationError> {
        let mut nodes =
            world.query::<(Entity, &GltfExtras, Option<&AnimationTargetId>, &Transform)>();
        let mut sockets = AshfoxSocketMap::new();
        let mut joints = Vec::new();
        let mut targets = HashMap::new();

        let mut patches = Vec::new();
        let mut pose = pose::RigPose::default();
        let mut requires_support = false;
        for (entity, extras, target, rest) in nodes.iter(world) {
            let invalid = |e| AnimationError::Binding(format!("node {entity} extras: {e}"));
            let node: serde_json::Value = serde_json::from_str(&extras.value).map_err(invalid)?;
            let data = &node["ashfox"];
            requires_support |= data["weapon"]["hands"] == 2;
            if data["hook"]["kind"] == "anchor" {
                pose.socket(&data["hook"])?;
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
                let joint = serde_json::from_value(data.clone()).map_err(invalid)?;
                pose.bone(&joint, target_id, *rest, data)?;
                joint
            } else if let Some(raw) = node.get("ashfoxPatch") {
                let choice: PaintChoice = serde_json::from_value(raw.clone()).map_err(invalid)?;
                patches.push((target_id, entity, choice.mask));
                continue;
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
        pose.validate_support(requires_support)?;
        sockets.pose = Arc::new(pose);
        let mut schema = SkeletonSchema::new(joints)?;
        let mut paint_masks = std::collections::BTreeMap::new();
        for (target, entity, bits) in patches {
            let joint = world
                .get::<ChildOf>(entity)
                .and_then(|p| world.get::<AnimationTargetId>(p.parent()))
                .and_then(|parent| targets.get(parent))
                .ok_or_else(|| AnimationError::Binding(format!("Unbound expression at {entity}")))?
                .clone();
            *paint_masks.entry(joint.clone()).or_insert(0) |= bits;
            if targets.insert(target, joint).is_some() {
                return Err(AnimationError::Binding(format!(
                    "Ambiguous expression at {entity}"
                )));
            }
        }
        schema.paint_masks = paint_masks.into_iter().collect();
        let mut clips = Vec::new();
        for (index, (name, raw, curves)) in loader.clips.iter().enumerate() {
            let error = |detail: &str| {
                AnimationError::Binding(format!("animation {index} '{name}': {detail}"))
            };
            let handle = context.get_label_handle(GltfAssetLabel::Animation(index).to_string());
            let extras: ClipExtras =
                serde_json::from_str(raw).map_err(|e| error(&e.to_string()))?;
            let mut target_joints = Vec::with_capacity(curves.len());
            for target in curves {
                let id = targets
                    .get(target)
                    .ok_or_else(|| error(&format!("unbound target {target:?}")))?;
                if !target_joints.contains(id) {
                    target_joints.push(id.clone());
                }
            }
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
                mode: extras.mode,
                purpose: extras.purpose,
                cues: extras.cues,
                travel: extras.travel,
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
        Ok(Binding(
            Arc::new(Rig {
                key,
                schema,
                clips,
                tracks: Arc::new(loader.tracks.clone()),
            }),
            sockets,
        ))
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
        // Assign one exclusion bit to each mask. Clips only bind to declared members.
        if schema.masks.len() > u64::BITS as usize {
            return Err(AnimationError::Binding("Too many mask groups".into()));
        }
        for (i, (mask, members)) in schema.masks.iter().enumerate() {
            for joint in schema.joints() {
                if mask.ordered || !members.contains(&joint.binding.id) {
                    graph.add_target_to_mask_group(joint.target_id, i as u32);
                }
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
                let mask = if layer == ActorLayer::FULL {
                    0
                } else {
                    1u64 << (layer.0 - 1)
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
        self.motion = Some(self.motion.map_or(step, |prev| prev.compose(step)));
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
        if self != Self::Loop || duration == 0. {
            return Ok((0, seconds.min(duration)));
        }
        let cycles = (seconds / duration).floor();
        if cycles >= u64::MAX as f32 {
            return Err(AnimationError::InvalidDuration {
                value: seconds,
                layer,
            });
        }
        Ok((cycles as u64, seconds % duration))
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

#[derive(Clone, Debug)]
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
            seeked: false,
            selection: None,
            outgoing_selection: None,
            clip_name: None,
            active_node: None,
            slot_index: 0,
            outgoing_name: None,
            outgoing_node: None,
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
        self.selection = None;
        self.outgoing_selection = None;
        self.clip_name = None;
        self.outgoing_name = None;
        self.cursor.interrupt();
        self.cursor.travel = None;
        self.cursor.time = 0.0;
        self.cursor.duration = 0.0;
        self.cursor.cycle = 0;
        self.cursor.mode = ClipMode::Once;
        self.cursor.time_scale = 1.0;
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

    fn narrowed(&self) -> bool {
        self.selection.is_some() || self.outgoing_selection.is_some()
    }

    fn apply_player_state(&self, player: &mut AnimationPlayer, scale: f32) {
        let (incoming, outgoing) = self.contributions();
        let scale = if self.narrowed() { 0. } else { scale };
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
    paint: Option<Box<PaintPlayback>>,
    generation: u64,
    graph_key: GraphCacheKey,
    lifecycle: ActorLifecycleState,
    layers: Vec<LayerSlot>,
    starts: Vec<LayerStart>,
    full: LayerSlot,
    delta: Option<LocalTravel>,
    observed: Vec<AshfoxAnimationCue>,
    /// Live pose inputs for this instance.
    pub controls: PoseControls,
    saved: Vec<(Entity, Transform)>,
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
            starts: vec![LayerStart::default(); graph_key.masks.len()],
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
            saved: Vec::new(),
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
        for slot in self.layers.iter().chain([&self.full]) {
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
            .layers
            .iter()
            .chain([&self.full])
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

        if opts.extract_travel && meta.travel.is_none() {
            return Err(AnimationError::Binding(
                "Extraction requires an authored travel curve".into(),
            ));
        }
        if layer == ActorLayer::FULL {
            if self.full.owns_full_body() && opts.priority < self.priority {
                return Ok(());
            }
            self.priority = opts.priority;
            self.allow.clone_from(&opts.allow);
        }
        if layer == ActorLayer::FULL || self.slot(layer).cursor.travel.is_some() {
            self.delta = None;
        }
        if layer == ActorLayer::FULL && self.slot(layer).active_node.is_some() {
            self.controls.clear_overlays();
        }
        let mode = opts.clip_mode(meta.mode);
        let looping = mode == ClipMode::Loop;
        let purpose = opts.purpose.or(meta.purpose);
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
        let stride = |p| {
            matches!(
                p,
                Some(MotionPurpose::Stride | MotionPurpose::SymmetricStride)
            )
        };
        let should_phase_match = opts.phase_match
            && slot.active_node.is_some()
            && slot.cursor.mode == ClipMode::Loop
            && looping
            && slot.cursor.duration > 0.0
            && meta.duration > 0.0
            && !slot.stop_when_weight_zero
            && stride(slot.purpose)
            && stride(purpose);
        let (cycle, next_time) = if let Some(time) = offset {
            mode.offset(time, meta.duration, layer)?
        } else if should_phase_match {
            (
                0,
                (slot.cursor.time / f64::from(slot.cursor.duration) * f64::from(meta.duration))
                    as f32,
            )
        } else {
            (0, 0.0)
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

        slot.cursor.interrupt();
        slot.seeked = false;
        slot.slot_index = next_slot_index;
        slot.active_node = Some(node);
        slot.clip_name = Some(clip_name.to_owned());
        slot.cursor.cues = meta.cues.clone();
        slot.cursor.travel = meta.travel.clone().filter(|_| opts.extract_travel);
        slot.cursor.individual = opts.mask.is_some() || opts.allow.grip;
        slot.cursor.paint_mask = graph.schema.paint_mask(layer, opts.mask.as_deref());
        slot.outgoing_selection = slot.outgoing_node.and(slot.selection.take());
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
        if layer == ActorLayer::FULL || self.slot(layer).cursor.travel.is_some() {
            self.delta = None;
        }
        if layer == ActorLayer::FULL {
            self.controls.clear_overlays();
        }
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
        let slot = self.slot_mut(layer);
        if !seconds.is_finite() || seconds < 0. {
            return Err(AnimationError::InvalidDuration {
                value: seconds,
                layer,
            });
        }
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
        if layer == ActorLayer::FULL || self.slot(layer).cursor.travel.is_some() {
            self.delta = None;
        }
        self.sync_player_weights(player);
        Ok(())
    }

    fn has_seek(&self) -> bool {
        self.full.seeked || self.layers.iter().any(|slot| slot.seeked)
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
                if let Some(i) = c.pending.iter().position(|e| {
                    e.generation == generation
                        && e.event_id == open.event_id
                        && e.cue.cycle == open.cue.cycle
                }) {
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
        for slot in &mut self.layers {
            slot.clear(player);
        }
        self.full.clear(player);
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
        if !transition_duration.is_finite() || transition_duration < 0.0 {
            return Err(AnimationError::InvalidDuration {
                value: transition_duration,
                layer: ActorLayer::FULL,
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
        for slot in self.layers.iter_mut().chain([&mut self.full]) {
            slot.seeked = false;
            slot.cursor.flush(entity, out);
        }
        if !dt.is_finite()
            || dt <= 0.0
            || matches!(
                self.lifecycle,
                ActorLifecycleState::Dead | ActorLifecycleState::Disposed
            )
        {
            return;
        }
        let Some(full) = self.full.cursor.next(dt) else {
            return;
        };
        if self.layers.iter().any(|s| s.cursor.next(dt).is_none()) {
            return;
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
            self.starts[i] = slot.cursor.start();
            let next = slot.cursor.next(dt).unwrap();
            slot.advance_fade(dt, player);
            let active = !owns && !slot.stop_when_weight_zero;
            let start = self.starts[i];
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
                    out[begin..].partition_point(|c| self.starts[c.layer.0 - 1].time(c) <= t);
                out.insert(begin + index, cue);
            }
        }
        if let Some(d) = delta {
            self.delta = Some(self.delta.map_or(d, |prior| prior.compose(d)));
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
        // Snap only the seam, within one representable f32 simulation step at the endpoint.
        let cycles = total / d;
        let boundary = cycles.round();
        let total = if boundary > 0. && (cycles - boundary).abs() <= f64::from(f32::EPSILON) {
            boundary * d
        } else {
            total
        };
        if self.mode != ClipMode::Loop {
            return Some((0, self.snap(total.min(d))));
        }
        let wraps = (total / d).floor() as u64;
        if wraps > MAX_LOOP_WRAPS {
            return None;
        }
        Some((
            self.cycle.checked_add(wraps)?,
            self.snap((total - wraps as f64 * d).clamp(0., d)),
        ))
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
                self.delta = Some(self.delta.map_or(delta, |prior| prior.compose(delta)));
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
    pose: Arc<pose::RigPose>,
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
pub struct FixedActor {
    sampled: Option<AnimationNodeIndex>,
    originals: Vec<(Entity, Transform)>,
}

// Bevy only writes channels present in a clip. Release the previous clip's targets
// before sampling a sparse successor, even if the next action starts immediately.
fn release_fixed_pose(
    mut actors: Query<(
        Entity,
        &AshfoxAnimationActor,
        &AnimationGraphHandle,
        &mut FixedActor,
    )>,
    mut targets: Query<(
        Entity,
        &bevy::animation::AnimatedBy,
        &AnimationTargetId,
        &mut Transform,
    )>,
    graphs: Res<Assets<AnimationGraph>>,
    clips: Res<Assets<AnimationClip>>,
    mut entering: bevy::ecs::system::Local<HashMap<Entity, AssetId<AnimationClip>>>,
) {
    use bevy::animation::graph::AnimationNodeType;
    use bevy::ecs::change_detection::DetectChangesMut;
    for (id, actor, graph, mut fixed) in &mut actors {
        let node = actor.full.active_node;
        if fixed.sampled == node {
            continue;
        }
        for (target, original) in fixed.originals.drain(..) {
            if let Ok((_, owner, _, mut local)) = targets.get_mut(target)
                && owner.0 == id
            {
                local.set_if_neq(original);
            }
        }
        fixed.sampled = node;
        if let Some(index) = node
            && let Some(node) = graphs.get(graph).and_then(|g| g.get(index))
            && let AnimationNodeType::Clip(clip) = &node.node_type
        {
            entering.insert(id, clip.id());
        }
    }
    if entering.is_empty() {
        return;
    }
    for (id, owner, target, local) in &targets {
        if let Some(clip) = entering.get(&owner.0).and_then(|handle| clips.get(*handle))
            && clip.curves().contains_key(target)
            && let Ok((_, _, _, mut fixed)) = actors.get_mut(owner.0)
        {
            fixed.originals.push((id, *local));
        }
    }
    entering.clear();
}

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

// Full-scene propagation belongs to PostUpdate. Resolve only gameplay frames
// during catch-up, including equipment attached below another animated root.
fn fixed_frames(
    roots: Query<(Entity, Option<&AshfoxSocketMap>), bevy::ecs::query::With<FixedActor>>,
    helper: bevy::transform::helper::TransformHelper,
    mut globals: Query<&mut GlobalTransform>,
) {
    use bevy::ecs::change_detection::DetectChangesMut;
    let mut sample = |id| {
        if let Ok(frame) = helper.compute_global_transform(id)
            && let Ok(mut current) = globals.get_mut(id)
        {
            current.set_if_neq(frame);
        }
    };
    for (id, map) in &roots {
        sample(id);
        if let Some(map) = map {
            for &node in map.joints.values().chain(map.sockets.values()) {
                sample(node);
            }
        }
    }
}

/// Register the fixed pose and dispatch sets on a gameplay app with TransformPlugin.
pub fn install_fixed(app: &mut App) {
    use bevy::app::FixedUpdate;
    app.add_systems(
        FixedUpdate,
        (
            pose::restore,
            release_fixed_pose,
            bevy::animation::animate_targets,
            pose::compose_masks,
            pose::overlays,
            pose::grips,
            fixed_frames,
        )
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
                let Some(i) = actor.observed.iter().position(|e| {
                    e.generation == cue.generation
                        && e.cue.cycle == cue.cue.cycle
                        && e.event_id == cue.event_id
                }) else {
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
                pose::restore.before(bevy::app::AnimationSystems),
            )
            .add_systems(
                PostUpdate,
                (pose::compose_masks, pose::overlays, pose::grips)
                    .chain()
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
