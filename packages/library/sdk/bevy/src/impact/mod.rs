//! One occurrence per emitter generation. Spawn with [play_impact], despawn
//! the returned entity to cancel. The host alone samples [ImpactControls].
use crate::{
    CueKind, ImpactMatrix,
    foundation::assets::game::impact::{Band, Flash},
    gameplay::{
        entities::{EntityCue, EntityTick},
        feedback::{Feedback, FeedbackOwner, FeedbackRequest},
    },
};
use bevy::prelude::*;
use std::collections::{HashMap, HashSet};

/// Authored lookup and variation for one contact.
#[derive(Clone)]
pub struct Contact {
    /// Weapon key.
    pub weapon: String,
    /// Surface key.
    pub surface: String,
    /// Metres per second.
    pub speed: f64,
    /// Linear strength in [0,1].
    pub intensity: f64,
    /// Deterministic variation.
    pub seed: u32,
    /// Inclusive loading allowance in fixed ticks.
    pub slack: u64,
}
/// Mount the validated matrix and optionally bind posed point crossings.
#[derive(Resource, Default)]
pub struct Impacts {
    /// Load by manifest path through AssetServer.
    pub matrix: Handle<ImpactMatrix>,
    /// Replaces the default playback of a bound sound or VFX point.
    pub bindings: HashMap<(CueKind, String), Contact>,
}
/// World contact. An optional target follows the resolved root or socket.
#[derive(Component)]
pub struct PlayImpact {
    /// Entity generation owns shuffle, cooldown and identity.
    pub emitter: Entity,
    /// Authored or host event identity.
    pub event_id: String,
    /// Play sequence.
    pub occurrence: u64,
    /// Clip, cycle and edge for posed points.
    pub cue: Option<crate::CuePosition>,
    /// Absolute EntityTick.
    pub tick: u64,
    /// World point in metres.
    pub point: Vec3,
    /// Outward world unit normal.
    pub normal: Vec3,
    /// Resolved anchor for local playback.
    pub target: Option<Entity>,
    /// Material response.
    pub contact: Contact,
}
impl PlayImpact {
    pub(crate) fn posed(cue: &EntityCue, pose: Transform, contact: Contact) -> Self {
        let event = &cue.event;
        Self {
            emitter: event.instance,
            event_id: event.event_id.clone(),
            occurrence: event.generation,
            cue: Some(event.cue.clone()),
            tick: cue.tick,
            point: pose.translation,
            normal: pose.rotation * Vec3::Y,
            target: None,
            contact,
        }
    }
}
type EventKey = (Option<crate::CuePosition>, String, u64, u64, u32);
#[derive(Component, Default)]
struct Seen(HashSet<EventKey>);
/// Terminal outcomes. Only queued handles can become active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImpactDrop {
    /// Already submitted in this generation.
    Duplicate,
    /// Missed the inclusive window.
    Expired,
    /// Invalid contact or missing emitter.
    Invalid,
    /// Catalog or response missing.
    Unavailable,
}
/// An undelivered output missed its inclusive deadline. The entity identifies
/// the original handle, including when a different layer has already started.
#[derive(Event)]
pub struct ImpactExpired(pub Entity);
#[derive(Component)]
pub(crate) struct Submitted(AssetId<ImpactMatrix>);

/// Submit once. The returned entity becomes a Feedback handle in Update.
pub fn play_impact(world: &mut World, hit: PlayImpact) -> Result<Entity, ImpactDrop> {
    let c = &hit.contact;
    if hit.event_id.is_empty()
        || c.weapon.is_empty()
        || c.surface.is_empty()
        || !hit.point.is_finite()
        || !hit.normal.is_finite()
        || (hit.normal.length() - 1.).abs() > 1e-5
        || !c.speed.is_finite()
        || c.speed < 0.
        || !(0. ..=1.).contains(&c.intensity)
        || hit.cue.as_ref().is_some_and(|cue| cue.clip.is_empty())
        || hit.target.is_some_and(|e| !world.entities().contains(e))
    {
        return Err(ImpactDrop::Invalid);
    }
    let mut emitter = world
        .get_entity_mut(hit.emitter)
        .map_err(|_| ImpactDrop::Invalid)?;
    let mut seen = emitter.entry::<Seen>().or_default();
    if !seen.get_mut().0.insert((
        hit.cue.clone(),
        hit.event_id.clone(),
        hit.occurrence,
        hit.tick,
        c.seed,
    )) {
        return Err(ImpactDrop::Duplicate);
    }
    if world.resource::<EntityTick>().0 > hit.tick.saturating_add(c.slack) {
        return Err(ImpactDrop::Expired);
    }
    let matrix = &world.resource::<Impacts>().matrix;
    if !world
        .resource::<Assets<ImpactMatrix>>()
        .get(matrix)
        .is_some_and(|m| row(m, c).is_some())
    {
        return Err(ImpactDrop::Unavailable);
    }
    let submitted = Submitted(matrix.id());
    Ok(world
        .spawn((
            submitted,
            FeedbackOwner(hit.emitter),
            hit,
            DespawnOnExit(crate::AshfoxWorldPhase::Active),
        ))
        .id())
}
fn row<'a>(matrix: &'a ImpactMatrix, c: &Contact) -> Option<&'a [Band]> {
    matrix
        .bindings
        .iter()
        .find(|r| r.weapon == c.weapon && r.surface == c.surface)
        .map(|r| r.bands.as_slice())
}
/// Sample after gameplay aiming. Offset is camera-local metres, scale is for
/// the two participants only. Overlaps use the strongest, never a sum.
#[derive(Component)]
pub struct ImpactControls {
    /// Both contributing speed knots intentionally omit audio.
    pub silent: bool,
    tick: u64,
    hz: f64,
    intensity: f64,
    seed: u32,
    stop: f64,
    shake: Option<(f64, f64)>,
    #[cfg(feature = "client")]
    pub(crate) deadline: u64,
}
impl ImpactControls {
    /// Opt in with hitstop and a user shake gain in [0,1]. Pass fixed tick plus overstep.
    pub fn sample(&self, now: f64, hitstop: bool, shake: f64, reduced_motion: bool) -> (f32, Vec2) {
        let age = (now - self.tick as f64) / self.hz;
        let scale = if hitstop && self.intensity > 0. && (0. ..self.stop).contains(&age) {
            0.
        } else {
            1.
        };
        let mut offset = Vec2::ZERO;
        if let Some((amplitude, duration)) = self.shake
            && !reduced_motion
            && shake.is_finite()
            && (0. ..duration).contains(&age)
        {
            let t = age / duration;
            let power =
                amplitude.min(0.035) * self.intensity * shake.clamp(0., 1.) * (1. - t).powi(2);
            let sign = if self.seed & 1 == 1 { 1. } else { -1. };
            offset = Vec2::new(
                (sign * (t * 11.).cos() * power) as f32,
                ((t * 16.).cos() * power * 0.55) as f32,
            );
        }
        (scale, offset)
    }
}
#[cfg(feature = "audio")]
fn bus(category: crate::foundation::assets::game::impact::Category) -> crate::audio::Bus {
    use crate::{audio::Bus, foundation::assets::game::impact::Category::*};
    match category {
        Sfx => Bus::SFX,
        Impact => Bus::Impact,
        Foley => Bus::Foley,
        Ui => Bus::UI,
        Ambience => Bus::Ambience,
    }
}

#[cfg(feature = "audio")]
fn layers(
    scene: &mut crate::audio::AshfoxSounds,
    id: Entity,
    hit: &PlayImpact,
    bands: [(&Band, f64); 2],
) {
    use crate::audio::{Layer, Sound};
    for (band, weight) in bands {
        if weight == 0. {
            continue;
        }
        for l in band.sounds.iter().flatten() {
            scene.play(Sound {
                emitter: id,
                target: hit.target,
                point: hit.point,
                layer: Layer {
                    sound: l.sound.clone(),
                    variant: l.variant.clone(),
                    category: bus(l.category),
                    gain: (l.gain * weight * hit.contact.intensity) as f32,
                    cents: l.cents as f32,
                    cooldown_ticks: l.cooldown_ticks,
                    priority: l.priority.min(i32::MAX as u64) as i32,
                    concurrency: l.concurrency as usize,
                },
                intensity: 1.,
                seed: hit.contact.seed,
                tick: hit.tick,
                deadline: hit.tick.saturating_add(hit.contact.slack),
            });
        }
    }
}
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct ImpactClock<'w> {
    pub tick: Res<'w, EntityTick>,
    pub time: Res<'w, Time<Virtual>>,
    fixed: Res<'w, Time<Fixed>>,
}
pub(crate) fn deliver(
    mut commands: Commands,
    clock: ImpactClock,
    pack: Res<Impacts>,
    assets: Res<Assets<ImpactMatrix>>,
    pending: Query<(Entity, &PlayImpact, &Submitted)>,
    #[cfg(feature = "audio")] mut sounds: Option<ResMut<crate::audio::AshfoxSounds>>,
) {
    let ImpactClock {
        tick: clock,
        time,
        fixed,
    } = clock;
    #[cfg(feature = "audio")]
    if let Some(scene) = sounds.as_mut() {
        scene.tick = scene.tick.max(clock.0);
    }
    for (id, hit, submitted) in &pending {
        let c = &hit.contact;
        let deadline = hit.tick.saturating_add(c.slack);
        let Some(matrix) = assets
            .get(submitted.0)
            .filter(|_| submitted.0 == pack.matrix.id())
        else {
            commands.entity(id).despawn();
            continue;
        };
        let Some(bands) = row(matrix, c) else {
            commands.entity(id).despawn();
            continue;
        };
        match crate::audio::delivery(hit.tick, deadline, clock.0, !time.is_paused()) {
            crate::audio::Delivery::Expired => {
                commands.trigger(ImpactExpired(id));
                commands.entity(id).despawn();
                continue;
            }
            crate::audio::Delivery::Wait => continue,
            crate::audio::Delivery::Play => {}
        }
        let i = bands
            .partition_point(|b| b.speed < c.speed)
            .min(bands.len() - 1);
        let hi = &bands[i];
        let lo = if hi.speed < c.speed {
            hi
        } else {
            &bands[i.saturating_sub(1)]
        };
        let mix = if hi.speed == lo.speed {
            1.
        } else {
            (c.speed - lo.speed) / (hi.speed - lo.speed)
        };
        let band = if mix < 0.5 { lo } else { hi };
        let hz = fixed.timestep().as_secs_f64().recip();
        let mut handle = commands.entity(id);
        #[cfg(feature = "audio")]
        if let Some(scene) = sounds.as_mut() {
            let mut limits = [0; 5];
            for (&category, &n) in &matrix.budgets {
                limits[bus(category) as usize] = n as usize;
            }
            handle.insert(crate::audio::SoundScope {
                emitter: hit.emitter,
                limits,
            });
            layers(scene, id, hit, [(lo, 1. - mix), (hi, mix)]);
        }
        handle
            .remove::<(PlayImpact, Submitted)>()
            .insert(ImpactControls {
                silent: (mix == 1. || lo.sounds.is_none()) && (mix == 0. || hi.sounds.is_none()),
                tick: hit.tick,
                hz,
                #[cfg(feature = "client")]
                deadline,
                seed: c.seed,
                intensity: c.intensity,
                stop: (band.hitstop_ticks as f64 / hz).min(0.09),
                shake: band
                    .shake
                    .as_ref()
                    .map(|s| (s.amplitude, (s.ticks as f64 / hz).min(0.2))),
            });
        handle.insert(Feedback {
            pose: Transform::from_translation(hit.point)
                .with_rotation(Quat::from_rotation_arc(Vec3::Y, hit.normal.normalize())),
            target: hit.target,
            owner: Some(hit.emitter),
            tick: hit.tick,
            request: FeedbackRequest {
                effect: band.effect.clone(),
                flash: band.flash.as_ref().map(|f| {
                    Flash {
                        color: f.color,
                        lumens: f.lumens * c.intensity,
                        ticks: f.ticks,
                    }
                    .into()
                }),
                gain: c.intensity as f32,
                seed: Some(c.seed),
                follow: hit.target.is_some(),
                ..default()
            },
        });
    }
}
#[cfg(feature = "client")]
#[derive(Component)]
pub(crate) struct VisualDeadline(pub u64, pub Entity);
pub(crate) fn install(app: &mut App) {
    app.init_resource::<Impacts>()
        .add_systems(Update, deliver.before(crate::AshfoxSet::LookBind));
}
