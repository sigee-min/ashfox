//! Spawn a Feedback component for a direct request. Its entity is the stop
//! handle. Despawn it to cancel all outputs, even during loading. Observe
//! Add<Feedback> for both direct and posed requests without a device.
//! Call [stop] before seeking an actor. For flashes, attach AshfoxImpactLights
//! to the look camera and supply [FeedbackBounds] in the same metre frame.
//!
//! ```
//! use ashfox_bevy::gameplay::feedback::*;
//! use bevy::prelude::*;
//! fn shot(mut commands: Commands) {
//!     let mut shot = Feedback::at(Transform::from_xyz(1., 2., 3.));
//!     shot.request.sound = Some("shot".into());
//!     let handle = commands.spawn(shot).id();
//!     commands.entity(handle).despawn();
//! }
//! ```
use super::entities::{EntityCue, EntityStep};
use crate::foundation::{assets::game::impact::Flash, regional::RegionalBox};
#[cfg(feature = "client")]
use crate::look::impact_lights::{AshfoxImpactLights, ImpactLight};
use crate::{AshfoxInstanceMap, CueEdge, CueKind};
use bevy::prelude::*;
use std::{collections::HashMap, sync::Arc};

/// Nearby opaque voxel bounds on a look camera. Without bounds, unshadowed
/// flashes reach up to three metres and may illuminate through walls.
#[derive(Component, Default)]
pub struct FeedbackBounds(pub Vec<RegionalBox>);

/// Output policy shared by direct and posed occurrences.
#[derive(Clone, Debug)]
pub struct FeedbackRequest {
    /// Sound asset or binding.
    pub sound: Option<String>,
    /// Effect asset.
    pub effect: Option<String>,
    /// Linear RGB, lumens and fixed ticks. The shared pool freezes the crossing
    /// pose and clamps the duration to 80–200 ms, even for followed effects.
    pub flash: Option<Arc<Flash>>,
    /// Follow the resolved target instead of freezing the crossing.
    pub follow: bool,
    /// Maximum age including loading, in virtual seconds.
    pub lifetime: f32,
    /// Linear gain and effect intensity.
    pub gain: f32,
    /// Higher priority wins, then nearer, then newer.
    pub priority: i32,
    /// Optional deterministic variation.
    pub seed: Option<u32>,
}

impl Default for FeedbackRequest {
    fn default() -> Self {
        Self {
            sound: None,
            effect: None,
            flash: None,
            follow: false,
            lifetime: 2.,
            gain: 1.,
            priority: 0,
            seed: None,
        }
    }
}

/// Optional overrides by delivery kind and authored name. Event contacts stay silent.
#[derive(Resource, Default)]
pub struct FeedbackBindings(pub HashMap<(CueKind, String), FeedbackRequest>);

/// A single occurrence. Set fields before spawning.
#[derive(Component)]
#[require(DespawnOnExit<crate::AshfoxWorldPhase> = DespawnOnExit(crate::AshfoxWorldPhase::Active))]
pub struct Feedback {
    /// World pose relative to the current origin, in metres.
    pub pose: Transform,
    /// Resolved anchor. Required for follow.
    pub target: Option<Entity>,
    /// Actor responsible for this occurrence, including fixed-position output.
    pub owner: Option<Entity>,
    /// Resources and delivery policy.
    pub request: FeedbackRequest,
    /// Fixed occurrence tick.
    pub tick: u64,
}

impl Feedback {
    /// Capture a world pose immediately.
    pub fn at(pose: Transform) -> Self {
        Self {
            pose,
            target: None,
            owner: None,
            request: default(),
            tick: 0,
        }
    }
}

#[derive(Component)]
#[relationship(relationship_target = OwnedFeedback)]
pub(crate) struct FeedbackOwner(pub(crate) Entity);

#[derive(Component)]
#[relationship_target(relationship = FeedbackOwner)]
pub(crate) struct OwnedFeedback(Vec<Entity>);

#[derive(Component)]
struct Expires(f64);

#[cfg(feature = "client")]
#[derive(Component)]
struct Visual(Entity);

fn removed(
    event: On<Despawn<OwnedFeedback>>,
    owners: Query<&OwnedFeedback>,
    mut commands: Commands,
) {
    let Ok(handles) = owners.get(event.entity) else {
        return;
    };
    for &id in &handles.0 {
        commands.queue(move |world: &mut World| retire(world, id));
    }
}

fn retire(world: &mut World, id: Entity) {
    if !world.entities().contains(id) {
        return;
    }
    #[cfg(feature = "audio")]
    let ringing = world.contains_resource::<crate::audio::AshfoxSounds>()
        && world.resource_scope(|world, mut sounds: Mut<crate::audio::AshfoxSounds>| {
            let ringing = sounds.detach_one_shot(world, id);
            if !ringing {
                sounds.cancel(id);
            }
            ringing
        });
    #[cfg(not(feature = "audio"))]
    let ringing = false;
    #[cfg(feature = "client")]
    if let Some(&Visual(effect)) = world.get::<Visual>(id) {
        if world.get::<Feedback>(id).is_some_and(|f| !f.request.follow)
            && world.get::<AnimationPlayer>(effect).is_some()
        {
            return;
        }
        let _ = world.try_despawn(effect);
    }
    #[cfg(feature = "client")]
    if world
        .get::<Feedback>(id)
        .is_some_and(|f| f.request.flash.is_some())
    {
        return;
    }
    if !ringing {
        world.despawn(id);
    }
}

/// Stop pending and active feedback for this actor, including on seek.
pub fn stop(world: &mut World, actor: Entity) {
    if let Ok(mut actor) = world.get_entity_mut(actor) {
        actor.despawn_related::<OwnedFeedback>();
    }
}

/// Outcome of a sound-bearing foot crossing. Observe Add<PlayImpact> for
/// accepted contacts, including authored silent bands.
#[derive(Event)]
pub struct FootstepMiss {
    /// Actor whose foot crossed.
    pub actor: Entity,
    /// Fixed simulation tick.
    pub tick: u64,
    /// Why this contact did not reach the mixer.
    pub reason: FootstepReason,
}
/// An unconfirmed or unbound contact is never a generic sound request.
#[derive(Debug, PartialEq, Eq)]
pub enum FootstepReason {
    /// Incomplete spatial data or missing anchor.
    Unknown,
    /// No solid support at the foot.
    Airborne,
    /// Pack or matching response absent.
    Unbound,
}

use crate::foundation::regional::spatial::{
    Layer, Path, Probe, SpatialAllowance, SpatialQuery, SpatialScratch, SpatialWorld, Surface,
};

#[derive(bevy::ecs::system::SystemParam)]
struct FootContacts<'w, 's> {
    world: Option<Res<'w, SpatialWorld>>,
    allowance: Option<ResMut<'w, SpatialAllowance>>,
    scratch: Local<'s, SpatialScratch>,
    roots: Query<
        'w,
        's,
        (
            &'static super::entities::EntityPose,
            Option<&'static crate::CapsuleMotor>,
        ),
    >,
    matrices: Res<'w, Assets<crate::ImpactMatrix>>,
}
impl FootContacts<'_, '_> {
    fn resolve(
        &mut self,
        cue: &EntityCue,
        pose: Transform,
        impacts: &crate::impact::Impacts,
    ) -> Result<crate::impact::PlayImpact, FootstepReason> {
        use FootstepReason::*;
        let policy = self
            .matrices
            .get(&impacts.matrix)
            .and_then(|m| m.footsteps.as_ref())
            .ok_or(Unbound)?;
        let world = self.world.as_ref().ok_or(Unknown)?;
        let allowance = self.allowance.as_mut().ok_or(Unknown)?;
        let (root, motor) = self.roots.get(cue.event.instance).map_err(|_| Unknown)?;
        if let Some(motor) = motor {
            let state = motor.motion().ok_or(Unknown)?;
            if state.status != "ok" {
                return Err(Unknown);
            }
            if state.mode != "grounded" {
                return Err(Airborne);
            }
        }
        cue.event.anchor.as_ref().ok_or(Unknown)?;
        let mut origin = cue.transform.pos;
        origin[1] += policy.reach;
        let answer = world.query(
            &SpatialQuery {
                origin,
                probe: Probe::Point,
                path: Path::Cast {
                    direction: [0., -1., 0.],
                    travel: 2. * policy.reach,
                },
                exclude: Some(cue.instance.key.as_str().to_owned()),
                layers: None,
                limit: 16,
            },
            &mut self.scratch,
            allowance,
        );
        if !matches!(answer.status, "hit" | "miss") {
            return Err(Unknown);
        }
        let floor = answer
            .hits
            .iter()
            .find(|h| !matches!(h.layer, Layer::Water | Layer::Trigger) && h.normal.y > 0.)
            .ok_or(Airborne)?;
        let wet = answer
            .hits
            .iter()
            .any(|h| matches!(h.layer, Layer::Water) && h.distance < floor.distance);
        let surface = if wet {
            policy.water.clone()
        } else {
            match floor.surface.as_ref() {
                Surface::Index(i) => i.to_string(),
                Surface::Name(s) => s.clone(),
            }
        };
        let velocity = (root.current.translation - root.previous.translation).as_dvec3()
            / (cue.interval[1] - cue.interval[0]);
        let mut hit = crate::impact::PlayImpact::posed(
            cue,
            pose,
            crate::impact::Contact {
                surface,
                weapon: policy.action.clone(),
                speed: (velocity - floor.velocity).length(),
                intensity: policy.intensity,
                seed: policy.seed.wrapping_add(cue.tick as u32),
                slack: policy.slack,
            },
        );
        hit.normal = floor.normal.as_vec3();
        Ok(hit)
    }
}

fn dispatch(
    mut cues: MessageReader<EntityCue>,
    map: Res<AshfoxInstanceMap>,
    bindings: Res<FeedbackBindings>,
    impacts: Res<crate::impact::Impacts>,
    mut feet: FootContacts,
    mut commands: Commands,
) {
    for cue in cues.read() {
        let event = &cue.event;
        if event.kind == CueKind::Event
            || event.cue.edge != CueEdge::Point
            || event.reason.is_some()
            || !map.resident(&cue.instance)
        {
            continue;
        }
        let (Some(target), Some(pose)) = (event.target, event.world_transform) else {
            continue;
        };
        let key = (event.kind, event.name.clone());
        let footstep = event.semantic == crate::CueSemantic::Footstep;
        let contact = if footstep {
            Some(feet.resolve(cue, pose.compute_transform(), &impacts))
        } else {
            impacts.bindings.get(&key).map(|route| {
                Ok(crate::impact::PlayImpact::posed(
                    cue,
                    pose.compute_transform(),
                    route.clone(),
                ))
            })
        };
        if let Some(contact) = contact {
            let actor = event.instance;
            let tick = cue.tick;
            commands.queue(move |world: &mut World| {
                let reason = match contact {
                    Err(reason) => reason,
                    Ok(hit) => match crate::impact::play_impact(world, hit) {
                        Err(crate::impact::ImpactDrop::Unavailable) if footstep => {
                            FootstepReason::Unbound
                        }
                        _ => return,
                    },
                };
                world.trigger(FootstepMiss {
                    actor,
                    tick,
                    reason,
                });
            });
            continue;
        }
        let request = bindings.0.get(&key).cloned().unwrap_or_else(|| {
            let mut request = FeedbackRequest::default();
            match event.kind {
                CueKind::Sound => request.sound = Some(key.1),
                CueKind::Vfx => request.effect = Some(key.1),
                CueKind::Event => unreachable!(),
            }
            request
        });
        commands.spawn(Feedback {
            pose: pose.compute_transform(),
            target: Some(target),
            owner: Some(event.instance),
            tick: cue.tick,
            request,
        });
    }
}

#[cfg(feature = "client")]
#[derive(bevy::ecs::system::SystemParam)]
struct FeedbackVisuals<'w, 's> {
    effects: Option<Res<'w, crate::AshfoxEffects>>,
    impacts: Query<'w, 's, &'static crate::impact::ImpactControls>,
    fixed: Res<'w, Time<Fixed>>,
    cameras: Query<
        'w,
        's,
        (
            &'static mut AshfoxImpactLights,
            Option<&'static FeedbackBounds>,
        ),
    >,
}

#[cfg(feature = "client")]
impl FeedbackVisuals<'_, '_> {
    fn play(&mut self, id: Entity, flash: &Flash, pose: &Transform, contact: bool) {
        for (mut lights, bounds) in &mut self.cameras {
            lights.play(
                ImpactLight {
                    id: id.to_bits(),
                    flash,
                    // Undo the contact lift so the pulse lands on the socket.
                    point: if contact {
                        pose.translation
                    } else {
                        pose.translation - Vec3::Y * 0.25
                    },
                    normal: if contact {
                        pose.rotation * Vec3::Y
                    } else {
                        Vec3::Y
                    },
                    intensity: 1.,
                },
                self.fixed.timestep().as_secs_f32().recip(),
                bounds.map_or(&[], |b| &b.0),
            );
        }
    }
}

fn start(
    event: On<Add<Feedback>>,
    requests: Query<&Feedback>,
    entities: Query<()>,
    time: Res<Time<Virtual>>,
    mut commands: Commands,
    #[cfg(feature = "audio")] sounds: Option<ResMut<crate::audio::AshfoxSounds>>,
    #[cfg(feature = "client")] mut visuals: FeedbackVisuals,
) {
    let id = event.entity;
    let Ok(f) = requests.get(id) else { return };
    let r = &f.request;
    let mut handle = commands.entity(id);
    if !r.lifetime.is_finite()
        || r.lifetime <= 0.
        || !r.gain.is_finite()
        || r.gain < 0.
        || f.owner.is_some_and(|e| !entities.contains(e))
        || (r.follow && f.target.is_none_or(|e| !entities.contains(e)))
    {
        handle.despawn();
        return;
    }
    handle.insert(Expires(time.elapsed_secs_f64() + f64::from(r.lifetime)));
    if let Some(owner) = f.owner {
        handle.insert(FeedbackOwner(owner));
    }
    handle.insert(f.pose.with_scale(Vec3::ONE));
    #[cfg(feature = "client")]
    if let Some(flash) = &r.flash {
        visuals.play(id, flash, &f.pose, visuals.impacts.contains(id));
    }
    #[cfg(feature = "audio")]
    if let (Some(mut scene), Some(sound)) = (sounds, &r.sound) {
        use crate::audio::{Layer, Sound};
        let mut layer = scene
            .bindings
            .get(sound)
            .cloned()
            .unwrap_or_else(|| Layer::new(sound));
        layer.gain *= r.gain;
        layer.priority = layer.priority.saturating_add(r.priority);
        let seed = r.seed.unwrap_or(scene.seed);
        scene.seed = scene.seed.wrapping_add(1);
        // The fixed crossing is already due, even when the host does not drive deadlines.
        scene.tick = scene.tick.max(f.tick);
        scene.play(Sound {
            emitter: id,
            target: f.target.filter(|_| r.follow),
            point: f.pose.translation,
            layer,
            intensity: 1.,
            seed,
            tick: f.tick,
            deadline: u64::MAX,
        });
    }
    #[cfg(feature = "client")]
    if let (Some(_), Some(effect)) = (visuals.effects, &r.effect) {
        let anchor = f.target.filter(|_| r.follow).unwrap_or(id);
        let visual = commands
            .spawn(crate::AshfoxEffect {
                seed: r.seed.unwrap_or_default(),
                intensity: r.gain,
                ..crate::AshfoxEffect::new(effect, anchor)
            })
            .id();
        if let Ok(control) = visuals.impacts.get(id) {
            commands
                .entity(visual)
                .insert(crate::impact::VisualDeadline(control.deadline, id));
        }
        commands.entity(id).insert(Visual(visual));
    }
}

fn expire(mut commands: Commands, time: Res<Time<Virtual>>, active: Query<(Entity, &Expires)>) {
    for (id, end) in &active {
        if end.0 <= time.elapsed_secs_f64() {
            commands.entity(id).try_despawn();
        }
    }
}

pub(crate) fn install(app: &mut App) {
    app.init_resource::<FeedbackBindings>()
        .add_systems(FixedUpdate, dispatch.in_set(EntityStep::Dispatch))
        .add_systems(PreUpdate, expire)
        .add_observer(start)
        .add_observer(removed);
    #[cfg(feature = "client")]
    app.add_observer(
        |e: On<Remove<Feedback>>, mut cameras: Query<&mut AshfoxImpactLights>| {
            for mut lights in &mut cameras {
                lights.cancel(e.entity.to_bits());
            }
        },
    );
    #[cfg(feature = "client")]
    app.add_observer(
        |e: On<Remove<Visual>>, visuals: Query<&Visual>, mut commands: Commands| {
            if let Ok(v) = visuals.get(e.entity) {
                commands.entity(v.0).try_despawn();
            }
        },
    );
    #[cfg(feature = "audio")]
    app.add_observer(
        |e: On<Remove<Feedback>>,
         sounds: Option<ResMut<crate::audio::AshfoxSounds>>,
         mut commands: Commands| {
            if let Some(mut scene) = sounds {
                for voice in scene.pool.voices().iter().filter(|v| v.emitter == e.entity) {
                    commands.entity(voice.id).try_despawn();
                }
                scene.cancel(e.entity);
            }
        },
    );
}
