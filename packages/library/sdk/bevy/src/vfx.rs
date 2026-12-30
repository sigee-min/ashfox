//! Native playback of the seeded keys and mesh channels delivered in effect GLBs.

mod draw;

use crate::{AshfoxAnimationCue, AshfoxGameManifest, AshfoxPostSet, AshfoxWorldPhase, CueKind};
use ashfox_bevy_foundation::GameAssetEntry;
use ashfox_bevy_look::post::AshfoxAirMaterial;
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

#[derive(Asset, TypePath)]
struct EffectModel(Handle<Gltf>, String);

#[derive(Default, TypePath)]
struct EffectLoader;
impl bevy::asset::AssetLoader for EffectLoader {
    type Asset = EffectModel;
    type Settings = (u64, String);
    type Error = std::io::Error;
    async fn load(
        &self,
        reader: &mut dyn bevy::asset::io::Reader,
        expected: &Self::Settings,
        context: &mut bevy::asset::LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        if bytes.len() as u64 != expected.0
            || ashfox_bevy_foundation::assets::sha256_hex(&bytes) != expected.1
        {
            return Err(std::io::Error::other("effect integrity"));
        }
        let path = context.path().clone_owned();
        let normalized =
            ashfox_bevy_foundation::normalize_glb(&bytes, &path.to_string(), &Default::default())
                .map_err(std::io::Error::other)?;
        let mut reader = bevy::asset::io::VecReader::new(normalized.bytes);
        let asset = context
            .load_builder()
            .load_value_from_reader::<Gltf>(path, &mut reader)
            .await
            .map_err(|e| std::io::Error::other(e.to_string()))?;
        Ok(EffectModel(
            context.add_loaded_labeled_asset("effect", asset),
            expected.1.clone(),
        ))
    }
}

/// Load through the raw asset source. Effects are verified on demand. Removing or replacing this
/// resource retires its live effects.
#[derive(Resource)]
pub struct AshfoxEffects(pub Handle<AshfoxGameManifest>);

#[derive(Component)]
pub(crate) struct EffectPack(pub AshfoxEffects);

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
/// app.add_plugins((MinimalPlugins, AssetPlugin::default(), AshfoxPlugins));
/// let world = app.world_mut();
/// let pack = world.resource::<AssetServer>().load("manifest.json");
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
///     layer: ActorLayer::FULL,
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
    /// Posed (tip, heel) socket entities for a one-shot weapon trail.
    pub blade: Option<(Entity, Entity)>,
    /// Linear RGB of the weapon trail.
    pub blade_color: Vec3,
    /// Increment on teleport, seek or a discontinuous pose change.
    pub cut: u32,
    /// Receiver and world-space min/max corners of the struck exposed solid box.
    pub receiver: Option<(Entity, Vec3, Vec3)>,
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
            blade: None,
            blade_color: Vec3::ONE,
            cut: 0,
            receiver: None,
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
        || !fx.blade_color.is_finite()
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
    if fx.blade.is_some() || fx.receiver.is_some() {
        entity.insert(Stroke {
            receiver: Receiver::hit(fx, translation, normal, &transforms),
            blade: fx.blade,
            cut: fx.cut,
            poses: default(),
        });
    }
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
        app.add_systems(
            PostUpdate,
            // A newly spawned receiver mesh must be visible on its first scheduled frame.
            draw_surfaces
                .in_set(AshfoxPostSet::SocketConsumers)
                .before(bevy::camera::visibility::VisibilitySystems::VisibilityPropagate),
        );
        app.init_asset::<EffectModel>()
            .register_asset_loader(EffectLoader)
            .init_resource::<Playback>()
            .add_observer(release)
            .add_systems(
                Update,
                (
                    advance.run_if(any_with_component::<Playing>),
                    load.after(crate::impact::deliver)
                        .run_if(any_match_filter::<(With<AshfoxEffect>, Without<Playing>)>),
                )
                    .chain(),
            )
            .add_systems(
                PostUpdate,
                publish
                    .run_if(resource_changed::<Playback>.or_else(
                        any_match_filter::<(
                            With<Playing>,
                            Or<(Changed<GlobalTransform>, Changed<InheritedVisibility>)>,
                        )>,
                    ))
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

fn cue(
    event: On<AshfoxAnimationCue>,
    catalog: Option<Res<AshfoxEffects>>,
    mut commands: Commands,
    managed: Query<(), With<crate::gameplay::entities::EntityPose>>,
) {
    if event.kind != CueKind::Vfx || catalog.is_none() || managed.contains(event.instance) {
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
    model: Handle<EffectModel>,
    digest: String,
    duration: f64,
    mark_start: f64,
    repeat: bool,
}

#[derive(Component)]
struct Playing {
    source: Loading,
    product: Arc<Product>,
    slot: usize,
    cost: usize,
    elapsed: f64,
}

pub(crate) fn playing_one_shot(world: &World, effect: Entity) -> bool {
    world
        .get::<Playing>(effect)
        .is_some_and(|p| !p.source.repeat)
}

// The only changing GPU data is one scalar per live clock. Stable indices let
// different activations batch without changing mesh tags or rebuilding materials.
#[derive(Resource, Default)]
struct Playback {
    next_order: usize,
    instances: usize,
    key_bytes: usize,
    products: HashMap<AssetId<EffectModel>, Weak<Product>>,
    values: Vec<Vec4>,
    free: Vec<usize>,
    buffer: Option<Handle<ShaderBuffer>>,
}

fn release(event: On<Remove<Playing>>, playing: Query<&Playing>, mut clocks: ResMut<Playback>) {
    if let Ok(effect) = playing.get(event.entity) {
        clocks.free.push(effect.slot);
        clocks.instances -= effect.cost;
        if Arc::strong_count(&effect.product) == 1 {
            clocks.products.remove(&effect.source.model.id());
            clocks.key_bytes -= effect.product.key_bytes;
        }
        if clocks.free.len() == clocks.values.len() {
            *clocks = default();
        }
    }
}

// Only additive layers can share fragment work. The other layers still read
// their own clocks and blend normally, including when an owner is hidden.
type AdditiveKey = (AssetId<EffectModel>, [u32; 12], [u32; 3]);

fn publish(
    mut clocks: ResMut<Playback>,
    mut buffers: ResMut<Assets<ShaderBuffer>>,
    effects: Query<(&Playing, &GlobalTransform, &InheritedVisibility)>,
    mut groups: Local<HashMap<AdditiveKey, usize>>,
) {
    let clocks = clocks.bypass_change_detection();
    let Some(mut buffer) = clocks.buffer.as_ref().and_then(|h| buffers.get_mut(h)) else {
        return;
    };
    groups.clear();
    for (effect, pose, visible) in &effects {
        let slot = effect.slot;
        let clock = &mut clocks.values[slot];
        clock.w = 1.;
        if !visible.get() {
            continue;
        }
        let key = (
            effect.source.model.id(),
            pose.affine().to_cols_array().map(f32::to_bits),
            clock.truncate().to_array().map(f32::to_bits),
        );
        let first = *groups.entry(key).or_insert(slot);
        if first != slot {
            clock.w = 0.;
            clocks.values[first].w += 1.;
        }
    }
    buffer.clear();
    buffer.extend_from_slice(&clocks.values);
}

fn advance(
    mut commands: Commands,
    time: Res<Time>,
    catalog: Option<Res<AshfoxEffects>>,
    mut clocks: ResMut<Playback>,
    mut effects: Query<(
        Entity,
        &mut Playing,
        &mut AnimationPlayer,
        Option<&EffectPack>,
    )>,
) {
    for (entity, mut effect, mut player, local) in &mut effects {
        effect.elapsed += time.delta_secs_f64();
        let duration = effect.source.duration;
        if local
            .map(|p| &p.0)
            .or(catalog.as_deref())
            .is_none_or(|c| c.0.id() != effect.source.catalog)
        {
            commands.entity(entity).despawn();
            continue;
        }
        if effect.elapsed >= duration + effect.source.mark_start {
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
    let Some(
        entry @ GameAssetEntry::Vfx {
            model,
            files,
            duration_seconds,
            mark_start_seconds,
            loop_mode,
            ..
        },
    ) = manifest.assets.iter().find(|a| {
        let id = a.id().as_str();
        id == name || id.strip_prefix("vfx.") == Some(name)
    })
    else {
        return Err(format!("Unknown effect {name}"));
    };
    let path = manifest.file(entry, model).ok_or("Missing effect path")?;
    let file = files
        .iter()
        .find(|f| &f.path == model)
        .ok_or("Missing effect file")?;
    let expected = (file.byte_length, file.sha256.clone());
    Ok(Some(Loading {
        catalog: catalog.0.id(),
        digest: file.sha256.clone(),
        model: server
            .load_builder()
            .with_settings(move |s: &mut (u64, String)| *s = expected.clone())
            .load(path),
        duration: *duration_seconds,
        mark_start: *mark_start_seconds,
        repeat: loop_mode == "loop",
    }))
}

type PendingEffect<'a> = (
    Entity,
    &'a AshfoxEffect,
    Option<&'a crate::impact::ImpactVisual>,
    Option<&'a Loading>,
    Option<&'a Stroke>,
    Option<&'a EffectPack>,
);
type EffectSources<'w> = (
    Option<Res<'w, AshfoxEffects>>,
    Res<'w, AssetServer>,
    Res<'w, Assets<AshfoxGameManifest>>,
    Res<'w, Assets<EffectModel>>,
);
fn load(
    mut commands: Commands,
    (catalog, server, manifests, verified): EffectSources,
    requests: Query<PendingEffect, Without<Playing>>,
    clock: crate::impact::ImpactClock,
    impacts: Query<&crate::impact::ImpactPlayback>,
    mut products: Products,
    mut clocks: ResMut<Playback>,
) {
    for (entity, request, impact, pending, stroke, local) in &requests {
        if let Some(impact) = impact {
            let Ok(handle) = impacts.get(impact.0) else {
                commands.entity(entity).despawn();
                continue;
            };
            match clock.delivery(handle.tick, handle.deadline) {
                crate::audio::Delivery::Expired => {
                    commands.trigger(crate::impact::ImpactExpired(impact.0));
                    commands.entity(entity).despawn();
                    continue;
                }
                crate::audio::Delivery::Wait => continue,
                crate::audio::Delivery::Play => {}
            }
        }
        let mut start = || -> Result<(), String> {
            let Some(catalog) = local.map(|p| &p.0).or(catalog.as_deref()) else {
                if pending.is_some() {
                    commands.entity(entity).despawn();
                    return Ok(());
                }
                return Err("No effect manifest mounted".into());
            };
            let mut resolved;
            let source = if let Some(source) = pending {
                source
            } else {
                let Some(source) = resolve(&request.name, catalog, &manifests, &server)? else {
                    return Ok(());
                };
                resolved = source;
                if stroke.and_then(|s| s.receiver.as_ref()).is_none() {
                    resolved.mark_start = 0.;
                }
                &resolved
            };
            if source.catalog != catalog.0.id() {
                commands.entity(entity).despawn();
                return Ok(());
            }
            if !ready(&server, &source.model)? {
                if pending.is_none() {
                    commands.entity(entity).insert(source.clone());
                }
                return Ok(());
            }
            if source.repeat && stroke.is_some() {
                return Err("Impact surfaces require a one-shot effect".into());
            }
            let extra = stroke.map_or(0, Stroke::cost);
            let model = verified
                .get(&source.model)
                .filter(|m| m.1 == source.digest)
                .ok_or("Stale effect model")?;
            let id = source.model.id();
            let product = if let Some(p) = clocks.products.get(&id).and_then(Weak::upgrade) {
                p.check_capacity(clocks.instances + extra)?;
                p
            } else {
                let p = Arc::new(products.prepare(&model.0, &mut clocks, extra)?);
                clocks.key_bytes += p.key_bytes;
                clocks.products.insert(id, Arc::downgrade(&p));
                p
            };
            let slot = clocks.free.last().copied().unwrap_or(clocks.values.len());
            let cost = product.instances + extra;
            clocks.instances += cost;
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
                cost,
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

const TRAIL_STEPS: usize = 16;
const SCAR_PIXELS: [(i32, i32); 9] = [
    (0, 0),
    (-1, 0),
    (1, 0),
    (0, -1),
    (0, 1),
    (-1, 1),
    (1, -1),
    (-2, 1),
    (2, -1),
];

struct Receiver {
    entity: Entity,
    pose: GlobalTransform,
    pixels: Vec<[Vec3; 4]>,
}

impl Receiver {
    fn hit(
        fx: &AshfoxEffect,
        point: Vec3,
        normal: Vec3,
        transforms: &bevy::transform::helper::TransformHelper,
    ) -> Option<Self> {
        let (entity, min, max) = fx.receiver?;
        let pose = transforms.compute_global_transform(entity).ok()?;
        let axis = (0..3).find(|&i| normal[i].abs() == 1.)?;
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        let plane = if normal[axis] > 0. {
            max[axis]
        } else {
            min[axis]
        };
        if !matches!(fx.attach, AshfoxAttach::World)
            || !point.is_finite()
            || !min.is_finite()
            || !max.is_finite()
            || (point[axis] - plane).abs() > 1e-5
            || point.cmplt(min - Vec3::splat(1e-5)).any()
            || point.cmpgt(max + Vec3::splat(1e-5)).any()
        {
            return None;
        }
        let mut pixels = Vec::with_capacity(SCAR_PIXELS.len());
        for (x, y) in SCAR_PIXELS {
            let mut a = (point * 16.).floor();
            a[u] += x as f32;
            a[v] += y as f32;
            a /= 16.;
            // StandardMaterial depth_bias orders transparent draws but does not
            // change the hardware depth test on coplanar block faces.
            a[axis] = plane + normal[axis] * 0.0005;
            let mut b = a;
            b[u] += 1. / 16.;
            let mut d = a;
            d[v] += 1. / 16.;
            if a[u] >= min[u] && a[v] >= min[v] && b[u] <= max[u] && d[v] <= max[v] {
                let mut c = b;
                c[v] = d[v];
                pixels.push([a, b, c, d]);
            }
        }
        Some(Self {
            entity,
            pose,
            pixels,
        })
    }
}

#[derive(Clone, Copy)]
struct BladePose {
    time: f32,
    tip: Vec3,
    heel: Vec3,
}

#[derive(Component)]
struct Stroke {
    receiver: Option<Receiver>,
    blade: Option<(Entity, Entity)>,
    cut: u32,
    poses: std::collections::VecDeque<BladePose>,
}
impl Stroke {
    fn cost(&self) -> usize {
        usize::from(self.blade.is_some()) * TRAIL_STEPS
            + self.receiver.as_ref().map_or(0, |r| r.pixels.len())
    }
    fn sample(&mut self, time: f32, fx: &AshfoxEffect, transforms: &Query<&GlobalTransform>) {
        let Some((tip, heel)) = self.blade else {
            return;
        };
        let (Ok(tip), Ok(heel)) = (transforms.get(tip), transforms.get(heel)) else {
            self.poses.clear();
            return;
        };
        let p = BladePose {
            time,
            tip: tip.translation(),
            heel: heel.translation(),
        };
        if self.cut != fx.cut
            || self.poses.back().is_some_and(|a| {
                time < a.time
                    || time - a.time > 0.1
                    || a.tip.distance_squared(p.tip) > 4.
                    || a.heel.distance_squared(p.heel) > 4.
            })
        {
            self.poses.clear();
        }
        self.cut = fx.cut;
        if self.poses.back().is_some_and(|a| a.time == time) {
            self.poses.pop_back();
        }
        while self.poses.len() > TRAIL_STEPS
            || self.poses.get(1).is_some_and(|a| a.time <= time - 0.1)
        {
            self.poses.pop_front();
        }
        self.poses.push_back(p);
    }
    fn draw(
        &mut self,
        playing: &Playing,
        fx: &AshfoxEffect,
        transforms: &Query<&GlobalTransform>,
        batch: &mut SurfaceBatch,
    ) {
        let t = playing.elapsed as f32;
        let duration = playing.source.duration as f32;
        if let Some(face) = &mut self.receiver {
            if transforms.get(face.entity).ok() != Some(&face.pose) {
                face.pixels.clear();
            }
            let age = playing.elapsed - playing.source.mark_start;
            if age >= 0. {
                let fade = (3. * (1. - age as f32 / duration)).min(1.);
                for (i, p) in face.pixels.iter().enumerate() {
                    let alpha = fade * if i < 5 { 0.88 } else { 0.62 };
                    batch.quad(*p, Vec3::new(0.0168, 0.0086, 0.0052), [alpha; 4]);
                }
            }
        }
        if t >= duration {
            return;
        }
        let fade = (3. * (1. - t / duration)).min(1.);
        self.sample(t, fx, transforms);
        // Test for a pivot inside the blade along the relative socket motion.
        // Use one common heel so a turning sweep cannot fold back on itself.
        let edges = self.poses.iter().zip(self.poses.iter().skip(1));
        let fan = edges.clone().any(|(a, b)| {
            let heel = b.heel - a.heel;
            let turn = b.tip - a.tip - heel;
            let along = turn.dot(heel);
            along < 0. && along + turn.length_squared() > 0.
        });
        let alpha = |s: f32| fade * 0.58 * (1. - (t - s) * 10.).max(0.);
        for (a, b) in edges {
            let mut start = *a;
            if a.time < t - 0.1 {
                let k = (t - 0.1 - a.time) / (b.time - a.time);
                start.tip = a.tip.lerp(b.tip, k);
                start.heel = a.heel.lerp(b.heel, k);
            }
            let mut end = *b;
            let mut colors = [alpha(a.time), alpha(a.time), alpha(b.time), alpha(b.time)];
            if fan {
                let pivot = self.poses.back().unwrap();
                start.heel = pivot.heel;
                end.heel = pivot.heel;
                colors[1..3].fill(alpha(pivot.time));
            }
            batch.quad(
                [start.tip, start.heel, end.heel, end.tip],
                fx.blade_color * fx.intensity,
                colors,
            );
        }
    }
}

#[derive(Default)]
struct SurfaceBatch {
    mesh: Option<(Entity, Handle<Mesh>)>,
    positions: Vec<[f32; 3]>,
    colors: Vec<[f32; 4]>,
}
impl SurfaceBatch {
    fn quad(&mut self, points: [Vec3; 4], tint: Vec3, alpha: [f32; 4]) {
        for i in [0, 1, 2, 0, 2, 3] {
            self.positions.push(points[i].to_array());
            self.colors.push(tint.extend(alpha[i]).to_array());
        }
    }
}
fn draw_surfaces(
    mut commands: Commands,
    mut batch: Local<SurfaceBatch>,
    mut effects: Query<(&Playing, &AshfoxEffect, &mut Stroke)>,
    transforms: Query<&GlobalTransform>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<AshfoxAirMaterial>>,
) {
    use bevy::mesh::{PrimitiveTopology, VertexAttributeValues};
    for (playing, fx, mut stroke) in &mut effects {
        stroke.draw(playing, fx, &transforms, &mut batch);
    }
    if batch.positions.is_empty() {
        if let Some((entity, _)) = batch.mesh.take() {
            commands.entity(entity).try_despawn();
        }
        return;
    }
    let (_, handle) = batch.mesh.get_or_insert_with(|| {
        let mesh = meshes.add(Mesh::new(PrimitiveTopology::TriangleList, default()));
        let material = materials.add(AshfoxAirMaterial {
            extension: default(),
            base: StandardMaterial {
                unlit: true,
                alpha_mode: AlphaMode::Blend,
                cull_mode: None,
                depth_bias: 1.,
                ..default()
            },
        });
        let entity = commands
            .spawn((
                Mesh3d(mesh.clone()),
                MeshMaterial3d(material),
                bevy::camera::visibility::NoFrustumCulling,
                bevy::light::NotShadowCaster,
            ))
            .id();
        (entity, mesh)
    });
    let mut mesh = meshes.get_mut(&*handle).unwrap();
    let positions = mesh.remove_attribute(Mesh::ATTRIBUTE_POSITION);
    let colors = mesh.remove_attribute(Mesh::ATTRIBUTE_COLOR);
    mesh.insert_attribute(
        Mesh::ATTRIBUTE_POSITION,
        std::mem::take(&mut batch.positions),
    );
    mesh.insert_attribute(Mesh::ATTRIBUTE_COLOR, std::mem::take(&mut batch.colors));
    if let Some(VertexAttributeValues::Float32x3(mut p)) = positions {
        p.clear();
        batch.positions = p;
    }
    if let Some(VertexAttributeValues::Float32x4(mut c)) = colors {
        c.clear();
        batch.colors = c;
    }
}
