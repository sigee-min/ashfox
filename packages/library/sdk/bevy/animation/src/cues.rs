use crate::{ActorLayer, AshfoxAnimationActor, AshfoxSocketMap};
use bevy::ecs::query::QueryState;
use bevy::prelude::{
    ChildOf, Commands, Entity, EntityEvent, GlobalTransform, Resource, Transform, Vec3, World,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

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

/// The meaning of the event, independent of its delivery resource.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueSemantic {
    /// Generic host-defined event.
    Event,
    /// A scheduled limb touchdown.
    Footstep,
    /// A collision or strike.
    Impact,
    /// An authored hit pause.
    Hitstop,
    /// A damaging interval.
    HitWindow,
    /// Support hand engagement.
    GripWindow,
    /// An interruptible interval.
    CancelWindow,
    /// An invulnerability interval.
    IFrame,
    /// A visual effect.
    VfxTrigger,
    /// An audio resource.
    SoundCue,
    /// A projectile may be released.
    ProjectileRelease,
    /// A round may be inserted.
    ReloadInsert,
}

/// Values allowed in an authored payload.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CueValue {
    /// A text value.
    Text(String),
    /// A finite number.
    Number(f64),
    /// A boolean.
    Flag(bool),
}

/// Scalar fields supplied by the author.
pub type CuePayload = std::collections::BTreeMap<String, CueValue>;

/// One normalized boundary in animation extras.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CueRecord {
    /// Clip-local occurrence identity. Both ends of a window share this ID.
    pub event_id: String,
    /// Normalized clip position, including the exact endpoint.
    pub phase: f64,
    /// Boundary kind.
    pub edge: CueEdge,
    /// Delivery category.
    pub kind: CueKind,
    /// Resource name or authored channel.
    pub name: String,
    /// Gameplay meaning.
    pub semantic: CueSemantic,
    /// Foot identity from the contact schedule.
    pub foot: Option<String>,
    /// Optional actor-local anchor, socket or joint.
    pub anchor: Option<String>,
    /// Host data.
    #[serde(default)]
    pub payload: CuePayload,
}

/// The clip-local part of a delivery identity.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct CuePosition {
    /// Canonical clip identity, shared between its action aliases.
    pub clip: Arc<str>,
    /// Zero-based cycle of this play.
    pub cycle: u64,
    /// Delivered edge.
    pub edge: CueEdge,
}

/// The order at a tied phase is close, open, point.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueEdge {
    /// Exclusive end of a window.
    Close,
    /// Inclusive start of a window.
    Open,
    /// Instantaneous occurrence.
    Point,
}

/// Why a window changed outside normal forward playback.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CueReason {
    /// Seek, phase transfer or regained authority.
    Seek,
    /// Stop, replacement or loss of authority.
    Interrupt,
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
    pub(crate) fn same_window(&self, generation: u64, cycle: u64, event_id: &str) -> bool {
        self.generation == generation && self.cue.cycle == cycle && self.event_id == event_id
    }
}

impl std::ops::Deref for AshfoxAnimationCue {
    type Target = CueRecord;
    fn deref(&self) -> &CueRecord {
        &self.record
    }
}

/// Pose-dependent cues waiting for transform propagation.
#[derive(Resource, Default)]
pub struct PendingCues(pub(crate) Vec<AshfoxAnimationCue>);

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

    pub(crate) fn clear_actor(&mut self, entity: Entity) {
        self.0
            .retain(|cue| cue.target.is_some() || cue.instance != entity);
    }
}

/// One delivery from an ordered, immutable list of clip boundaries.
pub(crate) struct Crossing {
    pub(crate) index: usize,
    pub(crate) cycle: u64,
    pub(crate) edge: CueEdge,
    pub(crate) reason: Option<CueReason>,
}

type Position = (u64, f64);

fn active(cues: &[Arc<CueRecord>], index: usize, at: Option<Position>) -> bool {
    let cue = &cues[index];
    at.is_some_and(|(_, phase)| {
        cue.phase <= phase
            && !cues[index + 1..]
                .iter()
                .take_while(|c| c.phase <= phase)
                .any(|c| c.edge == CueEdge::Close && c.event_id == cue.event_id)
    })
}

/// Cross (old, new] in forward order, including zero on entry. None means inactive.
/// Seeking changes only window ownership, even across cycles.
pub(crate) fn crossings(
    cues: &[Arc<CueRecord>],
    from: Option<Position>,
    to: Option<Position>,
    seek: bool,
    mut emit: impl FnMut(Crossing),
) {
    if cues.is_empty() || from == to {
        return;
    }
    if let Some((last, end)) = to
        && !seek
    {
        let (first, start) = from.unwrap_or((0, -1.0));
        assert!(
            (first, start) <= (last, end),
            "Reverse playback is unsupported"
        );
        for cycle in first..=last {
            for (index, cue) in cues.iter().enumerate() {
                if cycle == first && cue.phase <= start {
                    continue;
                }
                if cycle == last && cue.phase > end {
                    break;
                }
                emit(Crossing {
                    index,
                    cycle,
                    edge: cue.edge,
                    reason: None,
                });
            }
        }
        return;
    }
    let same_cycle = from.map(|p| p.0) == to.map(|p| p.0);
    let reason = Some(if to.is_some() {
        CueReason::Seek
    } else {
        CueReason::Interrupt
    });
    for (at, edge, owned, other) in [
        (from, CueEdge::Close, from, to),
        (to, CueEdge::Open, to, from),
    ] {
        if let Some((cycle, _)) = at {
            for (index, cue) in cues.iter().enumerate() {
                if cue.edge == CueEdge::Open
                    && active(cues, index, owned)
                    && (!same_cycle || !active(cues, index, other))
                {
                    emit(Crossing {
                        index,
                        cycle,
                        edge,
                        reason,
                    });
                }
            }
        }
    }
}

pub(crate) fn interrupted(mut cue: AshfoxAnimationCue, entity: Entity) -> AshfoxAnimationCue {
    cue.instance = entity;
    cue.cue.edge = CueEdge::Close;
    cue.reason = Some(CueReason::Interrupt);
    cue
}

fn pose_cue(world: &World, cue: &mut AshfoxAnimationCue) {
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

pub(crate) fn dispatch_cues(
    world: &mut World,
    actors: &mut QueryState<(Entity, &mut AshfoxAnimationActor)>,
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
        let slot = &actor.slots[cue.layer.0];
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

fn reconcile_callback(world: &mut World, id: Entity) {
    // A callback can replace the action after the clock crossed an entire window.
    while let Some(mut actor) = world.get_mut::<AshfoxAnimationActor>(id) {
        let Some(i) = actor.observed.iter().position(|e| {
            let slot = &actor.slots[e.layer.0];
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
