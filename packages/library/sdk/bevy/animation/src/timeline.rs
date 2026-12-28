use super::{ActorLayer, AshfoxAnimationCue, CueKind};
use ashfox_bevy_foundation::assets::game::{ModelStates, StateCueKind};
use bevy::ecs::system::SystemState;
use bevy::prelude::{Component, Entity, Quat, Transform, TransformHelper, Vec3, World};

#[derive(Component)]
struct StateRest(Transform);

/// Native rigid part binding on an ordinary model. Advance it with the host clock.
pub struct AshfoxStateBinding {
    root: Entity,
    table: Arc<ModelStates>,
    parts: Vec<(Entity, Transform)>,
    pose: usize,
    origin: Vec<f64>,
    displayed: Vec<f64>,
    elapsed: f64,
    duration: f64,
    generation: u64,
}

impl AshfoxStateBinding {
    /// Binding or rebinding restores the initial pose silently.
    pub fn bind(
        world: &mut World,
        root: Entity,
        table: Arc<ModelStates>,
        mut resolve: impl FnMut(&str) -> Option<Entity>,
    ) -> Option<Self> {
        if !table.valid() || table.parts.is_empty() || world.get_entity(root).is_err() {
            return None;
        }
        let mut parts = Vec::new();
        for p in &table.parts {
            let id = resolve(&p.joint)?;
            if id == root || parts.iter().any(|(bound, _)| *bound == id) {
                return None;
            }
            parts.push((id, *world.get::<Transform>(id)?));
        }
        let pose = table.poses.iter().position(|p| p.code == table.initial)?;
        for (id, rest) in &mut parts {
            *rest = world
                .entity_mut(*id)
                .entry::<StateRest>()
                .or_insert(StateRest(*rest))
                .get()
                .0;
        }
        let origin = table.poses[pose].values.clone();
        let mut binding = Self {
            root,
            table,
            parts,
            pose,
            displayed: origin.clone(),
            origin,
            elapsed: 0.,
            duration: 0.,
            generation: 0,
        };
        binding.apply(world);
        Some(binding)
    }
    /// Committed destination, independent of transient interpolation.
    pub fn code(&self) -> u8 {
        self.table.poses[self.pose].code
    }
    /// Restore an endpoint immediately without cues.
    pub fn seek(&mut self, world: &mut World, code: u8) -> bool {
        self.select(world, code, true)
    }
    /// Commit a legal change, emitting each authored root cue exactly once.
    pub fn change(&mut self, world: &mut World, code: u8) -> bool {
        self.select(world, code, false)
    }
    fn live(&self, world: &World) -> bool {
        world.get_entity(self.root).is_ok()
            && self
                .parts
                .iter()
                .all(|(id, _)| world.get::<Transform>(*id).is_some())
    }
    fn select(&mut self, world: &mut World, code: u8, seek: bool) -> bool {
        let Some(next) = self.table.poses.iter().position(|p| p.code == code) else {
            return false;
        };
        if (!seek && next == self.pose) || !self.live(world) {
            return false;
        }
        let from = self.code();
        let table = Arc::clone(&self.table);
        let edge = table
            .transitions
            .iter()
            .find(|e| !seek && e.from == from && e.to == code);
        self.origin.copy_from_slice(&self.displayed);
        self.pose = next;
        self.duration = edge.map_or(0., |e| e.duration);
        self.elapsed = 0.;
        self.generation += 1;
        self.apply(world);
        let Some(edge) = edge.filter(|e| !e.cues.is_empty()) else {
            return true;
        };
        let transform = SystemState::<TransformHelper>::new(world)
            .get(world)
            .ok()
            .and_then(|helper| helper.compute_global_transform(self.root).ok());
        for cue in &edge.cues {
            let (kind, semantic) = match cue.kind {
                StateCueKind::Sound => (CueKind::Sound, CueSemantic::SoundCue),
                StateCueKind::Vfx => (CueKind::Vfx, CueSemantic::VfxTrigger),
            };
            world.trigger(AshfoxAnimationCue {
                instance: self.root,
                target: Some(self.root),
                world_transform: transform,
                world_position: transform.map(|t| t.translation()),
                layer: ActorLayer::FULL,
                generation: self.generation,
                reason: None,
                phase: 0.,
                time: 0.,
                cue: CuePosition {
                    clip: format!("{from}->{code}").into(),
                    cycle: 0,
                    edge: CueEdge::Point,
                },
                record: Arc::new(CueRecord {
                    kind,
                    semantic,
                    event_id: cue.name.clone(),
                    name: cue.name.clone(),
                    edge: CueEdge::Point,
                    phase: 0.,
                    foot: None,
                    anchor: None,
                    payload: Default::default(),
                }),
            });
        }
        true
    }
    /// Sample a nonnegative elapsed step. Returns false for stale targets or invalid time.
    pub fn update(&mut self, world: &mut World, seconds: f64) -> bool {
        if !seconds.is_finite() || seconds < 0. || !self.live(world) {
            return false;
        }
        if self.elapsed == self.duration {
            return true;
        }
        self.elapsed = (self.elapsed + seconds).min(self.duration);
        self.apply(world);
        true
    }
    fn apply(&mut self, world: &mut World) {
        let t = if self.elapsed == self.duration {
            1.
        } else {
            self.elapsed / self.duration
        };
        for (i, (id, rest)) in self.parts.iter().enumerate() {
            let end = self.table.poses[self.pose].values[i];
            let value = self.origin[i] * (1. - t) + end * t;
            self.displayed[i] = value;
            let (index, slide) = self.table.parts[i].motion.axis();
            let axis = [Vec3::X, Vec3::Y, Vec3::Z][index];
            let mut target = world.get_mut::<Transform>(*id).unwrap();
            if slide {
                target.translation = rest.translation + rest.rotation * axis * (value as f32 / 16.);
            } else {
                target.rotation =
                    rest.rotation * Quat::from_axis_angle(axis, (value as f32).to_radians());
            }
        }
    }
}
use serde::{Deserialize, Serialize};
use std::sync::Arc;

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

/// One delivery from an ordered, immutable list of clip boundaries.
pub struct Crossing {
    /// Index of the boundary supplying the event data.
    pub index: usize,
    /// Owning playback cycle.
    pub cycle: u64,
    /// Boundary delivered to the observer.
    pub edge: CueEdge,
    /// Present only for reconciliation.
    pub reason: Option<CueReason>,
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
pub fn crossings(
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
