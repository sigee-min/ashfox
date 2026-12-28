//! Live operations run on the current Bevy sample, before global transforms propagate.
use super::*;
use bevy::math::{Affine3A, Quat, Vec2};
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
    shift: Vec3,
    rotation: Quat,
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
        let shift = sample.translation - reference.translation;
        if !shift.is_finite()
            || !reference.rotation.is_normalized()
            || !sample.rotation.is_normalized()
        {
            return Err(AnimationError::Binding("Invalid reaction transform".into()));
        }
        Ok(Self {
            joint: joint.into(),
            shift,
            rotation: reference.rotation.inverse() * sample.rotation,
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

#[derive(Default, Debug, Clone, Copy, Deserialize)]
#[serde(default)]
struct Limits {
    pitch: Option<[f32; 2]>,
    yaw: Option<[f32; 2]>,
    roll: Option<[f32; 2]>,
}
#[derive(Debug, Clone)]
struct Bone {
    target: AnimationTargetId,
    rest: Transform,
    limits: Limits,
    look: f32,
    #[cfg(feature = "client")]
    parent: Option<String>,
    weight: f32,
}
impl Bone {
    fn rotation_vector(&self, q: Quat) -> Vec3 {
        let local = self.rest.rotation.inverse() * q;
        (if local.w < 0. { -local } else { local }).to_scaled_axis()
    }

    fn accepts(&self, q: Quat) -> bool {
        let angles = self.rotation_vector(q);
        [self.limits.pitch, self.limits.yaw, self.limits.roll]
            .into_iter()
            .zip(angles.to_array())
            .all(|(bound, x)| {
                bound.is_none_or(|[lo, hi]| (lo - 1e-4..=hi + 1e-4).contains(&x.to_degrees()))
            })
    }
}

#[derive(Default, Debug, Clone, Deserialize)]
#[serde(default)]
struct Grip {
    root: String,
    bend: String,
    end: String,
    assist: Option<String>,
}

#[derive(Default, Debug, Clone)]
pub(super) struct RigPose {
    bones: HashMap<String, Bone>,
    grips: HashMap<String, Grip>,
    support: Option<String>,
    total: f32,
    look: f32,
}

#[cfg(feature = "client")]
impl RigPose {
    pub(super) fn socket(&mut self, hook: &serde_json::Value) -> Result<(), AnimationError> {
        if hook["schema"] != "rig.socket" {
            return Ok(());
        }
        let id = hook["id"].as_str().unwrap_or_default();
        match hook["props"]["role"].as_str() {
            Some("grip") => {
                self.grips.insert(
                    id.into(),
                    serde_json::from_value(hook["props"].clone())
                        .map_err(|e| AnimationError::Binding(e.to_string()))?,
                );
            }
            Some("support") if self.support.is_some() => {
                return Err(AnimationError::Binding("Multiple support anchors".into()));
            }
            Some("support") => self.support = Some(id.into()),
            _ => {}
        }
        Ok(())
    }
    pub(super) fn validate_support(&self, required: bool) -> Result<(), AnimationError> {
        let mut used = HashSet::new();
        for (id, grip) in &self.grips {
            let Some(assist) = &grip.assist else { continue };
            let Some(free) = self.grips.get(assist) else {
                return Err(AnimationError::Binding("Missing assisting grip".into()));
            };
            if assist == id
                || !used.insert(&free.root)
                || !self.bones.contains_key(&free.root)
                || self.bones.get(&free.bend).and_then(|b| b.parent.as_ref()) != Some(&free.root)
                || self.bones.get(&free.end).and_then(|b| b.parent.as_ref()) != Some(&free.bend)
            {
                return Err(AnimationError::Binding(
                    "Invalid or ambiguous assisting grip".into(),
                ));
            }
        }
        if required && self.support.is_none() {
            return Err(AnimationError::Binding(
                "Missing required support anchor".into(),
            ));
        }
        Ok(())
    }
    pub(super) fn bone(
        &mut self,
        j: &JointBinding,
        target: AnimationTargetId,
        rest: Transform,
        data: &serde_json::Value,
    ) -> Result<(), AnimationError> {
        let limits: Limits = if let Some(raw) = data.get("limits") {
            serde_json::from_value(raw.clone())
                .map_err(|e| AnimationError::Binding(e.to_string()))?
        } else {
            Limits::default()
        };
        let weight = data["aimWeight"].as_f64().unwrap_or_default() as f32;
        let look = data["lookWeight"].as_f64().unwrap_or_default() as f32;
        for key in ["aimWeight", "lookWeight"] {
            if let Some(value) = data.get(key)
                && (!value.as_f64().is_some_and(|w| w > 0. && w <= 1.)
                    || ![limits.pitch, limits.yaw].iter().all(|b| {
                        b.is_some_and(|[lo, hi]| {
                            (-180.0..=0.).contains(&lo) && (0.0..=180.).contains(&hi)
                        })
                    }))
            {
                return Err(AnimationError::Binding(format!(
                    "Invalid aim limits on {}",
                    j.id
                )));
            }
        }
        let bone = Bone {
            target,
            rest,
            limits,
            look,
            parent: j.parent_id.clone(),
            weight,
        };
        self.total += weight;
        self.look += look;
        self.bones.insert(j.id.clone(), bone);
        Ok(())
    }
}

type Locals<'w, 's> = Query<'w, 's, (&'static mut Transform, Option<&'static ChildOf>)>;

/// Only restore transforms modified by the last live pass. Sparse clips do not write every joint.
pub(super) fn restore(mut actors: Query<&mut AshfoxAnimationActor>, mut locals: Locals) {
    for mut actor in &mut actors {
        if actor.saved.is_empty() {
            continue;
        }
        for (id, t) in actor.saved.drain(..).rev() {
            if let Ok((mut current, _)) = locals.get_mut(id) {
                *current = t;
            }
        }
    }
}

fn aim(b: &Bone, rig: &RigPose, c: &PoseControls, q: Quat) -> Quat {
    let v = b.rotation_vector(q);
    let aim = if b.weight > 0. {
        c.aim * (b.weight / rig.total)
    } else {
        Vec2::ZERO
    };
    let look = if b.look > 0. {
        c.look * (b.look / rig.look)
    } else {
        Vec2::ZERO
    };
    let axis = |x: f32, a: f32, l: f32, [lo, hi]: [f32; 2]| {
        ((x.to_degrees() + a).clamp(lo, hi) + l)
            .clamp(lo, hi)
            .to_radians()
    };
    let mut xy = Vec2::new(
        axis(v.x, aim.y, look.y, b.limits.pitch.unwrap()),
        axis(v.y, aim.x, look.x, b.limits.yaw.unwrap()),
    );
    let radius = ((std::f32::consts::PI - 1e-6).powi(2) - v.z * v.z)
        .max(0.)
        .sqrt();
    xy = xy.clamp_length_max(radius);
    b.rest.rotation * Quat::from_scaled_axis(xy.extend(v.z))
}

impl AshfoxAnimationActor {
    fn allows(&self, channel: impl FnOnce(&LiveChannels) -> bool) -> bool {
        self.lifecycle == ActorLifecycleState::Alive
            && (!self.full.cursor.owns_cues || channel(&self.allow))
    }
    fn gripping(&self) -> bool {
        if !self.controls.grip || !self.allows(|l| l.grip) {
            return false;
        }
        let slot = if self.full.cursor.owns_cues {
            &self.full
        } else {
            self.layers
                .iter()
                .rev()
                .find(|s| s.cursor.owns_cues)
                .unwrap_or(&self.full)
        };
        if !slot.cursor.owns_cues {
            return true;
        }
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

// Native blends normalize contributors per property. Overlapping overrides and additive
// samples instead compose in the compiled order, against the same original bind.
fn sample_local(
    samples: [Option<(&AnimationClip, f32, f32)>; 2],
    target: AnimationTargetId,
    reference: Transform,
    mut pose: Transform,
) -> Option<Transform> {
    use bevy::animation::{animated_field, animation_curves::AnimatableProperty};
    let scale = animated_field!(Transform::scale);
    let mut rotation: Option<(Quat, f32)> = None;
    let mut sampled = false;
    for (clip, time, weight) in samples.into_iter().flatten() {
        let Some(curves) = clip.curves_for_target(target) else {
            continue;
        };
        for curve in curves {
            let value = curve.0.sample_clamped(time);
            if let Some(q) = value.downcast_ref::<Quat>() {
                rotation = Some(match rotation {
                    None => (*q, weight),
                    Some((prior, w)) => (prior.slerp(*q, weight / (w + weight)), w + weight),
                });
            } else if let Some(v) = value.downcast_ref::<Vec3>() {
                if curve.0.evaluator_id() == scale.evaluator_id() {
                    pose.scale += (*v - reference.scale) * weight;
                } else {
                    pose.translation += (*v - reference.translation) * weight;
                }
            }
            sampled = true;
        }
    }
    if let Some((rotation, weight)) = rotation {
        let delta = reference.rotation.inverse() * rotation;
        pose.rotation = (pose.rotation * Quat::IDENTITY.slerp(delta, weight)).normalize();
    }
    sampled.then_some(pose)
}

pub(super) fn compose_masks(
    mut actors: Query<(
        &mut AshfoxAnimationActor,
        &AshfoxSocketMap,
        &AnimationGraphHandle,
        &AnimationPlayer,
    )>,
    graphs: Res<Assets<AnimationGraph>>,
    clips: Res<Assets<AnimationClip>>,
    mut locals: Locals,
) {
    use bevy::animation::graph::AnimationNodeType;
    for (mut actor, map, handle, player) in &mut actors {
        let Some(graph) = graphs.get(handle) else {
            continue;
        };
        let remaining = 1. - actor.full_override();
        let AshfoxAnimationActor {
            layers,
            full,
            graph_key,
            saved,
            ..
        } = &mut *actor;
        for (i, slot) in layers.iter().chain([&*full]).enumerate() {
            let mask = graph_key.masks.get(i);
            if slot.active_node.is_none() || !(slot.narrowed() || mask.is_some_and(|m| m.ordered)) {
                continue;
            }
            let scale = mask.map_or(1., |m| f32::from_bits(m.weight) * remaining);
            let sample = |idx: Option<AnimationNodeIndex>, weight: f32| {
                if weight * scale <= 0. {
                    return None;
                }
                let index = idx?;
                let AnimationNodeType::Clip(h) = &graph.get(index)?.node_type else {
                    return None;
                };
                let anim = player.animation(index)?;
                Some((clips.get(h)?, anim.seek_time(), weight * scale))
            };
            let (incoming, outgoing) = slot.contributions();
            let samples = [
                sample(slot.active_node, incoming),
                sample(slot.outgoing_node, outgoing),
            ];
            if samples.iter().all(Option::is_none) {
                continue;
            }
            let compose = |joint: &String| {
                let [mut a, mut b] = samples;
                if slot.selection.as_ref().is_some_and(|m| !m.contains(joint)) {
                    a = None;
                }
                if slot
                    .outgoing_selection
                    .as_ref()
                    .is_some_and(|m| !m.contains(joint))
                {
                    b = None;
                }
                let samples = [a, b];
                let Some(&entity) = map.joints.get(joint) else {
                    return;
                };
                let Some(bone) = map.pose.bones.get(joint) else {
                    return;
                };
                let Ok((mut t, _)) = locals.get_mut(entity) else {
                    return;
                };
                let reference = if mask.is_some_and(|m| m.mode == PoseBlend::Additive) {
                    bone.rest
                } else {
                    *t
                };
                if let Some(pose) = sample_local(samples, bone.target, reference, *t) {
                    saved.push((entity, *t));
                    *t = pose;
                }
            };
            if let Some(mask) = mask {
                mask.joints.iter().for_each(compose);
            } else {
                map.pose.bones.keys().for_each(compose);
            }
        }
    }
}

pub(super) fn overlays(
    mut actors: Query<(&mut AshfoxAnimationActor, &AshfoxSocketMap)>,
    mut locals: Locals,
) {
    for (mut actor, map) in &mut actors {
        if actor.lifecycle != ActorLifecycleState::Alive {
            continue;
        }
        let aiming = actor.allows(|l| l.aim);
        let owned = actor.full.cursor.owns_cues;
        let AshfoxAnimationActor {
            controls: c,
            saved,
            allow,
            ..
        } = &mut *actor;
        let rig = &map.pose;
        if aiming
            && c.aim.is_finite()
            && c.look.is_finite()
            && (c.aim != Vec2::ZERO || c.look != Vec2::ZERO)
        {
            for (joint, b) in &rig.bones {
                if b.weight <= 0. && b.look <= 0. {
                    continue;
                }
                let id = map.joints[joint];
                if let Ok((mut t, _)) = locals.get_mut(id) {
                    saved.push((id, *t));
                    t.rotation = aim(b, rig, c, t.rotation);
                }
            }
        }
        for (id, samples) in &c.reactions {
            if owned && !allow.reactions.contains(id) {
                continue;
            }
            for r in samples {
                if !(0.0..=1.).contains(&r.weight)
                    || r.weight == 0.
                    || !rig.bones.contains_key(&r.joint)
                {
                    continue;
                }
                let id = map.joints[&r.joint];
                if let Ok((mut t, _)) = locals.get_mut(id) {
                    saved.push((id, *t));
                    t.translation += r.shift * r.weight;
                    t.rotation =
                        (t.rotation * Quat::IDENTITY.slerp(r.rotation, r.weight)).normalize();
                }
            }
        }
    }
}

fn relative(locals: &Locals, mut id: Entity, root: Entity) -> Option<Affine3A> {
    let mut result = Affine3A::IDENTITY;
    while id != root {
        let (t, parent) = locals.get(id).ok()?;
        result = t.compute_affine() * result;
        id = parent?.parent();
    }
    Some(result)
}

fn pole(dir: Vec3, preferred: Vec3, fallback: Vec3) -> Vec3 {
    for p in [preferred, fallback, Vec3::NEG_Z, Vec3::X] {
        let perp = p - dir * p.dot(dir);
        if perp.length_squared() > 1e-8 {
            return perp.normalize();
        }
    }
    Vec3::ZERO
}

fn solve(
    [u, l, h]: [&Bone; 3],
    [upper, lower, hand]: [Transform; 3],
    target: Vec3,
    offset: Vec3,
) -> Option<[Quat; 2]> {
    if [upper, lower, hand].iter().any(|t| t.scale != Vec3::ONE)
        || !lower.translation.abs_diff_eq(l.rest.translation, 1e-5)
        || !hand.translation.abs_diff_eq(h.rest.translation, 1e-5)
    {
        return None;
    }
    let a = u.rest.rotation * l.rest.translation;
    let b = u.rest.rotation * l.rest.rotation * h.rest.translation;
    let bind = pole((a + b).normalize_or_zero(), a, u.rest.rotation * Vec3::Z);
    let q = upper.rotation * lower.rotation;
    let first = upper.rotation * lower.translation;
    let second = q * (hand.translation + hand.rotation * offset);
    let (x, y) = (first.length(), second.length());
    if x.min(y) < 1e-6 || !target.is_finite() {
        return None;
    }
    let delta = target - upper.translation;
    let dir = delta.try_normalize().unwrap_or(first / x);
    let d = delta.length().clamp((x - y).abs(), x + y).max(1e-7);
    let along = ((x * x + d * d - y * y) / (2. * d)).clamp(-x, x);
    let elbow = dir * along + pole(dir, bind, Vec3::NEG_Z) * (x * x - along * along).max(0.).sqrt();
    let uq =
        (Quat::from_rotation_arc(first / x, elbow.try_normalize()?) * upper.rotation).normalize();
    let lq = (uq.inverse()
        * Quat::from_rotation_arc(second / y, (dir * d - elbow).try_normalize()?)
        * q)
        .normalize();
    (u.accepts(uq) && l.accepts(lq)).then_some([uq, lq])
}

impl AshfoxSocketMap {
    fn grip(&self, support: &str, anchor: Entity, locals: &Locals) -> Option<[(Entity, Quat); 2]> {
        let rig = &self.pose;
        let free = rig.grips.get(support)?;
        let [upper, lower, hand] = [&free.root, &free.bend, &free.end];
        let [u, l, h] = [upper, lower, hand].map(|id| &rig.bones[id]);
        let [a, b, c] = [self.joints[upper], self.joints[lower], self.joints[hand]];
        let (shoulder, parent) = locals.get(a).ok()?;
        let target = relative(locals, anchor, parent?.parent())?.transform_point3(Vec3::ZERO);
        let offset = relative(locals, self.sockets[support], c)?.transform_point3(Vec3::ZERO);
        let [q, r] = solve(
            [u, l, h],
            [*shoulder, *locals.get(b).ok()?.0, *locals.get(c).ok()?.0],
            target,
            offset,
        )?;
        Some([(a, q), (b, r)])
    }
}

pub(super) fn grips(
    items: Query<(&AshfoxSocketAttachment, &AshfoxSocketMap, &ChildOf)>,
    children: Query<&bevy::ecs::hierarchy::Children>,
    attached: Query<(), bevy::ecs::query::With<AshfoxSocketAttachment>>,
    mut actors: Query<(&mut AshfoxAnimationActor, &AshfoxSocketMap)>,
    mut locals: Locals,
) {
    for (item, weapon, parent) in &items {
        let Some(anchor) = weapon
            .pose
            .support
            .as_ref()
            .and_then(|k| weapon.sockets.get(k))
        else {
            continue;
        };
        let Ok((mut actor, map)) = actors.get_mut(item.host) else {
            continue;
        };
        let main = item.socket.as_str();
        let Some(support) = map.pose.grips.get(main).and_then(|g| g.assist.as_ref()) else {
            continue;
        };
        if !actor.gripping()
            || map.sockets.get(main) != Some(&parent.parent())
            || children
                .get(map.sockets[support])
                .is_ok_and(|kids| kids.iter().any(|e| attached.contains(*e)))
        {
            continue;
        }
        if let Some(solution) = map.grip(support, *anchor, &locals) {
            for (id, q) in solution {
                if let Ok((mut t, _)) = locals.get_mut(id) {
                    actor.saved.push((id, *t));
                    t.rotation = q;
                }
            }
        }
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
        && map.pose.grips.contains_key(item.socket.as_str())
    {
        actor.controls.grip = false;
        actor.controls.reactions.remove("recoil");
    }
    commands.entity(removed.entity).try_remove::<ChildOf>();
}
