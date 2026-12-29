use crate::{CueAuthority, LiveChannels, TravelCurve, evaluation};
use bevy::animation::AnimationTargetId;
use bevy::platform::collections::HashSet;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use thiserror::Error;

/// Dense identifier resolved by the immutable skeleton schema.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ActorLayer(pub(crate) usize);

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
    pub(crate) weight: u32,
    #[serde(skip)]
    pub(crate) ordered: bool,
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

impl MotionPurpose {
    pub(crate) fn is_stride(self) -> bool {
        matches!(self, Self::Stride | Self::SymmetricStride)
    }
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
    pub(crate) paint_masks: Arc<[(String, u32)]>,
    pub(crate) masks: Vec<(PoseMask, HashSet<String>)>,
    pub(crate) joints: Vec<JointDef>,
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

    pub(crate) fn layers(&self) -> impl Iterator<Item = ActorLayer> + use<> {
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

    pub(crate) fn validate_clip_targets(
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

    pub(crate) fn paint_mask(&self, layer: ActorLayer, explicit: Option<&[String]>) -> u32 {
        self.paint_masks
            .iter()
            .filter(|(joint, _)| self.selected(layer, explicit, joint))
            .fold(0, |mask, (_, bits)| mask | bits)
    }

    // The loader maps expression curves to their owning joints alongside pose curves.
    pub(crate) fn automatic_layer(&self, targets: &[String]) -> Option<ActorLayer> {
        self.layers().find(|&layer| {
            let members = self.role_mask(layer);
            targets.iter().all(|joint| members.contains(joint))
        })
    }

    pub(crate) fn applies_to_layer(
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
    /// Archetype graph key is not registered in [`crate::AshfoxGraphCache`].
    #[error("unknown animation graph key '{archetype}' / '{clip_set}'")]
    UnknownArchetype {
        /// Archetype key.
        archetype: String,
        /// Clip set identifier.
        clip_set: String,
    },
    /// Requested socket ID is absent from the host's [`crate::AshfoxSocketMap`].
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

impl ClipMode {
    pub(crate) fn offset(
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

/// Clip registration metadata bound into a shared [`bevy::animation::graph::AnimationGraph`].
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
    pub cues: Vec<crate::CueRecord>,
    /// Compiled root trajectory in local metres.
    pub travel: Option<Arc<TravelCurve>>,
    /// Shared channels in skeleton order.
    pub tracks: Arc<[evaluation::Track]>,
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

impl PlayOptions {
    pub(crate) fn valid_offset(&self, phase: f32) -> bool {
        phase.is_finite() && phase >= 0. && self.time_scale.is_finite() && self.time_scale > 0.
    }

    pub(crate) fn clip_mode(&self, authored: ClipMode) -> ClipMode {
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

pub(crate) fn select_travel(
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

pub(crate) fn check_non_negative(value: f32, layer: ActorLayer) -> Result<(), AnimationError> {
    if !value.is_finite() || value < 0.0 {
        return Err(AnimationError::InvalidDuration { value, layer });
    }
    Ok(())
}

pub(crate) fn check_weight(value: f32, layer: ActorLayer) -> Result<(), AnimationError> {
    if !(0.0..=1.0).contains(&value) {
        return Err(AnimationError::InvalidWeight { value, layer });
    }
    Ok(())
}
