use super::{graph::Controls, *};
use crate::{AshfoxAnimationCue, AshfoxGameManifest, CueKind};
use ashfox_bevy_foundation::{GameAssetEntry, resolve_manifest_relative};
use bevy::{
    asset::LoadState,
    audio::{AddAudioSource, AudioPlugin, DefaultSpatialScale},
    prelude::*,
};
use std::{collections::HashMap, sync::Arc};

/// Native audio consumer. The host owns Bevy's AudioPlugin and its output device.
pub struct AshfoxAudioPlugin;
impl Plugin for AshfoxAudioPlugin {
    fn build(&self, app: &mut App) {
        if app.is_plugin_added::<AudioPlugin>() {
            app.add_audio_source::<SoundSource>();
        }
        app.add_systems(
            OnExit(crate::AshfoxWorldPhase::Active),
            |mut commands: Commands| {
                commands.remove_resource::<AshfoxSounds>();
            },
        );
        app.add_observer(
            |e: On<Remove<SoundScope>>,
             scene: Option<ResMut<AshfoxSounds>>,
             playing: Query<&Playing>,
             mut commands: Commands| {
                if let Some(mut scene) = scene {
                    scene.pool.active.retain(|v| {
                        if playing.get(v.id).is_ok_and(|p| p.owner == e.entity) {
                            commands.entity(v.id).try_despawn();
                            return false;
                        }
                        true
                    });
                }
            },
        );
        app.add_observer(cue)
            .add_systems(Last, (advance, admit, mix).chain());
    }
}

/// An occurrence owns cancellation while the emitter retains admission history.
#[derive(Component)]
pub(crate) struct SoundScope {
    pub emitter: Entity,
    pub limits: [usize; 5],
}

/// A host request. Each submission is a distinct occurrence.
#[derive(Clone, Debug)]
pub struct Sound {
    /// Lifetime owner. Scoped requests share the source emitter’s shuffle bag.
    pub emitter: Entity,
    /// Follow this socket or root. None plays at a fixed point.
    pub target: Option<Entity>,
    /// Posed position, also used when the target has no transform.
    pub point: Vec3,
    /// Interpolated layer policy.
    pub layer: Layer,
    /// Linear intensity. Use one for layers whose gain already includes intensity.
    pub intensity: f32,
    /// Shuffle seed.
    pub seed: u32,
    /// Host occurrence tick.
    pub tick: u64,
    /// Last eligible start tick, inclusive.
    pub deadline: u64,
}

/// Per-emitter host acoustics, sampled every frame.
#[derive(Component, Clone, Copy, Default)]
pub struct Acoustics {
    /// Obstruction from zero (clear) to one (blocked).
    pub occlusion: f32,
    /// Linear short room send from zero to one.
    pub room: f32,
}

/// Mounted pack and its bounded mixer. Replace the resource to replace the pack.
#[derive(Resource)]
pub struct AshfoxSounds {
    manifest: Handle<AshfoxGameManifest>,
    /// Current voice state and bus controls.
    pub pool: VoicePool,
    /// Optional animation cue policies keyed by authored cue name.
    pub bindings: HashMap<String, Layer>,
    /// Simulation tick, advanced by the host when using deadlines or cooldowns.
    pub tick: u64,
    /// Initial seed for animation occurrences.
    pub seed: u32,
    queue: Vec<Sound>,
}

impl AshfoxSounds {
    /// Mount one game pack.
    pub fn new(manifest: Handle<AshfoxGameManifest>) -> Self {
        Self {
            manifest,
            pool: default(),
            bindings: default(),
            tick: 0,
            seed: 0,
            queue: default(),
        }
    }
    /// Queue in crossing order. Admission precedes the asynchronous audio load.
    pub fn play(&mut self, sound: Sound) {
        self.queue.push(sound);
    }
    /// Detach a started buffered one-shot at its last mixed position.
    pub(crate) fn detach_one_shot(&self, world: &mut World, emitter: Entity) -> bool {
        let Some(voice) = self.pool.voices().iter().find(|v| v.emitter == emitter) else {
            return false;
        };
        let Ok((mut state, point)) = world
            .query::<(&mut Playing, &GlobalTransform)>()
            .get_mut(world, voice.id)
        else {
            return false;
        };
        if state.loading.is_some() || state.repeat || state.stream {
            return false;
        }
        state.target = None;
        state.point = point.translation();
        true
    }

    /// Stop active and pending work, including outstanding decode completions.
    pub fn cancel(&mut self, emitter: Entity) {
        self.queue.retain(|s| s.emitter != emitter);
        self.pool.cancel(emitter);
    }
}

/// Observable outcome for every processed request, also delivered without a device.
#[derive(Event, Debug)]
pub struct SoundDecision {
    /// Original occurrence.
    pub sound: Sound,
    /// Admission outcome.
    pub admission: Admission,
    /// Voice entity if admitted. Despawn to stop.
    pub voice: Option<Entity>,
}

fn cue(
    event: On<AshfoxAnimationCue>,
    sounds: Option<ResMut<AshfoxSounds>>,
    managed: Query<(), With<crate::gameplay::entities::EntityPose>>,
) {
    let Some(mut scene) = sounds else { return };
    if event.kind != CueKind::Sound
        || event.semantic == crate::CueSemantic::Footstep
        || managed.contains(event.instance)
    {
        return;
    }
    let layer = scene
        .bindings
        .get(&event.name)
        .cloned()
        .unwrap_or_else(|| Layer::new(&event.name));
    let seed = scene.seed;
    scene.seed = seed.wrapping_add(1);
    let tick = scene.tick;
    scene.play(Sound {
        emitter: event.instance,
        target: Some(event.target.unwrap_or(event.instance)),
        point: event.world_position.unwrap_or_default(),
        layer,
        intensity: 1.,
        seed,
        tick,
        deadline: u64::MAX,
    });
}

#[derive(Component)]
struct Playing {
    owner: Entity,
    target: Option<Entity>,
    point: Vec3,
    deadline: u64,
    frames: usize,
    repeat: bool,
    stream: bool,
    speed: f32,
    remaining: f32,
    loading: Option<Handle<AudioSource>>,
    controls: Arc<Controls>,
}

fn position(point: Vec3, target: Option<Entity>, transforms: &Query<&GlobalTransform>) -> Vec3 {
    target
        .and_then(|e| transforms.get(e).ok())
        .map_or(point, GlobalTransform::translation)
}

#[derive(bevy::ecs::system::SystemParam)]
struct Space<'w, 's> {
    listeners: Query<'w, 's, &'static GlobalTransform, With<SpatialListener>>,
    transforms: Query<'w, 's, &'static GlobalTransform>,
    scale: Option<Res<'w, DefaultSpatialScale>>,
    entities: Query<'w, 's, ()>,
    scopes: Query<'w, 's, &'static SoundScope>,
}

impl Space<'_, '_> {
    fn distance(&self, point: Vec3, bus: Bus) -> f32 {
        if bus == Bus::UI {
            return 0.;
        }
        let listener = self
            .listeners
            .iter()
            .next()
            .map_or(Vec3::ZERO, GlobalTransform::translation);
        ((point - listener) * self.scale.as_ref().map_or(Vec3::ONE, |s| s.0.0)).length()
    }
    fn alive(&self, owner: Entity, target: Option<Entity>) -> bool {
        self.entities.contains(owner) && target.is_none_or(|e| self.entities.contains(e))
    }
}

fn admit(
    scene: Option<ResMut<AshfoxSounds>>,
    manifests: Res<Assets<AshfoxGameManifest>>,
    server: Res<AssetServer>,
    space: Space,
    time: Res<Time<Virtual>>,
    output: Option<Res<Assets<SoundSource>>>,
    mut commands: Commands,
) {
    let Some(mut scene) = scene else { return };
    if scene.queue.is_empty() {
        return;
    }
    let manifest = manifests.get(&scene.manifest);
    if manifest.is_none() && matches!(server.load_state(scene.manifest.id()), LoadState::Failed(_))
    {
        scene.queue.clear();
        return;
    }
    for mut sound in std::mem::take(&mut scene.queue) {
        if !space.alive(sound.emitter, sound.target) {
            continue;
        }
        match delivery(
            sound.tick,
            sound.deadline,
            scene.tick,
            manifest.is_some() && !time.is_paused(),
        ) {
            Delivery::Expired => {
                if space.scopes.contains(sound.emitter) {
                    commands.trigger(crate::impact::ImpactExpired(sound.emitter));
                }
                continue;
            }
            Delivery::Wait => {
                scene.queue.push(sound);
                continue;
            }
            Delivery::Play => {}
        }
        let manifest = manifest.unwrap();
        let Some(GameAssetEntry::Sound { id, variants, .. }) = manifest.assets.iter().find(|a| {
            if !matches!(a, GameAssetEntry::Sound { .. }) {
                return false;
            }
            let name = a.id().as_str();
            name == sound.layer.sound || name.strip_prefix("sound.") == Some(&sound.layer.sound)
        }) else {
            commands.trigger(SoundDecision {
                sound,
                admission: Admission::Missing,
                voice: None,
            });
            continue;
        };
        sound.layer.sound = id.as_str().to_owned();
        let names: Vec<_> = variants.iter().map(|v| v["id"].as_str().unwrap()).collect();
        let point = position(sound.point, sound.target, &space.transforms);
        let mut layer = sound.layer.clone();
        layer.gain *= sound.intensity.clamp(0., 1.);
        let distance = space.distance(point, layer.category);
        let id = commands.spawn_empty().id();
        let scope = space.scopes.get(sound.emitter).ok();
        let admission = scene.pool.admit_scoped(
            Voice {
                id,
                emitter: scope.map_or(sound.emitter, |s| s.emitter),
                layer,
                tick: sound.tick,
                distance,
            },
            &names,
            sound.seed,
            scope.map_or(usize::MAX, |s| s.limits[sound.layer.category as usize]),
        );
        let mut voice = None;
        if let Admission::Play { variant, steal } = admission {
            if let Some(old) = steal {
                commands.entity(old).try_despawn();
            }
            let meta = &variants[variant];
            let frames = meta["frames"].as_u64().unwrap() as usize;
            let repeat = meta["playback"]["kind"] == "loop";
            let speed = (sound.layer.cents / 1200.).exp2();
            let loading = if output.is_some() {
                let Some(path) = scene
                    .manifest
                    .path()
                    .and_then(|p| resolve_manifest_relative(p, meta["file"].as_str()?).ok())
                else {
                    scene.pool.release(id);
                    commands.entity(id).despawn();
                    continue;
                };
                Some(server.load(path))
            } else {
                None
            };
            commands.entity(id).insert((
                GlobalTransform::from_translation(point),
                Playing {
                    owner: sound.emitter,
                    target: sound.target,
                    point: sound.point,
                    deadline: sound.deadline,
                    frames,
                    repeat,
                    stream: meta["stream"].as_bool().unwrap_or_default(),
                    speed,
                    remaining: frames as f32 / 48000. / speed,
                    loading,
                    controls: default(),
                },
            ));
            voice = Some(id);
        } else {
            commands.entity(id).despawn();
        }
        commands.trigger(SoundDecision {
            sound,
            admission,
            voice,
        });
    }
}

fn advance(
    scene: Option<ResMut<AshfoxSounds>>,
    space: Space,
    time: Res<Time<Virtual>>,
    mut playing: Query<(Entity, &mut Playing, Has<SpatialAudioSink>, Has<AudioSink>)>,
    mut commands: Commands,
) {
    let mut scene = scene;
    if let Some(scene) = scene.as_mut() {
        scene.pool.prune(|e| space.entities.contains(e));
    }
    for (id, mut state, spatial, plain) in &mut playing {
        let Some(scene) = scene.as_mut() else {
            commands.entity(id).despawn();
            continue;
        };
        let now = scene.tick;
        let Some(voice) = scene.pool.active.iter_mut().find(|v| v.id == id) else {
            commands.entity(id).despawn();
            continue;
        };
        if state.loading.is_none() && !state.repeat && !spatial && !plain && !time.is_paused() {
            state.remaining -= time.delta_secs();
        }
        let expired = state.loading.is_some()
            && delivery(voice.tick, state.deadline, now, false) == Delivery::Expired;
        if expired && space.scopes.contains(state.owner) {
            commands.trigger(crate::impact::ImpactExpired(state.owner));
        }
        if !space.alive(state.owner, state.target) || state.remaining <= 0. || expired {
            scene.pool.release(id);
            commands.entity(id).despawn();
            continue;
        }
        let p = position(state.point, state.target, &space.transforms);
        voice.distance = space.distance(p, voice.layer.category);
        if space.transforms.get(id).is_ok_and(|t| t.translation() != p) {
            commands
                .entity(id)
                .insert(GlobalTransform::from_translation(p));
        }
    }
}

#[derive(bevy::ecs::system::SystemParam)]
struct Output<'w> {
    assets: Option<Res<'w, Assets<AudioSource>>>,
    sources: Option<ResMut<'w, Assets<SoundSource>>>,
    server: Res<'w, AssetServer>,
}

impl Output<'_> {
    fn start(&mut self, state: &mut Playing, spatial: bool, mut entity: EntityCommands) -> bool {
        let Some(handle) = &state.loading else {
            return true;
        };
        let Some(input) = self.assets.as_ref().and_then(|a| a.get(handle)) else {
            return !matches!(self.server.load_state(handle.id()), LoadState::Failed(_));
        };
        let Some(source) =
            SoundSource::new(input, state.frames, state.repeat, state.controls.clone())
        else {
            return false;
        };
        let handle = self.sources.as_mut().unwrap().add(source);
        state.loading = None;
        entity.insert((
            AudioPlayer(handle),
            PlaybackSettings {
                speed: state.speed,
                spatial,
                ..PlaybackSettings::DESPAWN
            },
        ));
        true
    }
}

fn mix(
    scene: Option<ResMut<AshfoxSounds>>,
    time: Res<Time<Virtual>>,
    mut output: Output,
    mut playing: Query<(&mut Playing, Option<&SpatialAudioSink>, Option<&AudioSink>)>,
    acoustics: Query<&Acoustics>,
    mut commands: Commands,
) {
    let Some(mut scene) = scene else { return };
    let scene_tick = scene.tick;
    let pool = &mut scene.pool;
    let impact = pool.active.iter().any(|v| {
        v.layer.category == Bus::Impact
            && playing.get(v.id).is_ok_and(|(s, ..)| s.loading.is_none())
    });
    pool.active.retain(|voice| {
        let Ok((mut state, spatial, plain)) = playing.get_mut(voice.id) else {
            return false;
        };
        let bus = pool.buses[voice.layer.category as usize];
        let level = voice.layer.gain * bus.gain * if impact { bus.duck } else { 1. };
        if voice.layer.category == Bus::UI {
            state.controls.dry(level);
        } else {
            let env = acoustics.get(voice.emitter).copied().unwrap_or_default();
            state
                .controls
                .update(level, voice.distance, env.occlusion, env.room);
        }
        let paused = time.is_paused();
        if let Some(sink) = spatial
            .map(|s| s as &dyn AudioSinkPlayback)
            .or_else(|| plain.map(|s| s as &dyn AudioSinkPlayback))
            && sink.is_paused() != paused
        {
            if paused { sink.pause() } else { sink.play() }
        }
        if !paused
            && voice.tick <= scene_tick
            && !output.start(
                &mut state,
                voice.layer.category != Bus::UI,
                commands.entity(voice.id),
            )
        {
            commands.entity(voice.id).despawn();
            return false;
        }
        true
    });
}
