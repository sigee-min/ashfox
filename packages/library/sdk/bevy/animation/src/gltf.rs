//! Native binding of one spawned glTF actor. Keep this scene's entities separate from other instances.

use crate::cursor::{PaintPlayback, PaintTracks};
use crate::schema::select_travel;
use crate::*;
use ashfox_bevy_foundation::AssetKey;
pub use ashfox_bevy_foundation::assets::motion::MotionSet;
use bevy::animation::{
    AnimatedBy, AnimationPlayer, AnimationTargetId,
    graph::{AnimationGraph, AnimationGraphHandle},
};
use bevy::asset::Handle;
use bevy::asset::LoadContext;
use bevy::ecs::{
    entity::{EntityMapper, MapEntities},
    lifecycle::Discard,
    world::EntityWorldMut,
};
use bevy::gltf::{
    GltfLoaderSettings,
    extensions::{ErasedGltfExtensionHandler, GltfExtensionHandler, GltfExtensionHandlers},
    gltf as native,
};
use bevy::platform::collections::HashMap;
use bevy::prelude::{
    App, Assets, Commands, Component, Entity, EntityEvent, On, Query, Reflect, ReflectComponent,
    Res, ResMut, With, World,
};
use bevy::world_serialization::{WorldAssetRoot, WorldInstanceReady, WorldInstanceSpawner};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;

/// Opts this scene root into actor binding. Placed scenery owns its own playback.
#[derive(Component)]
pub struct ActorScene;

/// The scene has its own player and targets, or is static and needs none.
#[derive(EntityEvent)]
pub struct ActorSceneReady {
    /// Mounted scene root.
    pub entity: Entity,
}

/// A reference to the same validated clip metadata used for individual playback.
#[derive(Clone)]
pub struct CrowdRig(Arc<Rig>, Arc<HashMap<String, PlaybackCursor>>);

impl CrowdRig {
    /// Immutable source shared by all instances.
    pub fn data(&self) -> &evaluation::Rig {
        &self.0.pose
    }

    fn new(rig: Arc<Rig>) -> Self {
        let clocks = rig
            .clips
            .iter()
            .filter_map(|clip| {
                let layer = rig.schema.automatic_layer(&clip.target_joints)?;
                Some((
                    clip.id.clone(),
                    PlaybackCursor {
                        layer,
                        paint_mask: rig.schema.paint_mask(layer, None),
                        duration: clip.duration,
                        mode: clip.mode,
                        clip_id: Arc::from(clip.id.as_str()),
                        cues: clip.cues.iter().cloned().map(Arc::new).collect(),
                        ..Default::default()
                    },
                ))
            })
            .collect();
        Self(rig, Arc::new(clocks))
    }

    /// Obtain a rig without instantiating a scene or building an animation graph.
    pub fn from_world(world: &World) -> Option<Self> {
        world
            .iter_entities()
            .find_map(|e| e.get::<Binding>().map(|b| Self::new(b.0.clone())))
    }

    /// Resolve the same layer, duration and events as the individual player.
    pub fn clip(&self, action: &str) -> Option<(&ClipSpec, ActorLayer)> {
        let clip = self
            .0
            .clips
            .iter()
            .find(|c| c.actions.iter().any(|a| a == action))?;
        Some((clip, self.1.get(&clip.id)?.layer))
    }

    /// Replace playback only after validation, closing the previous windows first.
    pub fn start(
        &self,
        current: &mut Option<PlaybackCursor>,
        action: &str,
        phase: f32,
        options: &PlayOptions,
        entity: Entity,
        out: &mut Vec<AshfoxAnimationCue>,
    ) -> Result<(), AnimationError> {
        let (clip, layer) = self
            .clip(action)
            .ok_or_else(|| AnimationError::Binding(format!("unknown crowd action {action}")))?;
        if !options.valid_offset(phase) {
            return Err(AnimationError::Binding(
                "Invalid crowd rate or phase".into(),
            ));
        }
        if options.needs_individual() {
            return Err(AnimationError::Binding(
                "Action requires individual playback".into(),
            ));
        }
        let mode = options.clip_mode(clip.mode);
        let travel = select_travel(
            options.extract_travel,
            &clip.travel,
            "Extraction requires locomotion",
        )?;
        let (cycle, time) = mode.offset(phase, clip.duration, layer)?;
        let mut cursor = self.1[&clip.id].clone();
        cursor.paint = current
            .as_mut()
            .and_then(|c| c.paint.take())
            .or_else(|| self.0.paint(entity));
        let mut generation = 1;
        if let Some(mut old) = current.take() {
            cursor.delta = old.take_travel();
            generation = old.generation + 1;
            old.cancel(entity, out);
        }
        cursor.configure_play(mode, options.time_scale, cycle, time, generation, travel);
        cursor.deliver(Some(cursor.position()), phase != 0.);
        cursor.flush(entity, out);
        *current = Some(cursor);
        Ok(())
    }
}

struct Rig {
    pose: Arc<evaluation::Rig>,
    tracks: Arc<PaintTracks>,
    key: GraphCacheKey,
    schema: SkeletonSchema,
    clips: Vec<ClipSpec>,
}

impl Rig {
    fn paint(&self, entity: Entity) -> Option<Box<PaintPlayback>> {
        if self.tracks.is_empty() && !self.pose.has_patches() {
            return None;
        }
        let seed = entity.index_u32().wrapping_mul(0x9e3779b1);
        let ambient = self
            .clips
            .iter()
            .find(|c| c.actions.iter().any(|a| a == "ambient") && self.tracks.contains_key(&c.id))
            .map(|clip| PlaybackCursor {
                duration: clip.duration,
                mode: clip.mode,
                clip_id: Arc::from(clip.id.as_str()),
                time: f64::from(seed) / 4294967296. * f64::from(clip.duration),
                ..Default::default()
            });
        Some(Box::new(PaintPlayback {
            tracks: self.tracks.clone(),
            offset: ambient.as_ref().map_or(0., |a| a.time),
            ambient,
        }))
    }
}

// Bevy remaps the scene entities as it clones this component into each instance.
#[derive(Component, Clone, Reflect)]
#[reflect(opaque)]
#[reflect(Component, Clone)]
#[component(map_entities)]
struct Binding(Arc<Rig>, AshfoxSocketMap, Arc<Path>);

impl MapEntities for Binding {
    fn map_entities<M: EntityMapper>(&mut self, mapper: &mut M) {
        for e in self
            .1
            .joints
            .values_mut()
            .chain(self.1.sockets.values_mut())
        {
            *e = mapper.get_mapped(*e);
        }
    }
}

#[derive(Default)]
struct Loader {
    nodes: HashMap<usize, Entity>,
    pose: Option<Result<Arc<evaluation::Rig>, String>>,
}

impl GltfExtensionHandler for Loader {
    fn dyn_clone(&self) -> Box<dyn ErasedGltfExtensionHandler> {
        Box::<Self>::default()
    }

    fn on_root(&mut self, _: &mut LoadContext, file: &native::Gltf, settings: &GltfLoaderSettings) {
        if settings.load_animations {
            return;
        }
        self.pose = Some(
            serde_json::to_value(file.as_json())
                .map_err(|e| e.to_string())
                .and_then(|doc| {
                    evaluation::read_document(
                        &doc,
                        file.blob.as_deref().unwrap_or_default(),
                        vec![],
                    )
                    .map(Arc::new)
                }),
        );
    }

    fn on_gltf_node(
        &mut self,
        _: &mut LoadContext,
        node: &native::Node,
        entity: &mut EntityWorldMut,
    ) {
        if self.pose.is_some() {
            self.nodes.insert(node.index(), entity.id());
        }
    }

    fn on_scene_completed(
        &mut self,
        context: &mut LoadContext,
        scene: &native::Scene,
        root: Entity,
        world: &mut World,
    ) {
        if self.pose.is_none() {
            return;
        }
        let Some(raw) = scene.extras() else { return };
        let Ok(meta) = serde_json::from_str::<serde_json::Value>(raw.get()) else {
            return;
        };
        let Some(contract) = meta["ashfox"]["rig"]["contract"].as_str() else {
            return;
        };
        match bind(self, contract, world, context.path().path()) {
            Ok(binding) => {
                world.entity_mut(root).insert(binding);
            }
            Err(error) => bevy::log::error!("{}: {error}", context.path()),
        }
    }
}

pub(crate) fn install(app: &mut App) {
    app.init_resource::<GltfExtensionHandlers>()
        .register_type::<Binding>()
        .add_observer(unmount)
        .add_observer(ready);
    app.world()
        .resource::<GltfExtensionHandlers>()
        .0
        .write_blocking()
        .push(Box::<Loader>::default());
}

fn unmount(
    event: On<Discard<WorldAssetRoot>>,
    roots: Query<(), With<ActorScene>>,
    mut commands: Commands,
) {
    if roots.contains(event.entity) {
        commands.entity(event.entity).try_remove::<(
            AshfoxAnimationActor,
            MotionBinding,
            AshfoxSocketMap,
            AnimationPlayer,
            AnimationGraphHandle,
        )>();
    }
}

fn ready(
    event: On<WorldInstanceReady>,
    roots: Query<(), With<ActorScene>>,
    spawner: Res<WorldInstanceSpawner>,
    bindings: Query<(Entity, &Binding)>,
    mut cache: ResMut<AshfoxGraphCache>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
    mut commands: Commands,
) -> bevy::ecs::error::Result {
    let entity = event.entity;
    if !roots.contains(entity) {
        return Ok(());
    }
    let members = || spawner.iter_instance_entities(event.instance_id);

    if let Some((source, Binding(rig, sockets, path))) =
        members().find_map(|e| bindings.get(e).ok())
    {
        commands.entity(source).remove::<Binding>();
        if rig.clips.is_empty()
            && !rig
                .pose
                .joints
                .iter()
                .any(|j| j.data.get("motionChannels").is_some())
        {
            commands.entity(entity).insert(sockets.clone());
            commands.trigger(ActorSceneReady { entity });
            return Ok(());
        }
        let key = cache.register(
            rig.key.clone(),
            || (rig.schema.clone(), rig.clips.clone(), rig.pose.clone()),
            &mut graphs,
        )?;
        let handle = shared_actor_graph_handle(&mut cache, &key)?;
        for &e in sockets.joints.values() {
            commands
                .entity(e)
                .remove::<AnimationPlayer>()
                .insert(AnimatedBy(entity));
        }
        let mut actor = AshfoxAnimationActor::new(key);
        actor.paint = rig.paint(entity);
        commands.entity(entity).insert((
            actor,
            MotionBinding {
                base: rig.clone(),
                held: Vec::new(),
                scene: path.clone(),
            },
            AnimationPlayer::default(),
            handle,
            sockets.clone(),
        ));
    }
    commands.trigger(ActorSceneReady { entity });
    Ok(())
}

fn bind(
    loader: &Loader,
    contract: &str,
    world: &mut World,
    path: &Path,
) -> Result<Binding, AnimationError> {
    let pose = loader
        .pose
        .clone()
        .ok_or_else(|| AnimationError::Binding("missing rig".into()))?
        .map_err(AnimationError::Binding)?;
    let mut sockets = AshfoxSocketMap::from_rig(pose.clone(), |i| loader.nodes.get(&i).copied())?;
    let mut joints = Vec::new();
    let invalid = |e: serde_json::Error| AnimationError::Binding(e.to_string());
    for j in &pose.joints {
        let entity = *loader
            .nodes
            .get(&j.node)
            .ok_or_else(|| AnimationError::Binding("missing scene node".into()))?;
        if let Some(id) = &j.id {
            let target_id = AnimationTargetId::from_iter([id.as_str()]);
            world.entity_mut(entity).insert(target_id);
            sockets.joints.insert(id.clone(), entity);
            joints.push(JointDef {
                rest: j.rest,
                binding: serde_json::from_value(j.data.clone()).map_err(invalid)?,
                target_id,
            });
        }
    }
    let schema = SkeletonSchema::new(joints)?;
    let archetype = AssetKey::new(contract).map_err(|e| AnimationError::Binding(e.to_string()))?;
    Ok(Binding(
        Arc::new(bind_rig(pose, schema, archetype)?),
        sockets,
        path.into(),
    ))
}

fn bind_rig(
    pose: Arc<evaluation::Rig>,
    mut schema: SkeletonSchema,
    archetype: AssetKey,
) -> Result<Rig, AnimationError> {
    let invalid = |e: serde_json::Error| AnimationError::Binding(e.to_string());
    let mut paint_masks = BTreeMap::new();
    let mut tracks = PaintTracks::new();
    let mut clips = Vec::with_capacity(pose.clips.len());
    let joint_id = |i: usize| -> Result<&String, AnimationError> {
        pose.joints[i]
            .id
            .as_ref()
            .ok_or_else(|| AnimationError::Binding("missing target".into()))
    };
    for clip in &pose.clips {
        let mut targets = Vec::new();
        for i in clip
            .tracks
            .iter()
            .map(|t| t.joint)
            .chain(clip.paint.iter().map(|p| p.0))
        {
            let id = joint_id(i)?;
            if !targets.contains(id) {
                targets.push(id.clone());
            }
        }
        for (i, choice, keys) in &clip.paint {
            let evaluation::PaintTarget::Bound(choice) = choice else {
                return Err(AnimationError::Binding("unbound expression".into()));
            };
            *paint_masks.entry(joint_id(*i)?.clone()).or_insert(0) |= choice.mask;
            tracks
                .entry(clip.name.clone())
                .or_default()
                .push((*choice, keys.clone()));
        }
        let extras = &clip.extras;
        let cues: Vec<CueRecord> = extras
            .get("ashfoxCues")
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()
            .map_err(invalid)?
            .unwrap_or_default();
        clips.push(ClipSpec {
            id: clip.name.clone(),
            actions: clip.actions.clone(),
            duration: clip.duration as f32,
            mode: serde_json::from_value(extras["ashfoxLoop"].clone()).map_err(invalid)?,
            purpose: serde_json::from_value(extras["ashfoxPurpose"].clone()).map_err(invalid)?,
            travel: serde_json::from_value(extras["ashfoxTravel"].clone()).map_err(invalid)?,
            target_joints: targets,
            cues,
            tracks: clip.tracks.clone(),
        });
    }
    schema.paint_masks = paint_masks.into_iter().collect();
    let key = GraphCacheKey::new(archetype, &schema, &pose);
    Ok(Rig {
        key,
        schema,
        clips,
        tracks: Arc::new(tracks),
        pose,
    })
}

#[derive(Component)]
// Pin both the path and the decoded generation while hot reload stages its replacement.
struct MotionBinding {
    base: Arc<Rig>,
    scene: Arc<Path>,
    held: Vec<(Handle<MotionSet>, MotionSet)>,
}

/// Atomically replace an actor's loaded sets. Include any playing or fading set
/// until its transition finishes. An empty slice releases all optional sets.
/// Handles keep immutable samples alive through the last actor using them.
pub fn set_motions(
    world: &mut World,
    entity: Entity,
    sets: &[Handle<MotionSet>],
) -> Result<(), AnimationError> {
    let fail = |s: &str| AnimationError::Binding(s.into());
    let binding = world
        .get::<MotionBinding>(entity)
        .ok_or_else(|| fail("no motion binding"))?;
    let base = &binding.base;
    let mut pose = (*base.pose).clone();
    let assets = world.resource::<Assets<MotionSet>>();
    let mut owners = std::collections::HashSet::new();
    let mut held = Vec::with_capacity(sets.len());
    for handle in sets {
        let set = assets
            .get(handle)
            .ok_or_else(|| fail("motion not loaded"))?;
        if !set.accepts_scene(&binding.scene) {
            return Err(fail("motion unavailable for this model"));
        }
        if !owners.insert(&set.record.id) {
            return Err(fail("duplicate motion set"));
        }
        pose.attach(&set.rig).map_err(AnimationError::Binding)?;
        held.push((handle.clone(), set.clone()));
    }
    let rig = bind_rig(
        Arc::new(pose),
        base.schema.clone(),
        base.key.archetype.clone(),
    )?;
    let mut query = world.query::<(
        &mut AshfoxAnimationActor,
        &mut AnimationPlayer,
        &mut AnimationGraphHandle,
        &mut MotionBinding,
    )>();
    world.resource_scope(|world, mut cache: bevy::prelude::Mut<AshfoxGraphCache>| {
        world.resource_scope(
            |world, mut graphs: bevy::prelude::Mut<Assets<AnimationGraph>>| {
                let (mut actor, mut player, mut handle, mut binding) = query
                    .get_mut(world, entity)
                    .map_err(|_| fail("actor unavailable"))?;
                let old = cache
                    .get(actor.graph_key())
                    .ok_or_else(|| fail("missing actor graph"))?;
                for slot in &actor.slots {
                    for name in [&slot.clip_name, &slot.outgoing_name].into_iter().flatten() {
                        let i = old.clip_index(name).ok_or_else(|| fail("missing action"))?;
                        let clip = &old.pose.clips[i];
                        let owner =
                            |m: &MotionSet| m.record.clips.iter().any(|r| r.clip_id == clip.name);
                        if let Some((_, active)) = binding.held.iter().find(|(_, m)| owner(m))
                            && !held
                                .iter()
                                .any(|(_, m)| m.record.file.sha256 == active.record.file.sha256)
                        {
                            return Err(fail("cannot replace a playing motion"));
                        }
                        if !rig.pose.clips.iter().any(|c| {
                            c.name == clip.name
                                && c.actions.contains(name)
                                && c.duration == clip.duration
                                && c.extras == clip.extras
                        }) {
                            return Err(fail("cannot remove a playing motion"));
                        }
                    }
                }
                let mut paint = rig.paint(entity);
                if let (Some(old), Some(next)) = (
                    actor.paint.as_ref().and_then(|p| p.ambient.as_ref()),
                    paint.as_mut().and_then(|p| p.ambient.as_mut()),
                ) && old.clip_id == next.clip_id
                {
                    next.time = old.time;
                    next.cycle = old.cycle;
                }
                let fresh = cache.get(&rig.key).is_none();
                let key =
                    cache.register(rig.key, || (rig.schema, rig.clips, rig.pose), &mut graphs)?;
                let new = cache.get(&key).unwrap();
                let mut next = AnimationPlayer::default();
                let nodes = actor
                    .slots
                    .iter()
                    .enumerate()
                    .map(|(layer, slot)| {
                        let mut remap = |name: &Option<String>,
                                         node: Option<_>,
                                         index|
                         -> Result<_, AnimationError> {
                            let (Some(name), Some(node)) = (name, node) else {
                                return Ok(None);
                            };
                            let target = new
                                .node_index(ActorLayer(layer), name, index)
                                .ok_or_else(|| fail("incompatible motion mask"))?;
                            let state = player
                                .animation(node)
                                .ok_or_else(|| fail("missing playing node"))?;
                            *next.play(target) = *state;
                            Ok(Some(target))
                        };
                        Ok((
                            remap(&slot.clip_name, slot.active_node, slot.slot_index)?,
                            remap(&slot.outgoing_name, slot.outgoing_node, 1 - slot.slot_index)?,
                        ))
                    })
                    .collect::<Result<Vec<_>, AnimationError>>()
                    .inspect_err(|_| {
                        if fresh {
                            graphs.remove(&cache.get(&key).unwrap().handle);
                            cache.remove_if_unused(&key);
                        }
                    })?;
                *handle = shared_actor_graph_handle(&mut cache, &key)?;
                cache.release(actor.graph_key());
                cache.remove_if_unused(actor.graph_key());
                actor.graph_key = key;
                actor.paint = paint;
                for (slot, (incoming, outgoing)) in actor.slots.iter_mut().zip(nodes) {
                    slot.active_node = incoming;
                    slot.outgoing_node = outgoing;
                }
                *player = next;
                binding.held = held;
                Ok(())
            },
        )
    })
}
