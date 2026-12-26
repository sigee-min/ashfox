//! Native playback of the seeded keys and mesh channels delivered in effect GLBs.

mod draw;

use crate::{AshfoxAnimationCue, AshfoxGameManifest, AshfoxPostSet, AshfoxWorldPhase, CueKind};
use ashfox_bevy_foundation::{GameAssetEntry, resolve_manifest_relative};
use bevy::{
    asset::{DependencyLoadState, LoadState, RecursiveDependencyLoadState},
    prelude::*,
    render::{RenderApp, storage::ShaderBuffer},
    state::state_scoped::DespawnOnExit,
};
use draw::{Product, Products};
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};

/// Insert the game manifest loaded through the client's GLB asset source to enable
/// cue and direct playback. Use the source configured with
/// [`register_ashfox_glb_source`](crate::register_ashfox_glb_source) so the manifest
/// and its compressed models share a root. Removing or replacing this resource
/// retires its live effects.
#[derive(Resource)]
pub struct AshfoxEffects(pub Handle<AshfoxGameManifest>);

/// Space of a resolved effect request.
#[derive(Clone, Copy, Debug)]
pub enum AshfoxAttach {
    /// Capture the anchor origin once, before loading.
    World,
    /// Follow the anchor until it is despawned.
    Local,
}

/// Spawn this component on a dedicated entity. Despawn that entity to cancel during load or playback.
/// One-shots and failures despawn automatically. Names accept the manifest ID or cue name.
///
/// Joint and socket cues attach to the target resolved by the animation player.
/// A cued effect ends with either the actor or the target, even during loading.
/// The following example inspects requests without starting a renderer.
/// ```
/// use ashfox_bevy::*;
/// use bevy::prelude::*;
/// let mut app = App::new();
/// register_ashfox_glb_source(&mut app, "pack", "assets", default());
/// app.add_plugins((MinimalPlugins, AssetPlugin::default(), AshfoxPlugins));
/// let world = app.world_mut();
/// let pack = world.resource::<AssetServer>().load("pack://manifest.json");
/// world.insert_resource(AshfoxEffects(pack));
/// let socket = world.spawn(Transform::default()).id();
/// let actor = world.spawn_empty().id();
/// let direct = world.spawn(AshfoxEffect::new("flash", socket)).id();
/// let hit = || AshfoxEffect { attach: AshfoxAttach::World, normal: Vec3::NEG_X, seed: 4, ..AshfoxEffect::new("flash", socket) };
/// let detached = world.spawn(hit()).id();
/// world.flush();
/// world.get_mut::<Transform>(socket).unwrap().translation = Vec3::X;
/// let cue = |entity, kind| AshfoxAnimationCue {
///     instance: entity,
///     target: Some(socket),
///     world_position: Some(Vec3::ZERO),
///     world_transform: Some(GlobalTransform::IDENTITY),
///     phase: 0.,
///     generation: 1,
///     reason: None,
///     layer: ActorLayer::Base,
///     cue: CuePosition { clip: "cast".into(), cycle: 0, edge: CueEdge::Point },
///     time: 0.0,
///     record: CueRecord {
///         semantic: CueSemantic::VfxTrigger, event_id: "flash".into(), phase: 0.,
///         edge: CueEdge::Point, payload: Default::default(), foot: None,
///         name: "flash".into(), anchor: Some("tip".into()), kind,
///     }.into(),
/// };
/// for kind in [CueKind::Sound, CueKind::Vfx] {
///     world.trigger(cue(actor, kind));
/// }
/// world.flush();
/// let mut effects = world.query::<(&AshfoxEffect, &ChildOf)>();
/// assert_eq!(effects.iter(world).count(), 2);
/// assert!(effects.iter(world).all(|(fx, parent)| fx.name == "flash" && parent.parent() == socket));
/// world.despawn(actor);
/// assert!(world.get_entity(direct).is_ok());
/// assert_eq!(effects.iter(world).count(), 1);
/// let other = world.spawn_empty().id();
/// world.trigger(cue(other, CueKind::Vfx));
/// world.flush();
/// assert_eq!(effects.iter(world).count(), 2);
/// world.despawn(socket);
/// let pose = world.get::<Transform>(detached).unwrap();
/// assert_eq!(pose.translation, Vec3::ZERO);
/// assert!((pose.rotation * Vec3::Y).abs_diff_eq(Vec3::NEG_X, 1e-5));
/// let stale = world.spawn(hit()).id();
/// world.flush();
/// assert!(world.get_entity(stale).is_err());
/// assert!(world.get_entity(other).is_ok());
/// assert_eq!(effects.iter(world).count(), 0);
/// ```
#[derive(Component)]
#[require(Transform, Visibility, DespawnOnExit<AshfoxWorldPhase> = DespawnOnExit(AshfoxWorldPhase::Active))]
pub struct AshfoxEffect {
    /// Manifest ID or cue name.
    pub name: String,
    /// Generational anchor at dispatch.
    pub anchor: Entity,
    /// Placement space.
    pub attach: AshfoxAttach,
    /// Direction of +Y in the selected space.
    pub normal: Vec3,
    /// Deterministic azimuth variation.
    pub seed: u32,
    /// Radians about the normal.
    pub rotation: f32,
    /// Positive uniform size multiplier.
    pub scale: f32,
    /// Linear radiance multiplier.
    pub intensity: f32,
    /// Cyclic hue offset in turns.
    pub hue: f32,
}

impl AshfoxEffect {
    /// A local effect with neutral gain and orientation.
    pub fn new(name: impl Into<String>, anchor: Entity) -> Self {
        Self {
            name: name.into(),
            anchor,
            attach: AshfoxAttach::Local,
            normal: Vec3::Y,
            seed: 0,
            rotation: 0.,
            scale: 1.,
            intensity: 1.,
            hue: 0.,
        }
    }
}

fn place(
    event: On<Add<AshfoxEffect>>,
    requests: Query<&AshfoxEffect>,
    transforms: bevy::transform::helper::TransformHelper,
    mut commands: Commands,
) {
    let Ok(fx) = requests.get(event.entity) else {
        return;
    };
    let mut entity = commands.entity(event.entity);
    let Ok(anchor) = transforms.compute_global_transform(fx.anchor) else {
        entity.despawn();
        return;
    };
    let Some(normal) = fx.normal.try_normalize() else {
        entity.despawn();
        return;
    };
    if !fx.scale.is_finite()
        || fx.scale <= 0.
        || !fx.intensity.is_finite()
        || fx.intensity < 0.
        || !fx.hue.is_finite()
        || !fx.rotation.is_finite()
    {
        entity.despawn();
        return;
    }
    let angle = fx.rotation
        + fx.seed.wrapping_mul(0x9e3779b9) as f32 * (std::f32::consts::TAU / 4294967296.);
    let translation = match fx.attach {
        AshfoxAttach::World => anchor.translation(),
        AshfoxAttach::Local => {
            entity.insert(ChildOf(fx.anchor));
            Vec3::ZERO
        }
    };
    entity.insert(Transform {
        translation,
        rotation: Quat::from_rotation_arc(Vec3::Y, normal) * Quat::from_rotation_y(angle),
        scale: Vec3::splat(fx.scale),
    });
}

/// A requested effect failed to resolve or load.
#[derive(Event, Debug)]
pub struct AshfoxEffectFailed {
    /// Requested ID.
    pub name: String,
    /// Manifest, cue target, glTF or recipe error.
    pub reason: String,
}

pub(super) struct EffectsPlugin;

impl Plugin for EffectsPlugin {
    fn build(&self, app: &mut App) {
        app.add_observer(cue).add_observer(place);
    }
    fn finish(&self, app: &mut App) {
        if app.get_sub_app(RenderApp).is_none() {
            return;
        }
        draw::install(app);
        app.init_resource::<Playback>()
            .add_observer(release)
            .add_systems(
                Update,
                (
                    advance.run_if(any_with_component::<Playing>),
                    load.run_if(any_match_filter::<(With<AshfoxEffect>, Without<Playing>)>),
                )
                    .chain(),
            )
            .add_systems(
                PostUpdate,
                publish
                    .run_if(resource_changed::<Playback>)
                    .in_set(AshfoxPostSet::SocketConsumers),
            );
    }
}

// The resolved target may be outside the actor hierarchy. Either lifetime
// ending cancels playback, including while the model is still loading.
#[derive(Component)]
#[relationship(relationship_target = CuedEffects)]
struct CuedBy(Entity);

#[derive(Component)]
#[relationship_target(relationship = CuedBy, linked_spawn)]
struct CuedEffects(Vec<Entity>);

fn cue(event: On<AshfoxAnimationCue>, catalog: Option<Res<AshfoxEffects>>, mut commands: Commands) {
    if event.kind != CueKind::Vfx || catalog.is_none() {
        return;
    }
    let Some(anchor) = event.target else {
        commands.trigger(AshfoxEffectFailed {
            name: event.name.clone(),
            reason: "Missing resolved animation cue target".into(),
        });
        return;
    };
    let mut effect = commands.spawn(AshfoxEffect::new(event.name.clone(), anchor));
    if anchor != event.instance {
        effect.insert(CuedBy(event.instance));
    }
}

#[derive(Component, Clone)]
struct Loading {
    catalog: AssetId<AshfoxGameManifest>,
    model: Handle<Gltf>,
    duration: f64,
    repeat: bool,
}

#[derive(Component)]
struct Playing {
    source: Loading,
    product: Arc<Product>,
    slot: usize,
    elapsed: f64,
}

// The only changing GPU data is one scalar per live clock. Stable indices let
// different activations batch without changing mesh tags or rebuilding materials.
#[derive(Resource, Default)]
struct Playback {
    next_order: usize,
    instances: usize,
    key_bytes: usize,
    products: HashMap<AssetId<Gltf>, Weak<Product>>,
    values: Vec<Vec4>,
    free: Vec<usize>,
    buffer: Option<Handle<ShaderBuffer>>,
}

fn release(event: On<Remove<Playing>>, playing: Query<&Playing>, mut clocks: ResMut<Playback>) {
    if let Ok(effect) = playing.get(event.entity) {
        clocks.free.push(effect.slot);
        clocks.instances -= effect.product.instances;
        if Arc::strong_count(&effect.product) == 1 {
            clocks.products.remove(&effect.source.model.id());
            clocks.key_bytes -= effect.product.key_bytes;
        }
        if clocks.free.len() == clocks.values.len() {
            *clocks = default();
        }
    }
}

fn publish(clocks: Res<Playback>, mut buffers: ResMut<Assets<ShaderBuffer>>) {
    if let Some(mut buffer) = clocks.buffer.as_ref().and_then(|h| buffers.get_mut(h)) {
        buffer.clear();
        buffer.extend_from_slice(&clocks.values);
    }
}

fn advance(
    mut commands: Commands,
    time: Res<Time>,
    catalog: Option<Res<AshfoxEffects>>,
    mut clocks: ResMut<Playback>,
    mut effects: Query<(Entity, &mut Playing, &mut AnimationPlayer)>,
) {
    for (entity, mut effect, mut player) in &mut effects {
        effect.elapsed += time.delta_secs_f64();
        let duration = effect.source.duration;
        if catalog
            .as_ref()
            .is_none_or(|c| c.0.id() != effect.source.catalog)
        {
            commands.entity(entity).despawn();
            continue;
        }
        if effect.elapsed >= duration {
            if !effect.source.repeat {
                commands.entity(entity).despawn();
                continue;
            }
            effect.elapsed %= duration;
        }
        let t = effect.elapsed as f32;
        if clocks.values[effect.slot].x == t {
            continue;
        }
        clocks.values[effect.slot].x = t;
        if let Some((_, node)) = &effect.product.graph {
            player.play(*node).pause().set_seek_time(t);
        }
    }
}

fn ready<A: Asset>(server: &AssetServer, handle: &Handle<A>) -> Result<bool, String> {
    match server.get_load_states(handle.id()) {
        Some(
            (LoadState::Failed(e), _, _)
            | (_, DependencyLoadState::Failed(e), _)
            | (_, _, RecursiveDependencyLoadState::Failed(e)),
        ) => Err(e.to_string()),
        Some((
            LoadState::Loaded,
            DependencyLoadState::Loaded,
            RecursiveDependencyLoadState::Loaded,
        )) => Ok(true),
        _ => Ok(false),
    }
}

fn resolve(
    name: &str,
    catalog: &AshfoxEffects,
    manifests: &Assets<AshfoxGameManifest>,
    server: &AssetServer,
) -> Result<Option<Loading>, String> {
    if !ready(server, &catalog.0)? {
        return Ok(None);
    }
    let manifest = manifests.get(&catalog.0).ok_or("Manifest unloaded")?;
    let Some(GameAssetEntry::Vfx {
        model,
        duration_seconds,
        loop_mode,
        ..
    }) = manifest.assets.iter().find(|a| {
        let id = a.id().as_str();
        id == name || id.strip_prefix("vfx.") == Some(name)
    })
    else {
        return Err(format!("Unknown effect {name}"));
    };
    let path = resolve_manifest_relative(catalog.0.path().ok_or("Missing manifest path")?, model)
        .map_err(|e| e.to_string())?;
    Ok(Some(Loading {
        catalog: catalog.0.id(),
        model: server.load(path),
        duration: *duration_seconds,
        repeat: loop_mode == "loop",
    }))
}

fn load(
    mut commands: Commands,
    catalog: Option<Res<AshfoxEffects>>,
    server: Res<AssetServer>,
    manifests: Res<Assets<AshfoxGameManifest>>,
    requests: Query<(Entity, &AshfoxEffect, Option<&Loading>), Without<Playing>>,
    mut products: Products,
    mut clocks: ResMut<Playback>,
) {
    for (entity, request, pending) in &requests {
        let mut start = || -> Result<(), String> {
            let Some(catalog) = catalog.as_ref() else {
                if pending.is_some() {
                    commands.entity(entity).despawn();
                    return Ok(());
                }
                return Err("No effect manifest mounted".into());
            };
            let Some(source) = pending else {
                if let Some(source) = resolve(&request.name, catalog, &manifests, &server)? {
                    commands.entity(entity).insert(source);
                }
                return Ok(());
            };
            if source.catalog != catalog.0.id() {
                commands.entity(entity).despawn();
                return Ok(());
            }
            if !ready(&server, &source.model)? {
                return Ok(());
            }
            let id = source.model.id();
            let product = if let Some(p) = clocks.products.get(&id).and_then(Weak::upgrade) {
                p
            } else {
                let p = Arc::new(products.prepare(&source.model, &mut clocks)?);
                clocks.key_bytes += p.key_bytes;
                clocks.products.insert(id, Arc::downgrade(&p));
                p
            };
            let slot = clocks.free.last().copied().unwrap_or(clocks.values.len());
            product.check_capacity(clocks.instances)?;
            clocks.instances += product.instances;
            clocks.free.pop();
            let state = Vec4::new(0., request.intensity, request.hue.rem_euclid(1.) * 3., 0.);
            if slot == clocks.values.len() {
                clocks.values.push(state)
            } else {
                clocks.values[slot] = state
            }
            product.spawn(&mut commands, entity, slot);
            commands.entity(entity).remove::<Loading>().insert(Playing {
                source: source.clone(),
                product,
                slot,
                elapsed: 0.0,
            });
            Ok(())
        };
        if let Err(reason) = start() {
            commands.trigger(AshfoxEffectFailed {
                name: request.name.clone(),
                reason,
            });
            commands.entity(entity).despawn();
        }
    }
}
