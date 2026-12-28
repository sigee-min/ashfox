//! One occurrence per emitter generation. Spawn with [play_impact], despawn
//! the returned entity to cancel. The host alone samples [ImpactPlayback].
use crate::{
    CueKind, ImpactMatrix,
    foundation::assets::game::impact::{Band, Flash},
    gameplay::{
        entities::{EntityCue, EntityTick},
        feedback::{Feedback, FeedbackOwner, FeedbackRequest},
    },
};
use bevy::prelude::*;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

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
const IMPACT_REPLAY_LIMIT: usize = 1024;
type EventKey = (Option<crate::CuePosition>, String, u64, u64, u32);
#[derive(Component, Default)]
pub(crate) struct Seen {
    keys: HashSet<Arc<EventKey>>,
    retired: Option<u64>,
    clock: u64,
    epoch: u64,
}

impl Seen {
    // Rewind cancels handles but never rolls back committed identities.
    fn observe(&mut self, now: u64) -> u64 {
        if now < self.clock {
            self.epoch += 1;
        }
        self.clock = now;
        self.epoch
    }

    fn claim(&mut self, hit: &PlayImpact) -> Result<Arc<EventKey>, ImpactDrop> {
        let key = (
            hit.cue.clone(),
            hit.event_id.clone(),
            hit.occurrence,
            hit.tick,
            hit.contact.seed,
        );
        if self.keys.contains(&key) {
            return Err(ImpactDrop::Duplicate);
        }
        if self.retired.is_some_and(|end| hit.tick <= end) {
            return Err(ImpactDrop::Unavailable);
        }
        if self.keys.len() == IMPACT_REPLAY_LIMIT {
            // Only Seen and the live handle own the key. Despawn unpins it.
            let oldest = self
                .keys
                .iter()
                .filter(|k| Arc::strong_count(k) == 1)
                .map(|k| k.3)
                .min()
                .filter(|&at| at < hit.tick)
                .ok_or(ImpactDrop::Unavailable)?;
            self.keys
                .retain(|k| k.3 != oldest || Arc::strong_count(k) > 1);
            self.retired = self.retired.max(Some(oldest));
        }
        let key = Arc::new(key);
        self.keys.insert(key.clone());
        Ok(key)
    }
}

/// Terminal outcomes. Only queued handles can become active.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImpactDrop {
    /// Already submitted in this generation.
    Duplicate,
    /// Missed the inclusive window.
    Expired,
    /// Invalid contact or missing emitter.
    Invalid,
    /// Catalog or response missing, or replay history cannot prove a fresh event.
    Unavailable,
}
/// An undelivered output missed its inclusive deadline. The entity identifies
/// the original handle, including when a different layer has already started.
#[derive(Event)]
pub struct ImpactExpired(pub Entity);
#[derive(Component)]
pub(crate) struct Submitted {
    matrix: AssetId<ImpactMatrix>,
    epoch: u64,
    _key: Arc<EventKey>,
}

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
    let now = world.resource::<EntityTick>().0;
    let deadline = hit.tick.saturating_add(c.slack);
    if now > deadline {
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
    let matrix = matrix.id();
    let mut emitter = world
        .get_entity_mut(hit.emitter)
        .map_err(|_| ImpactDrop::Invalid)?;
    let mut seen = emitter.entry::<Seen>().or_default();
    let mut seen = seen.get_mut();
    let submitted = Submitted {
        matrix,
        epoch: seen.observe(now),
        _key: seen.claim(&hit)?,
    };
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
/// Timing and authored response metadata for the active impact.
#[derive(Component)]
pub struct ImpactPlayback {
    /// Both contributing speed knots intentionally omit audio.
    pub silent: bool,
    /// Start tick.
    pub tick: u64,
    /// Ticks per second.
    pub hz: f64,
    /// Contact intensity.
    pub intensity: f64,
    /// Variation seed.
    pub seed: u32,
    /// Authored hitstop in ticks.
    pub stop: f64,
    /// Shake amplitude and duration in ticks.
    pub shake: Option<(f64, f64)>,
    #[cfg(feature = "client")]
    pub(crate) deadline: u64,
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
            scene.play_on(
                Sound {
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
                },
                crate::audio::SoundClock::Impact,
            );
        }
    }
}
#[derive(bevy::ecs::system::SystemParam)]
pub(crate) struct ImpactClock<'w> {
    tick: Res<'w, EntityTick>,
    time: Res<'w, Time<Virtual>>,
    fixed: Res<'w, Time<Fixed>>,
}
impl ImpactClock<'_> {
    pub(crate) fn delivery(&self, tick: u64, deadline: u64) -> crate::audio::Delivery {
        crate::audio::delivery(tick, deadline, self.tick.0, !self.time.is_paused())
    }
}
pub(crate) fn deliver(
    mut commands: Commands,
    clock: ImpactClock,
    pack: Res<Impacts>,
    assets: Res<Assets<ImpactMatrix>>,
    handles: Query<(Entity, &FeedbackOwner, &Submitted, Option<&PlayImpact>)>,
    mut emitters: Query<&mut Seen>,
    #[cfg(feature = "audio")] mut sounds: Option<ResMut<crate::audio::AshfoxSounds>>,
) {
    for (id, owner, submitted, hit) in &handles {
        if !emitters
            .get_mut(owner.0)
            .is_ok_and(|mut seen| seen.observe(clock.tick.0) == submitted.epoch)
        {
            commands.entity(id).despawn();
            continue;
        }
        let Some(hit) = hit else { continue };
        let c = &hit.contact;
        let deadline = hit.tick.saturating_add(c.slack);
        let Some(matrix) = assets
            .get(submitted.matrix)
            .filter(|_| submitted.matrix == pack.matrix.id())
        else {
            commands.entity(id).despawn();
            continue;
        };
        let Some(bands) = row(matrix, c) else {
            commands.entity(id).despawn();
            continue;
        };
        match clock.delivery(hit.tick, deadline) {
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
        let hz = clock.fixed.timestep().as_secs_f64().recip();
        let mut handle = commands.entity(id);
        #[cfg(feature = "audio")]
        if let Some(scene) = sounds.as_mut() {
            let mut limits = [0; 5];
            for (&category, &n) in &matrix.budgets {
                limits[bus(category) as usize] = n as usize;
            }
            handle.insert(crate::audio::SoundScope {
                emitter: hit.emitter,
                epoch: submitted.epoch,
                limits,
            });
            layers(scene, id, hit, [(lo, 1. - mix), (hi, mix)]);
        }
        handle.remove::<PlayImpact>().insert(ImpactPlayback {
            silent: (mix == 1. || lo.sounds.is_none()) && (mix == 0. || hi.sounds.is_none()),
            tick: hit.tick,
            hz,
            #[cfg(feature = "client")]
            deadline,
            seed: c.seed,
            intensity: c.intensity,
            stop: band.hitstop_ticks as f64,
            shake: band.shake.as_ref().map(|s| (s.amplitude, s.ticks as f64)),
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
pub(crate) struct ImpactVisual(pub Entity);
pub(crate) fn install(app: &mut App) {
    app.init_resource::<Impacts>()
        .add_systems(Update, deliver.before(crate::AshfoxSet::LookBind));
}
