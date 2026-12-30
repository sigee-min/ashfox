use super::{
    graph::{Controls, Cycles},
    room::{ReturnBus, RoomReturn},
    *,
};
use crate::foundation::regional::{
    RegionalRevision,
    acoustics::{RoomProbe, RoomProgram, RoomState},
    spatial::{SpatialAllowance, SpatialWorld},
};
use crate::gameplay::entities::EntityTick;
use crate::{AshfoxAnimationCue, AshfoxGameManifest, CueKind};
use ashfox_bevy_foundation::GameAssetEntry;
use bevy::math::DVec3;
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
            app.add_audio_source::<SoundSource>()
                .add_audio_source::<RoomReturn>();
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
        #[cfg(feature = "client")]
        app.add_systems(Last, bind_beds.before(advance));
        app.init_resource::<EntityTick>()
            .add_observer(cue)
            .add_systems(Last, (advance, admit, sample_room, mix).chain());
    }
}

/// An occurrence owns cancellation while the emitter retains admission history.
#[derive(Component)]
pub(crate) struct SoundScope {
    pub epoch: u64,
    pub emitter: Entity,
    pub limits: [usize; 5],
}

#[derive(Clone, Copy)]
pub(crate) enum SoundClock {
    Host,
    Block(AssetId<AshfoxGameManifest>),
    Feedback,
    Impact,
}

impl SoundClock {
    fn now(self, host: u64, simulation: &EntityTick, occurrence: u64) -> u64 {
        match self {
            Self::Host | Self::Block(_) => host,
            // Fixed feedback is already due and has no loading deadline.
            Self::Feedback => occurrence,
            Self::Impact => simulation.0,
        }
    }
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

/// Bounded mixer with an optional host pack. Regional worlds own their cue assets.
#[derive(Resource, Default)]
pub struct AshfoxSounds {
    manifest: Option<Handle<AshfoxGameManifest>>,
    /// Current voice state and bus controls.
    pub pool: VoicePool,
    /// Optional animation cue policies keyed by authored cue name.
    pub bindings: HashMap<String, Layer>,
    /// Simulation tick, advanced by the host when using deadlines or cooldowns.
    pub tick: u64,
    /// Initial seed for animation occurrences.
    pub seed: u32,
    queue: Vec<(Sound, SoundClock)>,
    room: ListenerRoom,
    #[cfg(feature = "client")]
    bed_listener: Option<Entity>,
}

impl AshfoxSounds {
    /// Mount one game pack.
    pub fn new(manifest: Handle<AshfoxGameManifest>) -> Self {
        Self {
            manifest: Some(manifest),
            ..default()
        }
    }
    pub(crate) fn block(
        &mut self,
        emitter: Entity,
        point: Vec3,
        name: String,
        pack: Option<&Handle<AshfoxGameManifest>>,
    ) {
        let seed = self.seed;
        self.seed = seed.wrapping_add(1);
        self.play_on(
            Sound {
                emitter,
                target: None,
                point,
                layer: Layer::new(name),
                intensity: 1.,
                seed,
                tick: self.tick,
                deadline: u64::MAX,
            },
            pack.map_or(SoundClock::Host, |h| SoundClock::Block(h.id())),
        );
    }
    /// Queue in crossing order. Admission precedes the asynchronous audio load.
    pub fn play(&mut self, sound: Sound) {
        self.play_on(sound, SoundClock::Host);
    }
    pub(crate) fn play_on(&mut self, sound: Sound, clock: SoundClock) {
        self.queue.push((sound, clock));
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
        self.queue.retain(|(s, _)| s.emitter != emitter);
        self.pool.cancel(emitter);
    }
}

fn resolve_sound<'a>(entries: &'a [GameAssetEntry], cue: &str) -> Option<&'a GameAssetEntry> {
    let mut candidate = None;
    let mut ambiguous = false;
    let bare = !cue.contains('.');
    for entry in entries {
        let GameAssetEntry::Sound { id, .. } = entry else {
            continue;
        };
        let name = id.as_str();
        if name == cue {
            return Some(entry);
        }
        if bare && matches!(name.split_once('.'), Some(("sound" | "sfx", suffix)) if suffix == cue)
        {
            ambiguous = candidate.is_some();
            candidate = Some(entry);
        }
    }
    if ambiguous { None } else { candidate }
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
    clock: SoundClock,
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
    blocked: Option<(bool, f64)>,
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
    simulation: Res<'w, EntityTick>,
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
    for (sound, clock) in std::mem::take(&mut scene.queue) {
        let Some(pack) = (match clock {
            SoundClock::Block(id) => Some(id),
            _ => scene.manifest.as_ref().map(Handle::id),
        }) else {
            continue;
        };
        let manifest = manifests.get(pack);
        if manifest.is_none()
            && (matches!(clock, SoundClock::Block(_))
                || matches!(server.load_state(pack), LoadState::Failed(_)))
        {
            continue;
        }
        if !space.alive(sound.emitter, sound.target) {
            continue;
        }
        match delivery(
            sound.tick,
            sound.deadline,
            clock.now(scene.tick, &space.simulation, sound.tick),
            manifest.is_some() && !time.is_paused(),
        ) {
            Delivery::Expired => {
                if matches!(clock, SoundClock::Impact) {
                    commands.trigger(crate::impact::ImpactExpired(sound.emitter));
                }
                continue;
            }
            Delivery::Wait => {
                scene.play_on(sound, clock);
                continue;
            }
            Delivery::Play => {}
        }
        let manifest = manifest.unwrap();
        let Some(entry @ GameAssetEntry::Sound { id, variants, .. }) =
            resolve_sound(&manifest.assets, &sound.layer.sound)
        else {
            commands.trigger(SoundDecision {
                sound,
                admission: Admission::Missing,
                voice: None,
            });
            continue;
        };
        let names = variants.iter().map(|v| v["id"].as_str().unwrap());
        let point = position(sound.point, sound.target, &space.transforms);
        let mut layer = sound.layer.clone();
        layer.sound = id.as_str().to_owned();
        layer.gain *= sound.intensity.clamp(0., 1.);
        let distance = space.distance(point, layer.category);
        let scope = match clock {
            SoundClock::Impact => {
                let Ok(scope) = space.scopes.get(sound.emitter) else {
                    continue;
                };
                Some(scope)
            }
            _ => None,
        };
        let id = commands.spawn_empty().id();
        let admission = scene.pool.admit_scoped(
            Voice {
                id,
                emitter: scope.map_or(sound.emitter, |s| s.emitter),
                layer,
                tick: sound.tick,
                distance,
            },
            names,
            sound.seed,
            scope.map(|s| s.epoch),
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
                let Some(path) = meta["file"]
                    .as_str()
                    .and_then(|file| manifest.file(entry, file))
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
                    clock,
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
                    blocked: None,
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
        let host = scene.tick;
        let Some(voice) = scene.pool.active.iter_mut().find(|v| v.id == id) else {
            commands.entity(id).despawn();
            continue;
        };
        if state.loading.is_none() && !state.repeat && !spatial && !plain && !time.is_paused() {
            state.remaining -= time.delta_secs();
        }
        let expired = state.loading.is_some()
            && delivery(
                voice.tick,
                state.deadline,
                state.clock.now(host, &space.simulation, voice.tick),
                false,
            ) == Delivery::Expired;
        if expired && matches!(state.clock, SoundClock::Impact) {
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
    fn start(
        &mut self,
        state: &mut Playing,
        spatial: bool,
        room: &mut ListenerRoom,
        mut entity: EntityCommands,
    ) -> bool {
        let Some(handle) = &state.loading else {
            return true;
        };
        let Some(input) = self.assets.as_ref().and_then(|a| a.get(handle)) else {
            return !matches!(self.server.load_state(handle.id()), LoadState::Failed(_));
        };
        let Some(source) = SoundSource::new(
            input,
            state.frames,
            state.repeat,
            state.controls.clone(),
            room.bus.clone(),
            &mut room.cycles,
        ) else {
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

#[derive(Default)]
struct ListenerRoom {
    cycles: Cycles,
    bus: Arc<ReturnBus>,
    probe: Option<RoomProbe>,
    revision: Option<RegionalRevision>,
    program: RoomProgram,
    state: RoomState,
    previous: Option<DVec3>,
    last: f64,
    valid: Option<f64>,
    cursor: usize,
}
impl ListenerRoom {
    fn sample(
        &mut self,
        world: &SpatialWorld,
        credit: &mut SpatialAllowance,
        ear: DVec3,
        now: f64,
        regional: Option<&crate::AshfoxRegionalState>,
    ) -> bool {
        let revision = world.revision();
        let replaced = self.revision.as_ref().is_none_or(|r| {
            r.generation != revision.generation
                || r.world != revision.world
                || r.base_digest != revision.base_digest
        });
        if replaced {
            self.program = regional
                .and_then(|r| r.scene())
                .and_then(|bytes| RoomProgram::read(bytes).ok())
                .unwrap_or_default();
            self.probe = Some(RoomProbe::new(world));
            self.previous = None;
        }
        let jump = self.previous.is_none_or(|p| p.distance(ear) > 8.);
        let dt = now - self.last;
        if !jump && dt < 0.1 {
            return false;
        }
        if jump {
            self.valid = None;
        }
        if self.previous.is_none_or(|p| p.distance(ear) >= 0.15) {
            self.previous = Some(ear);
        }
        self.last = now;
        if self.revision.as_ref() != Some(revision) {
            self.revision = Some(revision.clone());
        }
        let mut state = self.probe.as_mut().unwrap().measure(
            world,
            credit,
            ear,
            &self.program,
            regional.and_then(|r| r.index()).map(|i| &i.header),
        );
        if state.confidence == 1. {
            self.valid = Some(now);
        } else if self.valid.is_some_and(|t| now - t <= 0.25) {
            self.state.confidence = state.confidence;
            return true;
        } else {
            state.send = 0.;
        }
        if !jump {
            state.smooth(&self.state, dt);
        }
        self.bus.set(&state);
        self.state = state;
        true
    }
}
#[derive(bevy::ecs::system::SystemParam)]
struct RoomWorld<'w, 's> {
    regional: Option<Res<'w, crate::AshfoxRegionalState>>,
    spatial: Option<Res<'w, SpatialWorld>>,
    credit: Option<ResMut<'w, SpatialAllowance>>,
    returns: Option<ResMut<'w, Assets<RoomReturn>>>,
    outputs: Query<
        'w,
        's,
        (
            Entity,
            &'static AudioPlayer<RoomReturn>,
            Option<&'static AudioSink>,
        ),
    >,
}
fn sample_room(
    scene: Option<ResMut<AshfoxSounds>>,
    space: Space,
    time: Res<Time<Virtual>>,
    mut env: RoomWorld,
    mut playing: Query<&mut Playing>,
    mut commands: Commands,
) {
    let mut output = false;
    for (id, handle, sink) in &env.outputs {
        if scene
            .as_ref()
            .zip(env.returns.as_ref())
            .is_some_and(|(s, assets)| {
                assets
                    .get(&handle.0)
                    .is_some_and(|r| Arc::ptr_eq(&r.0, &s.room.bus))
            })
        {
            output = true;
            if let Some(sink) = sink
                && sink.is_paused() != time.is_paused()
            {
                if time.is_paused() {
                    sink.pause()
                } else {
                    sink.play()
                }
            }
        } else {
            commands.entity(id).try_despawn();
        }
    }
    let Some(scene) = scene else { return };
    let AshfoxSounds { room, pool, .. } = scene.into_inner();
    if !output && let Some(assets) = env.returns.as_mut() {
        commands.spawn((
            AudioPlayer(assets.add(RoomReturn(room.bus.clone()))),
            PlaybackSettings::DESPAWN,
        ));
    }
    let (Some(world), Some(credit), Some(listener)) = (
        env.spatial.as_deref(),
        env.credit.as_deref_mut(),
        space.listeners.iter().next(),
    ) else {
        room.state.send = 0.;
        room.previous = None;
        return;
    };
    let ear = world.world_point(listener.translation().as_dvec3());
    let now = time.elapsed_secs_f64();
    if !room.sample(world, credit, ear, now, env.regional.as_deref()) {
        return;
    }
    let mut remaining = 8;
    for _ in 0..pool.active.len() {
        room.cursor = (room.cursor + 1) % pool.active.len();
        let voice = &pool.active[room.cursor];
        if voice.layer.category == Bus::UI {
            continue;
        }
        let Ok(mut source) = playing.get_mut(voice.id) else {
            continue;
        };
        if source.target.is_some_and(|e| space.listeners.contains(e)) {
            continue;
        }
        let p =
            world.world_point(position(source.point, source.target, &space.transforms).as_dvec3());
        if let Some(blocked) = room
            .probe
            .as_mut()
            .unwrap()
            .obstructed(world, credit, ear, p)
        {
            source.blocked = Some((blocked, now));
        }
        remaining -= 1;
        if remaining == 0 {
            break;
        }
    }
}

fn mix(
    simulation: Res<EntityTick>,
    scene: Option<ResMut<AshfoxSounds>>,
    time: Res<Time<Virtual>>,
    mut output: Output,
    mut playing: Query<(&mut Playing, Option<&SpatialAudioSink>, Option<&AudioSink>)>,
    acoustics: Query<&Acoustics>,
    listeners: Query<(), With<SpatialListener>>,
    mut commands: Commands,
) {
    let Some(scene) = scene else { return };
    let scene_tick = scene.tick;
    let send = scene.room.state.send as f32;
    let AshfoxSounds { room, pool, .. } = scene.into_inner();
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
            let env = acoustics
                .get(voice.emitter)
                .copied()
                .unwrap_or_else(|_| Acoustics {
                    occlusion: if state
                        .blocked
                        .is_some_and(|(b, t)| b && time.elapsed_secs_f64() - t <= 0.25)
                    {
                        1.
                    } else {
                        0.
                    },
                    room: send,
                });
            state
                .controls
                .update(level, voice.distance, env.occlusion, env.room);
        }
        let positional =
            voice.layer.category != Bus::UI && !state.target.is_some_and(|e| listeners.contains(e));
        let paused = time.is_paused();
        if let Some(sink) = spatial
            .map(|s| s as &dyn AudioSinkPlayback)
            .or_else(|| plain.map(|s| s as &dyn AudioSinkPlayback))
            && sink.is_paused() != paused
        {
            if paused { sink.pause() } else { sink.play() }
        }
        if state.loading.is_some()
            && delivery(
                voice.tick,
                state.deadline,
                state.clock.now(scene_tick, &simulation, voice.tick),
                !paused,
            ) == Delivery::Play
            && !output.start(&mut state, positional, room, commands.entity(voice.id))
        {
            commands.entity(voice.id).despawn();
            return false;
        }
        true
    });
}

#[cfg(feature = "client")]
#[derive(Default)]
struct BedVoices {
    active: HashMap<usize, (Entity, Arc<crate::look::ActiveBed>)>,
    shots: HashMap<usize, (i64, std::sync::Weak<crate::look::ActiveBed>)>,
    interval: Option<Arc<[Arc<crate::look::ActiveBed>]>>,
    seconds: f64,
    next_probe: f64,
    scratch: Option<crate::foundation::regional::spatial::SpatialScratch>,
}

#[cfg(feature = "client")]
#[derive(bevy::ecs::system::SystemParam)]
struct BedWorld<'w, 's> {
    look: Option<Res<'w, crate::AshfoxRegionalLook>>,
    plans: Option<Res<'w, crate::AshfoxLookRegistry>>,
    wetness: Option<Res<'w, crate::look::AshfoxWetnessState>>,
    ground: Option<Res<'w, crate::AshfoxRegionalGround>>,
    spatial: Option<Res<'w, SpatialWorld>>,
    credit: Option<ResMut<'w, SpatialAllowance>>,
    ear: Query<'w, 's, (Entity, &'static GlobalTransform), With<SpatialListener>>,
}

#[cfg(feature = "client")]
impl BedWorld<'_, '_> {
    fn surface_distance(&mut self, at: DVec3, reach: f64, voices: &mut BedVoices) -> f64 {
        use crate::foundation::regional::spatial::{Layer, Path, Probe, SpatialQuery};
        let (Some(world), Some(credit)) = (&self.spatial, &mut self.credit) else {
            return f64::INFINITY;
        };
        let q = SpatialQuery {
            origin: at.into(),
            probe: Probe::Capsule {
                axis: [0.; 3],
                radius: reach.max(0.001),
            },
            path: Path::Overlap,
            layers: Some(vec![Layer::Water]),
            limit: usize::MAX,
            exclude: None,
        };
        let scratch = voices.scratch.get_or_insert_with(|| world.scratch());
        let answer = world.query(&q, scratch, credit);
        if answer.status != "hit" {
            return f64::INFINITY;
        }
        answer
            .hits
            .iter()
            .map(|hit| at.distance(hit.point.with_y(hit.interval[1])))
            .fold(f64::INFINITY, f64::min)
    }
}

#[cfg(feature = "client")]
fn bind_beds(
    mut commands: Commands,
    scene: Option<ResMut<AshfoxSounds>>,
    mut env: BedWorld,
    time: Res<Time<Virtual>>,
    mut voices: Local<BedVoices>,
) {
    let Some(mut scene) = scene else {
        for (_, (entity, _)) in voices.active.drain() {
            commands.entity(entity).try_despawn();
        }
        voices.interval = None;
        voices.shots.clear();
        return;
    };
    let plan = env
        .look
        .as_ref()
        .and_then(|look| env.plans.as_ref()?.get(&look.key));
    let now = time.elapsed_secs_f64();
    let seconds = plan.map_or(0., |p| p.seconds);
    let ear = env.ear.iter().next();
    let listener_id = ear.map(|(id, _)| id);
    let jump = scene.bed_listener != listener_id
        || seconds < voices.seconds
        || seconds - voices.seconds > 0.25;
    if jump {
        scene.bed_listener = listener_id;
        voices.shots.clear();
    }
    voices.seconds = seconds;
    let changed = match (plan, &voices.interval) {
        (Some(p), Some(active)) => !Arc::ptr_eq(active, &p.beds),
        (None, None) => return,
        _ => true,
    };
    if !jump && !changed && now < voices.next_probe {
        return;
    }
    voices.next_probe = now + 0.25;
    let mut previous = std::mem::take(&mut voices.active);
    previous.retain(|_, (entity, _)| {
        if !jump
            && (scene.pool.voices().iter().any(|v| v.emitter == *entity)
                || scene.queue.iter().any(|(s, _)| s.emitter == *entity))
        {
            return true;
        }
        scene.cancel(*entity);
        commands.entity(*entity).try_despawn();
        false
    });
    let mut selected = std::collections::BTreeMap::new();
    if let Some(plan) = plan
        && let Some((_, listener)) = ear
    {
        let beds = plan.beds.clone();
        let wind = plan.wind;
        let rain = env
            .wetness
            .as_deref()
            .copied()
            .unwrap_or_else(|| crate::look::AshfoxWetnessState::from_plan(plan))
            .rain_intensity;
        let local = listener.translation();
        let at = env.spatial.as_ref().map_or(local.as_dvec3(), |world| {
            world.world_point(local.as_dvec3())
        });
        let inside = env
            .ground
            .as_ref()
            .and_then(|g| g.sample_vertical_span(at))
            .is_some_and(|span| {
                span.ceiling_y.is_finite() && at.y <= span.ceiling_y && span.sky_access <= 0.
            });
        let water = beds
            .iter()
            .filter_map(|b| b.near_water_meters)
            .reduce(f64::max)
            .map_or(f64::INFINITY, |reach| {
                env.surface_distance(at, reach, &mut voices)
            });
        voices.interval = Some(beds.clone());
        for bed in beds.iter() {
            let gain = bed.gain(at.y, inside, water, rain, wind);
            if gain > 0.002 {
                let entry = selected.entry(bed.id).or_insert((bed, gain));
                if gain > entry.1 {
                    *entry = (bed, gain);
                }
            }
        }
        selected.retain(|id, (bed, _)| {
            bed.interval_s.is_none()
                || previous.contains_key(id)
                || !voices.shots.get(id).is_some_and(|(tick, source)| {
                    *tick == bed.occurrence(seconds) && source.as_ptr() == Arc::as_ptr(bed)
                })
        });
        let mut choices: Vec<_> = selected.into_iter().collect();
        choices.sort_by(|(_, (_, a)), (_, (_, b))| b.total_cmp(a));
        let limit = scene
            .pool
            .limit
            .min(scene.pool.buses[Bus::Ambience as usize].limit);
        choices.truncate(limit);
        // Keep authored ratios and leave headroom for coincident full-scale bed samples.
        let peak = choices
            .iter()
            .map(|(_, (_, gain))| gain)
            .sum::<f32>()
            .max(1.);
        for (id, (bed, gain)) in choices {
            let gain = gain / peak;
            let tick = bed.occurrence(seconds);
            if previous
                .get(&id)
                .is_some_and(|(_, prior)| Arc::ptr_eq(prior, bed))
            {
                let active = previous.remove(&id).unwrap();
                if let Some(v) = scene.pool.active.iter_mut().find(|v| v.emitter == active.0) {
                    v.layer.gain = gain;
                }
                voices.active.insert(id, active);
                continue;
            }
            let emitter = commands.spawn_empty().id();
            let mut layer = Layer::new(&bed.sound);
            layer.category = Bus::Ambience;
            layer.gain = gain;
            let host = scene.tick;
            scene.play(Sound {
                emitter,
                target: listener_id,
                point: local,
                layer,
                intensity: 1.,
                seed: id as u32 ^ tick as u32,
                tick: host,
                deadline: u64::MAX,
            });
            if bed.interval_s.is_some() {
                voices.shots.insert(id, (tick, Arc::downgrade(bed)));
            }
            voices.active.insert(id, (emitter, bed.clone()));
        }
    } else {
        voices.interval = None;
        voices.shots.clear();
    }
    for (_, (entity, _)) in previous {
        scene.cancel(entity);
        commands.entity(entity).try_despawn();
    }
}
