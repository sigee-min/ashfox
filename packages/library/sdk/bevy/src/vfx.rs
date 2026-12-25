//! Native playback of the seeded keys and mesh channels delivered in effect GLBs.

mod draw;

use crate::{
    AshfoxAnimationCue, AshfoxGameManifest, AshfoxPostSet, AshfoxSocketMap, AshfoxWorldPhase,
    CueKind, SocketId,
};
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

/// Spawn this component on a dedicated entity with a local transform and optional
/// `ChildOf` anchor. Despawn that entity to cancel, including during load.
/// One-shots and failures despawn automatically. Names accept the manifest ID or cue name.
///
/// Socket cues create the same child as explicit playback. Either is cancelled
/// with its anchor, even if loading has not finished. The following example
/// inspects requests without starting a renderer.
///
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
/// let mut sockets = AshfoxSocketMap::new();
/// sockets.insert(SocketId::new("tip").unwrap(), socket);
/// let actor = world.spawn(sockets).id();
/// let direct = world.spawn((AshfoxEffect("flash".into()), ChildOf(socket))).id();
/// for kind in [CueKind::Sound, CueKind::Vfx] {
///     world.trigger(AshfoxAnimationCue {
///         entity: actor,
///         layer: ActorLayer::Base,
///         cycle: 0,
///         time: 0.0,
///         name: "flash".into(),
///         anchor: Some("tip".into()),
///         kind,
///     });
/// }
/// world.flush();
/// let mut effects = world.query::<(&AshfoxEffect, &ChildOf)>();
/// assert_eq!(effects.iter(world).count(), 2);
/// assert!(effects.iter(world).all(|(fx, parent)| fx.0 == "flash" && parent.parent() == socket));
/// world.despawn(actor);
/// assert!(world.get_entity(direct).is_ok());
/// assert_eq!(effects.iter(world).count(), 1);
/// world.despawn(socket);
/// assert_eq!(effects.iter(world).count(), 0);
/// ```
#[derive(Component)]
#[require(Transform, Visibility, DespawnOnExit<AshfoxWorldPhase> = DespawnOnExit(AshfoxWorldPhase::Active))]
pub struct AshfoxEffect(pub String);

/// A requested effect failed to resolve or load.
#[derive(Event, Debug)]
pub struct AshfoxEffectFailed {
    /// Requested ID.
    pub name: String,
    /// Manifest, socket, glTF or recipe error.
    pub reason: String,
}

pub(super) struct EffectsPlugin;

impl Plugin for EffectsPlugin {
    fn build(&self, app: &mut App) {
        app.add_observer(cue);
    }
    fn finish(&self, app: &mut App) {
        if app.get_sub_app(RenderApp).is_none() {
            return;
        }
        draw::install(app);
        app.init_resource::<Playback>()
            .add_observer(release)
            .add_systems(Update, (advance, load).chain())
            .add_systems(PostUpdate, publish.in_set(AshfoxPostSet::SocketConsumers));
    }
}

// The socket map may point outside the actor hierarchy. Either lifetime
// ending cancels playback, including while the model is still loading.
#[derive(Component)]
#[relationship(relationship_target = CuedEffects)]
struct CuedBy(Entity);

#[derive(Component)]
#[relationship_target(relationship = CuedBy, linked_spawn)]
struct CuedEffects(Vec<Entity>);

fn cue(
    event: On<AshfoxAnimationCue>,
    catalog: Option<Res<AshfoxEffects>>,
    sockets: Query<&AshfoxSocketMap>,
    mut commands: Commands,
) {
    if event.kind != CueKind::Vfx || catalog.is_none() {
        return;
    }
    let anchor = if let Some(name) = &event.anchor {
        let Some(entity) = SocketId::new(name.clone())
            .ok()
            .and_then(|id| sockets.get(event.entity).ok()?.resolve(&id).ok())
        else {
            commands.trigger(AshfoxEffectFailed {
                name: event.name.clone(),
                reason: format!("Unresolved socket {name}"),
            });
            return;
        };
        entity
    } else {
        event.entity
    };
    let mut effect = commands.spawn((AshfoxEffect(event.name.clone()), ChildOf(anchor)));
    if anchor != event.entity {
        effect.insert(CuedBy(event.entity));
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
    products: HashMap<AssetId<Gltf>, Weak<Product>>,
    values: Vec<f32>,
    free: Vec<usize>,
    buffer: Option<Handle<ShaderBuffer>>,
}

fn release(event: On<Remove<Playing>>, playing: Query<&Playing>, mut clocks: ResMut<Playback>) {
    if let Ok(effect) = playing.get(event.entity) {
        clocks.free.push(effect.slot);
        if Arc::strong_count(&effect.product) == 1 {
            clocks.products.remove(&effect.source.model.id());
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
        clocks.values[effect.slot] = t;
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
                if let Some(source) = resolve(&request.0, catalog, &manifests, &server)? {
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
                let buffer = clocks
                    .buffer
                    .clone()
                    .unwrap_or_else(|| products.buffers.add(ShaderBuffer::from(vec![0.0f32])));
                let p = Arc::new(products.prepare(&source.model, &buffer)?);
                clocks.buffer = Some(buffer);
                clocks.products.insert(id, Arc::downgrade(&p));
                p
            };
            let slot = clocks.free.last().copied().unwrap_or(clocks.values.len());
            product.check_slot(slot)?;
            clocks.free.pop();
            if slot == clocks.values.len() {
                clocks.values.push(0.0)
            } else {
                clocks.values[slot] = 0.0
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
                name: request.0.clone(),
                reason,
            });
            commands.entity(entity).despawn();
        }
    }
}
