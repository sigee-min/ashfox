use crate::{ActorLayer, AshfoxAnimationCue, CueEdge, CueKind, CuePosition, CueRecord, CueSemantic};
use ashfox_bevy_foundation::assets::game::{ModelStates, StateCueKind};
use bevy::ecs::system::SystemState;
use bevy::prelude::{Component, Entity, Quat, Transform, TransformHelper, Vec3, World};
use std::sync::Arc;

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
