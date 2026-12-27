//! What stands on the finest tiles. Each kind of model is read and verified once, handed to Bevy
//! through its in-memory asset source and shared by every placement; the look dresses its
//! materials, over the arrays of the world or the textures of the model itself. A tile waits for
//! its models, so it never comes on screen half built.
//!
//! A placement is a scene of its own. Small plants are too many for that, and too many for an
//! entity each: one hidden template per kind is dressed once, and a tile gathers its plants of a
//! kind into one mesh for each part the template shows.

use super::actors::bat::{Bat, Files};
use super::cluster_shape::{self, Shape};
use super::clusters::ClusterAssets;
use super::look::AshfoxRegionalLook;
use super::maps::{MapAssets, MapFiles, read_maps};
use super::playback::{Clip, Timing};
use super::ready::{Uploads, Waiting};
use crate::regional::plugin::{AshfoxRegionalState, AshfoxTileFailed};
use crate::regional::source::RegionalSource;
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::regional::spatial::{SpatialWorld, StructureLeaves, read_spatial};
use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef, RegionalMaps, TileKey};
use ashfox_bevy_foundation::{AshfoxWorldPhase, AssetKey, GlbDecodeLimits, normalize_glb};
use ashfox_bevy_look::interiors::RoomLighting;
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use ashfox_bevy_look::render::AshfoxLookSceneRoot;
use bevy::animation::graph::AnimationGraph;
use bevy::asset::io::embedded::EmbeddedAssetRegistry;
use bevy::asset::{AssetServer, Assets, Handle, LoadState, RenderAssetUsages};
use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::{ChildOf, Children};
use bevy::ecs::system::{Commands, EntityCommands, Query, Res, ResMut, SystemParam};
use bevy::gltf::{Gltf, GltfExtras};
use bevy::log::error;
use bevy::mesh::{Mesh, Mesh3d};
use bevy::prelude::{DetectChanges, DetectChangesMut};
use bevy::state::state_scoped::DespawnOnExit;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use bevy::transform::components::Transform;
use bevy::world_serialization::{WorldAsset, WorldAssetRoot, WorldInstance, WorldInstanceSpawner};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

/// The bytes of a model and of its textures.
type ModelFiles = (
    Vec<u8>,
    Vec<MapFiles>,
    Option<Timing>,
    Option<Shape>,
    Option<Bat>,
    Option<StructureLeaves>,
);

enum Model {
    /// The files on their way and the path they will be handed to Bevy under.
    Reading(Task<Result<ModelFiles, String>>, String),
    Loading(Handle<Gltf>, String, Vec<MapFiles>, Option<Timing>),
    /// The scene that is placed and the file it came from, which names its clips.
    Ready(Handle<WorldAsset>, Handle<Gltf>, Option<Clip>),
    /// Failed for good, and why; its placements stay empty.
    Missing(String),
}

/// A hidden scene of one kind of plant and, once it stands, the mesh entities it shows with their
/// places.
struct Template {
    scene: Entity,
    parts: Option<Vec<(Entity, Transform)>>,
}

/// What every scene of a model is given for the look to dress it.
pub(crate) struct Dress {
    pub(crate) key: AssetKey,
    pub(crate) arrays: Option<AshfoxLayerArrays>,
}

impl Dress {
    pub(crate) fn apply(&self, scene: &mut EntityCommands) {
        let key = self.key.clone();
        scene.insert(AshfoxLookSceneRoot { key });
        if let Some(arrays) = &self.arrays {
            scene.insert(arrays.clone());
        }
    }
}

/// The models of the open world, by archetype.
#[derive(Default)]
pub(crate) struct Models {
    maps: super::maps::Maps,
    lighting: HashMap<usize, RoomLighting>,
    leaves: HashMap<usize, StructureLeaves>,
    switches: HashMap<String, bevy::platform::collections::HashMap<String, bool>>,
    models: HashMap<usize, Model>,
    pub(super) dressed: HashSet<(usize, &'static str)>,
    bats: HashMap<usize, Bat>,
    shapes: HashMap<usize, Shape>,
    /// The `interior.glb` of the buildings near the eye, by archetype.
    insides: HashMap<usize, Model>,
    templates: HashMap<usize, Template>,
    /// A cached exterior failure outlives the tiles that reference it.
    reported: HashSet<String>,
}

/// Archetype, local transform, placement ID and optional shadow owner.
pub(crate) type Placement = (usize, Transform, Option<String>, Option<Entity>);

/// A tile whose meshes exist and whose models are still on their way.
pub(crate) struct Raising {
    pub(crate) root: Entity,
    pub(crate) assets: Waiting,
    pub(crate) wanted: Vec<Placement>,
    /// Archetype of each kind of small plant and the places of its plants, from the root.
    pub(crate) plants: Vec<(usize, Vec<Transform>)>,
    pub(crate) raised: Vec<Entity>,
    /// Whether everything wanted has been spawned.
    pub(crate) stood: bool,
}

async fn read_model(
    targets: Vec<ashfox_bevy_foundation::regional::RegionalTarget>,
    source: RegionalSource,
    file: RegionalFileRef,
    maps: Vec<RegionalMaps>,
    batch: Option<ashfox_bevy_foundation::regional::RegionalBatch>,
    actor: Option<Files>,
    (leaves, spatial): (
        Vec<ashfox_bevy_foundation::regional::RegionalLeaf>,
        Option<RegionalFileRef>,
    ),
) -> Result<ModelFiles, String> {
    let bytes = source.file(&file).await?;
    let maps = read_maps(source.clone(), maps).await?;
    let glb = source
        .acquire(file.sha256, file.bytes, async move {
            AsyncComputeTaskPool::get()
                .spawn(async move {
                    let limits = GlbDecodeLimits::default();
                    let normalized =
                        normalize_glb(&bytes, &file.path, &limits).map_err(|e| e.to_string())?;
                    let timing = Timing::read(&normalized.bytes);
                    Ok((normalized.bytes, timing))
                })
                .await
        })
        .await?;
    let rest = if let Some(file) = spatial {
        let body = read_spatial(&source.file(&file).await?).map_err(|e| e.to_string())?;
        Some(StructureLeaves::bind(&leaves, &body).ok_or("missing leaf frame")?)
    } else {
        None
    };
    let bat = match actor {
        Some(files) => Some(files.read(&source, glb.clone()).await?),
        None => None,
    };
    AsyncComputeTaskPool::get()
        .spawn(async move {
            if !targets.is_empty() || !leaves.is_empty() {
                let container =
                    bevy::gltf::gltf::binary::Glb::from_slice(&glb.0).map_err(|e| e.to_string())?;
                let doc: serde_json::Value =
                    serde_json::from_slice(&container.json).map_err(|e| e.to_string())?;
                if !leaves.is_empty() {
                    let role = if rest.is_some() {
                        "exterior"
                    } else {
                        "interior"
                    };
                    let mut expected: HashSet<_> = leaves
                        .iter()
                        .filter(|l| l.role == role)
                        .map(|l| l.id.as_str())
                        .collect();
                    for node in doc["nodes"].as_array().ok_or("missing nodes")? {
                        if node["extras"]["ashfoxRole"] != "structure_rig" {
                            continue;
                        }
                        let skin = node["skin"].as_u64().ok_or("missing structure skin")? as usize;
                        for joint in doc["skins"][skin]["joints"]
                            .as_array()
                            .ok_or("missing joints")?
                            .iter()
                        {
                            let extras = &doc["nodes"]
                                [joint.as_u64().ok_or("invalid joint")? as usize]["extras"];
                            if extras["ashfoxRole"] != "structure_leaf" {
                                continue;
                            }
                            if !expected
                                .remove(extras["ashfoxId"].as_str().ok_or("missing joint id")?)
                            {
                                return Err("invalid structure joint".into());
                            }
                        }
                    }
                    if !expected.is_empty()
                        || doc["animations"].as_array().is_some_and(|a| !a.is_empty())
                    {
                        return Err("unbound leaf".into());
                    }
                }
                if !targets.iter().all(|t| t.check_geometry(&doc)) {
                    return Err("invalid emitter geometry".to_owned());
                }
            }
            let shape = batch
                .map(|b| cluster_shape::decode(&glb.0, &b).ok_or("invalid prop cluster ranges"))
                .transpose()?;
            let timing = if bat.is_some() { None } else { glb.1 };
            Ok((glb.0.clone(), maps, timing, shape, bat, rest))
        })
        .await
}

/// Starts on one GLB of an archetype, to be handed to Bevy under `name`.
fn start(
    source: &RegionalSource,
    archetype: Option<&RegionalArchetype>,
    role: &str,
    maps: &[RegionalMaps],
    name: String,
) -> Model {
    let file = archetype.and_then(|a| a.files.iter().find(|f| f.role == role));
    let Some(file) = file else {
        return Model::Missing(format!("has no {role}"));
    };
    let file = RegionalFileRef {
        path: file.path.clone(),
        bytes: file.bytes,
        sha256: file.sha256.clone(),
    };
    let batch = archetype
        .filter(|_| role == "exterior.glb")
        .and_then(|a| a.batch.clone());
    let targets = archetype
        .into_iter()
        .flat_map(|a| &a.targets)
        .filter(|t| Some(t.role.as_str()) == role.strip_suffix(".glb"))
        .cloned()
        .collect();
    let actor = match archetype
        .filter(|a| a.behaviour.is_some())
        .map(Files::new)
        .transpose()
    {
        Ok(files) => files,
        Err(why) => {
            error!("regional actor {name}: {why}");
            return Model::Missing(why);
        }
    };
    let leaves = archetype.map(|a| a.leaves.clone()).unwrap_or_default();
    let spatial = archetype
        .filter(|_| !leaves.is_empty() && role == "exterior.glb")
        .and_then(|a| a.files.iter().find(|f| f.role == "spatial.json"))
        .map(|f| RegionalFileRef {
            path: f.path.clone(),
            sha256: f.sha256.clone(),
            bytes: f.bytes,
        });
    let read = read_model(
        targets,
        source.clone(),
        file,
        maps.to_vec(),
        batch,
        actor,
        (leaves, spatial),
    );
    // Bevy can reuse an in-flight request by path even after its last handle was dropped.
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let owner = NEXT.fetch_add(1, Ordering::Relaxed);
    let path = format!("ashfox/regional/{}/{owner}-{name}.glb", source.generation);
    Model::Reading(IoTaskPool::get().spawn(read), path)
}

/// Takes the bytes of a model that will not be loaded out of memory.
fn forget(model: Option<Model>, memory: &EmbeddedAssetRegistry) {
    if let Some(Model::Loading(_, path, ..)) = model {
        memory.remove_asset(Path::new(&path));
    }
}

impl Models {
    pub(super) fn file(&self, at: usize, inside: bool) -> Option<&Handle<Gltf>> {
        let models = if inside { &self.insides } else { &self.models };
        let Model::Ready(_, file, _) = models.get(&at)? else {
            return None;
        };
        Some(file)
    }
    pub(super) fn relight(
        &self,
        id: &str,
        at: usize,
        light: &mut RoomLighting,
        design: &RegionalArchetype,
        meters: f32,
    ) {
        let Some(inside) = &design.interior else {
            return;
        };
        let mut next = RoomLighting::new(light.key.clone(), inside, &design.lights, meters)
            .exterior(design.pivot);
        next.furnished = light.furnished;
        if let Some(rest) = self.leaves.get(&at) {
            next.pose_leaves(rest);
        }
        if let Some(changes) = self.switches.get(id) {
            next.restore(changes);
        }
        *light = next;
    }
    pub(super) fn complete(&self) -> bool {
        self.models
            .values()
            .chain(self.insides.values())
            .all(|m| matches!(m, Model::Ready(..) | Model::Missing(_)))
    }

    pub(super) fn dependencies(&self) -> impl Iterator<Item = (usize, &'static str)> + '_ {
        self.models
            .keys()
            .map(|&i| (i, "exterior.glb"))
            .chain(self.insides.keys().map(|&i| (i, "interior.glb")))
    }

    /// A placement, actor or room shares this exterior.
    pub(crate) fn request(
        &mut self,
        source: &RegionalSource,
        archetypes: &[RegionalArchetype],
        at: usize,
    ) {
        self.models.entry(at).or_insert_with(|| {
            let archetype = archetypes.get(at);
            let maps = archetype.map_or(&[][..], |a| &a.maps);
            start(source, archetype, "exterior.glb", maps, at.to_string())
        });
    }

    /// The interior batches sample the arrays of the world, so they bring no maps.
    pub(crate) fn request_inside(
        &mut self,
        source: &RegionalSource,
        archetypes: &[RegionalArchetype],
        at: usize,
    ) {
        self.insides.entry(at).or_insert_with(|| {
            let name = format!("{at}.interior");
            start(source, archetypes.get(at), "interior.glb", &[], name)
        });
    }

    pub(crate) fn drop_inside(&mut self, at: usize, memory: &EmbeddedAssetRegistry) {
        forget(self.insides.remove(&at), memory);
    }

    /// The scene of a model once it is ready, or why there is none; `None` while it is on its way.
    pub(crate) fn settled(&self, at: usize) -> Option<Result<&Handle<WorldAsset>, &str>> {
        outcome(self.models.get(&at)?)
    }

    /// Hand off the checked texture only once its scene is ready.
    pub(super) fn actor(&mut self, at: usize) -> Option<(&Handle<WorldAsset>, Option<Bat>)> {
        let Model::Ready(scene, ..) = self.models.get(&at)? else {
            return None;
        };
        Some((scene, self.bats.remove(&at)))
    }

    /// As [`Self::settled`], for the interior batches of an archetype.
    pub(crate) fn settled_inside(&self, at: usize) -> Option<Result<&Handle<WorldAsset>, &str>> {
        outcome(self.insides.get(&at)?)
    }

    pub(crate) fn clear(&mut self, commands: &mut Commands) {
        for template in self.templates.values() {
            commands.entity(template.scene).try_despawn();
        }
        for model in self.models.values().chain(self.insides.values()) {
            if let Model::Loading(_, path, ..) = model {
                let path = PathBuf::from(path);
                commands.queue(move |world: &mut bevy::ecs::world::World| {
                    world
                        .resource::<EmbeddedAssetRegistry>()
                        .remove_asset(&path);
                });
            }
        }
        *self = Self::default();
    }

    /// Whether the template of a kind that has a model is ready to be copied; the first call
    /// spawns it.
    fn template(
        &mut self,
        at: usize,
        commands: &mut Commands,
        scenes: &Scenes,
        look: &Dress,
    ) -> bool {
        let Some(Ok(model)) = self.settled(at) else {
            return true;
        };
        let model = WorldAssetRoot(model.clone());
        let template = self.templates.entry(at).or_insert_with(|| {
            let mut scene = commands.spawn((model, Transform::IDENTITY, Visibility::Hidden));
            scene.insert(DespawnOnExit(AshfoxWorldPhase::Active));
            look.apply(&mut scene);
            Template {
                scene: scene.id(),
                parts: None,
            }
        });
        if template.parts.is_none() && scenes.stands(template.scene) {
            template.parts = Some(scenes.parts_under(template.scene));
        }
        template.parts.is_some()
    }

    fn advance(
        &mut self,
        server: &AssetServer,
        memory: &EmbeddedAssetRegistry,
        files: &Assets<Gltf>,
        assets: &mut MapAssets,
        mut graphs: Option<&mut Assets<AnimationGraph>>,
    ) {
        let outside = self.models.iter_mut().map(|(k, v)| (k, v, "exterior.glb"));
        let inside = self.insides.iter_mut().map(|(k, v)| (k, v, "interior.glb"));
        for (&at, model, role) in outside.chain(inside) {
            match model {
                Model::Reading(task, path) => match block_on(poll_once(task)) {
                    Some(Ok((bytes, maps, timing, shape, bat, rest))) => {
                        if let Some(rest) = rest {
                            self.leaves.insert(at, rest);
                        }
                        if let Some(bat) = bat {
                            self.bats.insert(at, bat);
                        }
                        if let Some(shape) = shape {
                            self.shapes.insert(at, shape);
                        }
                        let path = std::mem::take(path);
                        memory.insert_asset(PathBuf::from(&path), Path::new(&path), bytes);
                        let file = server.load(format!("embedded://{path}"));
                        *model = Model::Loading(file, path, maps, timing);
                    }
                    Some(Err(message)) => {
                        error!("[ashfox-bevy] regional model {at}: {message}");
                        *model = Model::Missing(message);
                    }
                    None => {}
                },
                Model::Loading(file, path, maps, timing) => {
                    if !self.dressed.contains(&(at, role)) {
                        continue;
                    }
                    let scene = match server.load_state(file.id()) {
                        LoadState::Failed(error) => Err(error.to_string()),
                        LoadState::Loaded => {
                            let Some(root) = files.get(file.id()) else {
                                continue;
                            };
                            root.scenes
                                .first()
                                .ok_or_else(|| "the model has no scene".to_owned())
                        }
                        _ => continue,
                    };
                    memory.remove_asset(Path::new(path));
                    let result = match scene {
                        Err(message) => Err(message),
                        Ok(scene) if server.is_loaded_with_dependencies(scene.id()) => assets
                            .bind(server, &format!("embedded://{path}"), maps, &mut self.maps)
                            .map(|()| {
                                let clip = timing.and_then(|t| {
                                    t.bind(files.get(file.id())?, graphs.as_deref_mut()?)
                                });
                                Model::Ready(scene.clone(), file.clone(), clip)
                            }),
                        Ok(scene) => {
                            let Some((state, direct, deps)) = server.get_load_states(scene.id())
                            else {
                                continue;
                            };
                            if !state.is_failed() && !direct.is_failed() && !deps.is_failed() {
                                continue;
                            }
                            Err("Bevy cannot load the scene or its dependencies".to_owned())
                        }
                    };
                    *model = result.unwrap_or_else(|message| {
                        self.bats.remove(&at);
                        error!("[ashfox-bevy] regional model {at}: {message}");
                        Model::Missing(message)
                    });
                }
                Model::Ready(..) | Model::Missing(_) => {}
            }
        }
    }

    pub(super) fn fixtures(
        &self,
        entity: &mut EntityCommands,
        design: &RegionalArchetype,
        at: usize,
        building: Entity,
        prop: Option<usize>,
        inside: bool,
    ) {
        let models = if inside { &self.insides } else { &self.models };
        if !design.targets.is_empty()
            && let Some(Model::Ready(_, file, _)) = models.get(&at)
        {
            entity.insert(super::playback::Fixtures {
                file: file.clone(),
                building,
                prop,
                inside,
                targets: design.targets.clone(),
            });
        }
    }

    /// Binds motion only for a model with an authored clip.
    pub(crate) fn play(&self, at: usize, entity: &mut EntityCommands, id: &str, slot: usize) {
        if let Some(Model::Ready(_, _, Some(clip))) = self.models.get(&at) {
            clip.place(entity, id, slot);
        }
    }
}

fn outcome(model: &Model) -> Option<Result<&Handle<WorldAsset>, &str>> {
    match model {
        Model::Ready(handle, ..) => Some(Ok(handle)),
        Model::Missing(message) => Some(Err(message)),
        Model::Reading(..) | Model::Loading(..) => None,
    }
}

#[derive(bevy::ecs::component::Component)]
pub(super) struct Exterior(String, u64);

// Parent and child tiles can both hold the same building. Commit edits before
// either tile leaves and update the other copy even while it is hidden.
pub(super) fn remember_switches(
    mut buildings: Query<(&Exterior, &mut RoomLighting)>,
    mut state: ResMut<AshfoxRegionalState>,
) {
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        let switches = &mut open.picture.models.switches;
        let mut changed = HashSet::new();
        for (Exterior(id, serial), mut light) in &mut buildings {
            if *serial == open.serial
                && light.is_changed()
                && let Some(edits) = light.bypass_change_detection().take_edits()
            {
                switches.insert(id.clone(), edits.clone());
                changed.insert(id.clone());
            }
        }
        if changed.is_empty() {
            continue;
        }
        for (Exterior(id, serial), mut light) in &mut buildings {
            if *serial == open.serial && changed.contains(id) {
                light.restore(&switches[id]);
            }
        }
        for id in changed {
            if switches[&id].is_empty() {
                switches.remove(&id);
            }
        }
    }
}

#[derive(SystemParam)]
pub(crate) struct Scenes<'w, 's> {
    server: Res<'w, AssetServer>,
    files: Res<'w, Assets<Gltf>>,
    pub(crate) memory: Res<'w, EmbeddedAssetRegistry>,
    spawner: Res<'w, WorldInstanceSpawner>,
    pub(crate) look: Res<'w, AshfoxRegionalLook>,
    exteriors: Query<'w, 's, &'static Exterior>,
    extras: Query<'w, 's, &'static GltfExtras>,
    instances: Query<'w, 's, &'static WorldInstance>,
    children: Query<'w, 's, &'static Children>,
    meshes: Query<'w, 's, &'static Mesh3d>,
    places: Query<'w, 's, &'static Transform>,
}

impl Scenes<'_, '_> {
    /// Resolve once when an interior starts spawning. A tile may own several copies of the same model.
    pub(crate) fn backing(&self, tile: Entity, id: &str) -> Option<(Entity, Option<Entity>)> {
        let root = self
            .children
            .get(tile)
            .ok()?
            .iter()
            .copied()
            .find(|&child| {
                self.exteriors
                    .get(child)
                    .is_ok_and(|building| building.0 == id)
            })?;
        // A warm interior can arrive before the replacement exterior has children.
        // Only a spawned scene can establish that a building has no backing.
        if !self.stands(root) {
            return None;
        }
        let pane = self
            .children
            .iter_descendants::<Children>(root)
            .find(|&node| {
                self.extras.get(node).is_ok_and(|extra| {
                    serde_json::from_str::<serde_json::Value>(&extra.value)
                        .is_ok_and(|v| v["ashfoxRole"] == "window_backing")
                })
            });
        Some((root, pane))
    }

    fn meshes_under(&self, root: Entity, waiting: &mut Waiting) {
        let held = self.parts_under(root).into_iter();
        waiting
            .meshes
            .extend(held.filter_map(|(e, _)| self.meshes.get(e).ok().map(|m| m.id())));
    }

    pub(crate) fn stands(&self, entity: Entity) -> bool {
        self.instances
            .get(entity)
            .is_ok_and(|instance| self.spawner.instance_is_ready(**instance))
    }

    /// The mesh entities of a scene, each with its place from the root of the scene.
    fn parts_under(&self, root: Entity) -> Vec<(Entity, Transform)> {
        let mut parts = Vec::new();
        let mut open = vec![(root, Transform::IDENTITY)];
        while let Some((entity, above)) = open.pop() {
            let at = match self.places.get(entity) {
                Ok(place) if entity != root => above * *place,
                _ => above,
            };
            if self.meshes.contains(entity) {
                parts.push((entity, at));
            }
            if let Ok(children) = self.children.get(entity) {
                open.extend(children.iter().map(|&child| (child, at)));
            }
        }
        parts
    }
}

/// One mesh for the plants that show the same part of their model, each in its place.
fn gathered(part: &Mesh, from: Transform, places: &[Transform]) -> Option<Mesh> {
    let mut pieces = places
        .iter()
        .map(|&place| part.clone().try_transformed_by(place * from));
    let mut all = pieces.next()?.ok()?;
    for piece in pieces {
        all.merge(&piece.ok()?).ok()?;
    }
    all.asset_usage = RenderAssetUsages::RENDER_WORLD;
    Some(all)
}

/// Stands the models of waiting tiles and hands the complete ones to the GPU check.
pub(crate) fn raise_models(
    mut commands: Commands,
    scenes: Scenes,
    mut state: ResMut<AshfoxRegionalState>,
    uploads: Res<Uploads>,
    mut shapes: ResMut<Assets<Mesh>>,
    (mut maps, mut cluster_assets): (MapAssets, ClusterAssets),
    mut graphs: Option<ResMut<Assets<AnimationGraph>>>,
) {
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        let serial = open.serial;
        let picture = &mut open.picture;
        // Tile replacements may share references with each other and with a room.
        // Keep actor products and template entities while their batches own them.
        let used = picture
            .resident
            .values()
            .chain(picture.staged.values())
            .flat_map(|t| t.kinds.iter().copied())
            .collect::<HashSet<_>>();
        picture.models.models.retain(|&at, model| {
            if used.contains(&at)
                || picture.interiors.uses(at)
                || picture.models.templates.contains_key(&at)
                || open
                    .index
                    .header
                    .archetypes
                    .get(at)
                    .is_some_and(|a| a.behaviour.is_some())
            {
                return true;
            }
            if let Model::Loading(_, path, ..) = model {
                scenes.memory.remove_asset(Path::new(path));
            }
            false
        });
        picture
            .models
            .lighting
            .retain(|at, _| picture.models.models.contains_key(at));
        picture.models.advance(
            &scenes.server,
            &scenes.memory,
            &scenes.files,
            &mut maps,
            graphs.as_deref_mut(),
        );
        for (at, shape) in picture.models.shapes.drain() {
            if !picture.clusters.contains(at) {
                picture
                    .clusters
                    .add(at, shape, &mut cluster_assets, &mut shapes);
            }
        }
        let look = Dress {
            key: scenes.look.key.clone(),
            arrays: picture.arrays.clone(),
        };
        for (key, tile) in raise(
            open,
            &mut commands,
            &scenes,
            &look,
            &mut shapes,
            &mut cluster_assets,
        ) {
            uploads.wait((serial, key), tile);
        }
    }
}

/// Stands what has its models and answers the tiles that are complete.
fn raise(
    open: &mut OpenWorld,
    commands: &mut Commands,
    scenes: &Scenes,
    look: &Dress,
    shapes: &mut Assets<Mesh>,
    assets: &mut ClusterAssets,
) -> Vec<(TileKey, Waiting)> {
    let index = open
        .pending
        .as_ref()
        .map_or(&open.index, |p| &p.index)
        .clone();
    let header = &index.header;
    let picture = &mut open.picture;
    let mut complete: Vec<TileKey> = Vec::new();
    for (&key, tile) in &mut picture.raising {
        if tile.stood {
            if tile.raised.iter().all(|&e| scenes.stands(e)) {
                complete.push(key);
            }
            continue;
        }
        let placed = tile.wanted.iter().map(|w| w.0);
        let mut kinds = placed.chain(tile.plants.iter().map(|p| p.0));
        if kinds.any(|at| picture.models.settled(at).is_none()) {
            continue;
        }
        let mut grown = true;
        for &(at, _) in &tile.plants {
            grown &= picture.clusters.contains(at)
                || picture.models.template(at, commands, scenes, look);
        }
        if !grown {
            continue;
        }
        let resident = picture
            .staged
            .get_mut(&key)
            .or_else(|| picture.resident.get_mut(&key))
            .unwrap();
        resident.rows = picture.clusters.prepare(
            tile,
            commands,
            resident.origin,
            assets,
            picture.arrays.as_ref(),
            !open.announced && open.stream.required(key),
        );
        for (at, place, id, fixture) in tile.wanted.drain(..) {
            let design = &header.archetypes[at];
            let model = match picture.models.settled(at) {
                Some(Ok(model)) => model,
                Some(Err(why)) => {
                    if let Some(p) = open.pending.as_mut().filter(|p| p.tiles.contains_key(&key)) {
                        p.failure = Some(format!("exterior {at} in {key:?}: {why}"));
                        continue;
                    }
                    if !open.announced && open.stream.required(key) {
                        open.failure = Some(format!("exterior {at} in {key:?}: {why}"));
                    }
                    let driven = design
                        .batch
                        .as_ref()
                        .is_some_and(|b| b.runs.iter().any(|r| r.driver.is_some()));
                    if let Some(id) = id
                        && (design.interior.is_some() || driven)
                    {
                        let message = format!("exterior of {id}: {why}");
                        if picture.models.reported.insert(id) {
                            commands.trigger(AshfoxTileFailed { key, message });
                        }
                    }
                    continue;
                }
                None => unreachable!("all requested models have settled"),
            };
            let model = WorldAssetRoot(model.clone());
            let mut entity = commands.spawn((model, place, ChildOf(tile.root)));
            look.apply(&mut entity);
            if let Some(owner) = fixture {
                entity.insert(ashfox_bevy_look::impact_lights::FixtureCaster(owner));
            }
            if let Some(id) = id {
                picture.models.play(at, &mut entity, &id, 0);
                if let Some(inside) = design.interior.as_ref().filter(|i| !i.rooms.is_empty()) {
                    let light = picture.models.lighting.entry(at).or_insert_with(|| {
                        RoomLighting::new(
                            look.key.clone(),
                            inside,
                            &design.lights,
                            header.block_meters as f32,
                        )
                        .exterior(design.pivot)
                    });
                    let mut placed = light.clone();
                    if let Some(rest) = picture.models.leaves.get(&at) {
                        placed.pose_leaves(rest);
                    }
                    if let Some(changes) = picture.models.switches.get(&id) {
                        placed.restore(changes);
                    }
                    entity.insert(placed);
                    let building = entity.id();
                    picture
                        .models
                        .fixtures(&mut entity, design, at, building, None, false);
                }
                if !design.leaves.is_empty() {
                    entity.insert(LeafRig::new(&id, at, open.serial));
                }
                if design.interior.is_some() {
                    entity.insert((
                        super::live::Placement::new(&id, open.serial, false),
                        Exterior(id, open.serial),
                    ));
                }
            }
            tile.raised.push(entity.id());
        }
        for (at, places) in tile.plants.drain(..) {
            let template = picture.models.templates.get(&at);
            for &(part, from) in template
                .and_then(|t| t.parts.as_ref())
                .into_iter()
                .flatten()
            {
                let shape = scenes
                    .meshes
                    .get(part)
                    .ok()
                    .and_then(|m| shapes.get(m.id()));
                let Some(mesh) = shape.and_then(|m| gathered(m, from, &places)) else {
                    error!("[ashfox-bevy] regional model {at}: its plants cannot be gathered");
                    continue;
                };
                let mut batch = super::pool::Batch {
                    commands,
                    meshes: shapes,
                    device: &assets.device,
                    changes: &assets.changes,
                    config: assets.origin.config(),
                    anchor: assets.origin.anchor_cell(),
                };
                let (slot, id) = picture.pool.upload(
                    &mut batch,
                    key,
                    resident.origin,
                    mesh,
                    super::pool::Surface::Plant(part),
                    (bevy::math::Vec3::ONE, &[]),
                );
                resident.plants.push(slot);
                tile.assets.meshes.push(id);
            }
        }
        tile.stood = true;
    }
    let mut stood = Vec::new();
    for key in complete {
        if let Some(mut tile) = picture.raising.remove(&key) {
            for &entity in &tile.raised {
                scenes.meshes_under(entity, &mut tile.assets);
            }
            stood.push((key, tile.assets));
        }
    }
    stood
}

#[derive(bevy::prelude::Component)]
pub(super) struct LeafRig {
    id: String,
    archetype: usize,
    generation: u64,
    applied: Option<u64>,
    joints: Vec<(Entity, String, Transform)>,
}
impl LeafRig {
    pub(super) fn new(id: &str, archetype: usize, generation: u64) -> Self {
        Self {
            id: id.to_owned(),
            archetype,
            generation,
            applied: None,
            joints: Vec::new(),
        }
    }
}

// Native skinning owns previous joint matrices, dynamic AABBs and every shadow view.
pub(super) fn pose_leaves(
    spatial: Option<Res<SpatialWorld>>,
    mut roots: Query<(&mut LeafRig, Option<&mut RoomLighting>)>,
    parents: Query<&ChildOf>,
    added: Query<(Entity, &GltfExtras), bevy::prelude::Added<GltfExtras>>,
    mut transforms: Query<&mut Transform>,
) {
    use bevy::math::{DMat3, Quat, Vec3};
    for (entity, extra) in &added {
        let Ok(data) = serde_json::from_str::<serde_json::Value>(&extra.value) else {
            continue;
        };
        if data["ashfoxRole"] != "structure_leaf" {
            continue;
        }
        let Some(id) = data["ashfoxId"].as_str() else {
            continue;
        };
        let Some(root) = parents.iter_ancestors(entity).find(|&p| roots.contains(p)) else {
            continue;
        };
        if let Ok(rest) = transforms.get(entity) {
            let (mut rig, _) = roots.get_mut(root).unwrap();
            rig.joints.push((entity, id.to_owned(), *rest));
            rig.applied = None;
        }
    }
    let Some(world) = spatial else { return };
    for (mut rig, light) in &mut roots {
        if rig.generation != world.revision().generation {
            continue;
        }
        let Some((revision, state)) = world.structure_leaves(&rig.id, rig.archetype) else {
            continue;
        };
        if rig.applied == Some(revision) {
            continue;
        }
        for (entity, id, rest) in &rig.joints {
            let Some(leaf) = state.frames.get(id) else {
                continue;
            };
            if let Ok(mut transform) = transforms.get_mut(*entity) {
                let rotation =
                    Quat::from_mat3(&DMat3::from_cols_array_2d(&leaf.delta.basis).as_mat3());
                let offset = Vec3::from_array(leaf.delta.pos.map(|v| v as f32));
                let delta = Transform::from_translation(offset).with_rotation(rotation);
                *transform = if leaf.box_count() == 0 {
                    *rest * delta
                } else {
                    delta * *rest
                };
            }
        }
        if let Some(mut light) = light {
            light.pose_leaves(state);
        }
        rig.applied = Some(revision);
    }
}
