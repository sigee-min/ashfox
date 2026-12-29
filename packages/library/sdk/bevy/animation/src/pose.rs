//! Live operations run on the current Bevy sample, before global transforms propagate.
use super::*;
use bevy::math::Vec2;
use std::collections::{BTreeMap, BTreeSet};

/// Live controls a full-body action explicitly allows.
#[derive(Default, Clone, Debug)]
pub struct LiveChannels {
    /// Distributed look and aim.
    pub aim: bool,
    /// IDs of allowed sparse local reactions.
    pub reactions: BTreeSet<String>,
    /// Support arm IK.
    pub grip: bool,
}

/// One sparse local delta relative to a reference pose.
#[derive(Clone, Debug)]
pub struct Reaction {
    joint: String,
    reference: evaluation::Local,
    sample: evaluation::Local,
    /// Strength in [0,1]. Invalid weights disable the sample.
    pub weight: f32,
}

impl Reaction {
    /// Bind a sampled joint once, in local metres and radians.
    pub fn new(
        joint: impl Into<String>,
        reference: Transform,
        sample: Transform,
    ) -> Result<Self, AnimationError> {
        if !sample.translation.is_finite()
            || !reference.translation.is_finite()
            || !reference.rotation.is_normalized()
            || !sample.rotation.is_normalized()
        {
            return Err(AnimationError::Binding("Invalid reaction transform".into()));
        }
        let local = |t: Transform| evaluation::Local {
            translation: t.translation,
            rotation: t.rotation,
            ..Default::default()
        };
        Ok(Self {
            joint: joint.into(),
            reference: local(reference),
            sample: local(sample),
            weight: 1.,
        })
    }
}

/// Per-instance inputs. Set before animation sync, using the actor's current action.
#[derive(Default, Debug)]
pub struct PoseControls {
    /// Yaw, pitch in degrees.
    pub aim: Vec2,
    /// Independent look yaw, pitch in degrees.
    pub look: Vec2,
    /// Named sparse samples applied in ID order.
    pub reactions: BTreeMap<String, Vec<Reaction>>,
    /// Engage the support hand when its socket is free and the owning window permits.
    pub grip: bool,
}

impl PoseControls {
    pub(super) fn clear_overlays(&mut self) {
        self.aim = Vec2::ZERO;
        self.look = Vec2::ZERO;
        self.reactions.clear();
    }
}

impl AshfoxAnimationActor {
    fn allows(&self, channel: impl FnOnce(&LiveChannels) -> bool) -> bool {
        self.lifecycle == ActorLifecycleState::Alive
            && (!self.full.owns_full_body() || channel(&self.allow))
    }
    fn gripping(&self) -> bool {
        if !self.controls.grip || !self.allows(|l| l.grip) {
            return false;
        }
        let slot = if self.full.owns_full_body() {
            &self.full
        } else if let Some(slot) = self
            .layers
            .iter()
            .rev()
            .find(|s| s.active_node.is_some() && !s.stop_when_weight_zero)
        {
            slot
        } else {
            return true;
        };
        let mut gated = false;
        let mut open = 0;
        for cue in slot
            .cursor
            .cues
            .iter()
            .filter(|c| c.semantic == CueSemantic::GripWindow)
        {
            gated = true;
            if cue.phase <= slot.cursor.position().1 {
                open += if cue.edge == CueEdge::Open { 1 } else { -1 };
            }
        }
        !gated || open > 0
    }
}

pub(super) fn detach(
    removed: On<bevy::ecs::lifecycle::Remove<AshfoxSocketAttachment>>,
    items: Query<&AshfoxSocketAttachment>,
    mut actors: Query<(&mut AshfoxAnimationActor, &AshfoxSocketMap)>,
    mut commands: Commands,
) {
    if let Ok(item) = items.get(removed.entity)
        && let Ok((mut actor, map)) = actors.get_mut(item.host)
        && map.pose.sockets.contains_key(item.socket.as_str())
    {
        actor.controls.grip = false;
        actor.controls.reactions.remove("recoil");
    }
    commands.entity(removed.entity).try_remove::<ChildOf>();
}

impl AshfoxAnimationActor {
    /// Sample current slots without advancing cursors or delivering events.
    pub fn evaluate<'a>(
        &self,
        graph: &'a SharedActorGraph,
        player: &AnimationPlayer,
        grips: Vec<(usize, Vec3)>,
    ) -> evaluation::Result<evaluation::Pose<'a>> {
        let rig = &graph.pose;
        let mut controls = evaluation::Controls {
            grips,
            ..Default::default()
        };
        if self.allows(|l| l.aim) && self.controls.aim.is_finite() && self.controls.look.is_finite()
        {
            controls.aim = self.controls.aim;
            controls.look = self.controls.look;
        }
        for (key, samples) in &self.controls.reactions {
            if !self.allows(|l| l.reactions.contains(key)) {
                continue;
            }
            for r in samples {
                if let Some(&i) = rig.bindings.get(&r.joint)
                    && (0. ..=1.).contains(&r.weight)
                {
                    controls
                        .reactions
                        .push((i, r.reference, r.sample, r.weight))
                }
            }
        }
        let mut slots = Vec::new();
        for (index, slot) in self.layers.iter().chain([&self.full]).enumerate() {
            let mask = self.graph_key.masks.get(index);
            let (a, b) = slot.contributions();
            for (name, node, selection, weight) in [
                (
                    &slot.outgoing_name,
                    slot.outgoing_node,
                    &slot.outgoing_selection,
                    b,
                ),
                (&slot.clip_name, slot.active_node, &slot.selection, a),
            ] {
                let (Some(name), Some(node)) = (name, node) else {
                    continue;
                };
                let Some(active) = player.animation(node) else {
                    continue;
                };
                let weight = weight * self.mask_scale(slot.cursor.layer);
                if weight <= 0. {
                    continue;
                }
                let ids = selection.as_ref().or_else(|| mask.map(|m| &m.joints));
                let selected = ids.map(|ids| {
                    ids.iter()
                        .filter_map(|id| rig.bindings.get(id).copied())
                        .collect::<Vec<_>>()
                });
                let clip = rig.clip_index(name).ok_or("unbound action")?;
                slots.push((
                    clip,
                    active.seek_time(),
                    weight,
                    selected,
                    mask.is_some_and(|m| m.mode == PoseBlend::Additive),
                    mask.filter(|m| m.ordered).map_or(0, |_| index + 1),
                ));
            }
        }
        slots.sort_by_key(|s| s.5);
        let layers: Vec<_> = slots
            .iter()
            .map(
                |(clip, time, weight, selected, additive, group)| evaluation::Layer {
                    clip: *clip,
                    seconds: f64::from(*time),
                    looping: false,
                    weight: *weight,
                    selected: selected.as_deref(),
                    additive: *additive,
                    group: *group,
                },
            )
            .collect();
        evaluation::evaluate_layers(rig, &layers, &controls)
    }
}

type PoseActor = (
    Entity,
    &'static mut AshfoxAnimationActor,
    &'static AnimationPlayer,
    Option<&'static AshfoxSocketMap>,
    bevy::ecs::query::Has<FixedActor>,
);

pub(super) fn sample<const FIXED: bool>(
    cache: Res<AshfoxGraphCache>,
    mut actors: Query<PoseActor>,
    items: Query<(&AshfoxSocketAttachment, &AshfoxSocketMap, &ChildOf)>,
    targets: Query<(Entity, &bevy::animation::AnimatedBy, &AnimationTargetId)>,
    mut locals: Query<&mut Transform>,
) {
    use bevy::ecs::change_detection::DetectChangesMut;
    for (entity, mut actor, player, map, fixed) in &mut actors {
        if FIXED && !fixed {
            continue;
        }
        let Some(graph) = cache.get(&actor.graph_key) else {
            continue;
        };
        let rig = &graph.pose;
        let mut grips = vec![];
        if actor.gripping()
            && let Some(map) = map
        {
            for (item, weapon, parent) in &items {
                let main = item.socket.as_str();
                if item.host != entity || map.sockets.get(main) != Some(&parent.parent()) {
                    continue;
                }
                let Some(&i) = rig.sockets.get(main) else {
                    continue;
                };
                let Some(free) = rig.joints[i].data["hook"]["props"]["assist"].as_str() else {
                    continue;
                };
                if items
                    .iter()
                    .any(|(other, _, _)| other.host == entity && other.socket.as_str() == free)
                {
                    continue;
                }
                let Some(j) = weapon
                    .pose
                    .joints
                    .iter()
                    .position(|j| j.data["hook"]["props"]["role"] == "support")
                else {
                    continue;
                };
                if let Ok(pose) =
                    evaluation::evaluate_layers(&weapon.pose, &[], &Default::default())
                {
                    grips.push((
                        i,
                        item.local_transform
                            .transform_point(pose.world[j].w_axis.truncate()),
                    ));
                }
            }
        }
        let Ok(pose) = actor.evaluate(graph, player, grips) else {
            continue;
        };
        if FIXED {
            actor.frames.clear();
            if let Some(map) = map.filter(|m| std::sync::Arc::ptr_eq(&m.pose, rig)) {
                for (name, &id) in &map.sockets {
                    if let Some(&i) = rig.sockets.get(name) {
                        actor.frames.push((id, pose.world[i]))
                    }
                }
                for (name, &id) in &map.joints {
                    if let Some(&i) = rig.bindings.get(name) {
                        actor.frames.push((id, pose.world[i]))
                    }
                }
            }
        }
        let mut apply = |id, i: usize| {
            if let Ok(mut local) = locals.get_mut(id) {
                let t = pose.local[i];
                local.set_if_neq(Transform {
                    translation: t.translation,
                    rotation: t.rotation,
                    scale: t.scale,
                });
            }
        };
        if let Some(map) = map.filter(|m| !m.joints.is_empty()) {
            for (name, &id) in &map.joints {
                if let Some(&i) = rig.bindings.get(name) {
                    apply(id, i)
                }
            }
        } else {
            for (id, owner, target) in &targets {
                if owner.0 == entity
                    && let Some(i) = graph
                        .schema
                        .joints
                        .iter()
                        .position(|j| j.target_id == *target)
                {
                    apply(id, i)
                }
            }
        }
    }
}
