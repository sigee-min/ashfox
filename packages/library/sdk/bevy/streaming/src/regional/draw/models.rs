//! What stands on the finest tiles. Each kind of model is read and verified once, handed to Bevy
//! through its in-memory asset source and shared by every placement; the look dresses its
//! materials, over the arrays of the world or the textures of the model itself. A tile waits for
//! its models, so it never comes on screen half built.
//!
//! Residual plants instance the mesh and material of a hidden template per kind.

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
use ashfox_bevy_foundation::regional::{
    RegionalArchetype, RegionalFileRef, RegionalFragment, RegionalMaps, TileKey,
};
use ashfox_bevy_foundation::{AshfoxWorldPhase, AssetKey, GlbDecodeLimits, normalize_glb};
use ashfox_bevy_look::interiors::RoomLighting;
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use ashfox_bevy_look::render::AshfoxLookSceneRoot;
use ashfox_bevy_look::{AshfoxGlassMaterial, AshfoxWaterMaterial, AshfoxWetMaterial};
use bevy::animation::graph::AnimationGraph;
use bevy::asset::io::embedded::EmbeddedAssetRegistry;
use bevy::asset::{AssetServer, Assets, Handle, LoadState};
use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::{ChildOf, Children};
use bevy::ecs::system::{Commands, EntityCommands, Query, Res, ResMut, SystemParam};
use bevy::gltf::{Gltf, GltfExtras};
use bevy::log::error;
use bevy::mesh::{Mesh, Mesh3d};
use bevy::pbr::{MeshMaterial3d, StandardMaterial};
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
    pub(super) dressed: HashSet<usize>,
    bats: HashMap<usize, Bat>,
    shapes: HashMap<usize, Shape>,
    fragments: HashMap<(usize, String), Model>,
    pub(super) surfaces: HashSet<(usize, String)>,
    reserved: HashMap<(usize, String), u64>,
    buildings: HashMap<Entity, Building>,
    prepared: Option<crate::regional::voxels::Cover>,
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
    batch: Option<(
        ashfox_bevy_foundation::regional::RegionalBatch,
        Option<ashfox_bevy_foundation::assets::game::PackBlock>,
    )>,
    actor: Option<Files>,
    (leaves, spatial, fragment): (
        Vec<ashfox_bevy_foundation::regional::RegionalLeaf>,
        Option<RegionalFileRef>,
        Option<String>,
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
            if !targets.is_empty() || fragment.is_some() {
                let container =
                    bevy::gltf::gltf::binary::Glb::from_slice(&glb.0).map_err(|e| e.to_string())?;
                let doc: serde_json::Value =
                    serde_json::from_slice(&container.json).map_err(|e| e.to_string())?;
                if fragment.is_some() {
                    let mut expected: HashSet<_> = leaves
                        .iter()
                        .filter(|l| l.fragment == fragment)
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
                .map(|(b, block)| {
                    cluster_shape::decode(&glb.0, &b, block.as_ref())
                        .ok_or("invalid prop cluster ranges")
                })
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
    near: Option<&RegionalFragment>,
    maps: &[RegionalMaps],
    name: String,
) -> Model {
    let Some(a) = archetype else {
        return Model::Missing("unknown archetype".into());
    };
    let fragment = near.or_else(|| a.fragments.as_ref()?.distant.first());
    let file = if let Some(f) = fragment {
        f.file.clone()
    } else if let Some(f) = a.files.iter().find(|f| f.role == "exterior.glb") {
        RegionalFileRef {
            path: f.path.clone(),
            bytes: f.bytes,
            sha256: f.sha256.clone(),
            parts: None,
        }
    } else {
        return Model::Missing("missing model geometry".into());
    };
    let batch = a.batch.clone().filter(|_| near.is_none()).map(|b| {
        let block = source
            .blocks
            .iter()
            .find(|block| block.name == a.id)
            .cloned();
        (b, block)
    });
    let id = fragment.map(|f| f.id.clone());
    let targets = a
        .targets
        .iter()
        .filter(|t| t.fragment == id)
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
        .filter(|_| !leaves.is_empty() && near.is_none())
        .and_then(|a| a.files.iter().find(|f| f.role == "spatial.json"))
        .map(|f| RegionalFileRef {
            parts: None,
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
        (leaves, spatial, id),
    );
    // Bevy can reuse an in-flight request by path even after its last handle was dropped.
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let owner = NEXT.fetch_add(1, Ordering::Relaxed);
    let path = format!("ashfox/regional/{}/{owner}-{name}.glb", source.generation);
    Model::Reading(IoTaskPool::get().spawn(read), path)
}

struct Building {
    name: String,
    at: usize,
    live: Option<FragmentSet>,
    pending: Option<FragmentSet>,
}

struct FragmentSet {
    ids: std::collections::BTreeSet<String>,
    roots: Vec<Entity>,
}

fn stage_fragments(open: &mut OpenWorld, commands: &mut Commands, scenes: &Scenes, look: &Dress) {
    let Some(cover) = open.incoming.as_ref().map(|c| &c.0).or(open.cover.as_ref()) else {
        return;
    };
    if open
        .rejected
        .as_ref()
        .is_some_and(|(failed, _)| failed == cover)
    {
        return;
    }
    let models = &mut open.picture.models;
    let count = models.buildings.len();
    models
        .buildings
        .retain(|root, _| scenes.exteriors.contains(*root));
    if count != models.buildings.len() {
        models.prepared = None;
    }
    if models.prepared.as_ref() == Some(cover) {
        return;
    }
    models.prepared = None;
    let mut keep = HashSet::new();
    let mut complete = true;
    let header = &open.index.header;
    let mut buildings = std::mem::take(&mut models.buildings);
    let result = (|| {
        for (&building, b) in &mut buildings {
            let design = &header.archetypes[b.at];
            let list = design.fragments.as_ref().ok_or("missing fragment list")?;
            let ids = cover
                .parts
                .get(&b.name)
                .map(|r| r.1.clone())
                .unwrap_or_default();
            for id in b.live.iter().flat_map(|s| &s.ids).chain(&ids) {
                keep.insert((b.at, id.clone()));
            }
            if b.pending.as_ref().is_some_and(|group| group.ids != ids) {
                for e in b.pending.take().unwrap().roots {
                    commands.entity(e).try_despawn();
                }
            }
            if b.live.as_ref().is_some_and(|s| s.ids == ids) && open.incoming.is_none() {
                if let Some(p) = b.pending.take() {
                    for e in p.roots {
                        commands.entity(e).try_despawn();
                    }
                }
                continue;
            }
            if let Some(p) = &b.pending {
                complete &= p.roots.iter().all(|&root| scenes.stands(root));
                continue;
            }
            let mut ready = scenes.stands(building);
            for id in &ids {
                let key = (b.at, id.clone());
                let f = list
                    .exterior
                    .iter()
                    .chain(&list.interior)
                    .find(|f| &f.id == id)
                    .ok_or("invalid fragment")?;
                if !models.fragments.contains_key(&key) {
                    if !open.stream.hold(f.file.bytes) {
                        return Err("insufficient fragment budget".to_owned());
                    }
                    models.reserved.insert(key.clone(), f.file.bytes);
                    let model = start(&open.source, Some(design), Some(f), &[], b.at.to_string());
                    models.fragments.insert(key.clone(), model);
                }
                match outcome(&models.fragments[&key]) {
                    Some(Ok(_)) => {}
                    Some(Err(e)) => return Err(format!("{id}: {e}")),
                    None => ready = false,
                }
            }
            complete = false;
            if !ready {
                continue;
            }
            let mut roots = Vec::new();
            for id in &ids {
                let model = &models.fragments[&(b.at, id.clone())];
                let Some(Ok(scene)) = outcome(model) else {
                    unreachable!()
                };
                let mut entity = commands.spawn((
                    WorldAssetRoot(scene.clone()),
                    ChildOf(building),
                    Transform::IDENTITY,
                    Visibility::Hidden,
                ));
                look.apply(&mut entity);
                models.fixtures(&mut entity, design, b.at, building, None, Some(id));
                roots.push(entity.id());
            }
            b.pending = Some(FragmentSet { ids, roots });
        }
        Ok(())
    })();
    models.buildings = buildings;
    if let Err(why) = result {
        let why = format!("structure fragment: {why}");
        // A building can enter after the voxel cover that selected its fragments.
        if open.announced {
            open.rejected = Some((cover.clone(), why));
            open.incoming = None;
        } else {
            open.failure = Some(why);
        }
        return;
    }
    models.fragments.retain(|key, model| {
        if keep.contains(key) {
            return true;
        }
        if let Model::Loading(_, path, ..) = model {
            scenes.memory.remove_asset(Path::new(path));
        }
        open.stream.free(models.reserved.remove(key).unwrap());
        false
    });
    models.prepared = complete.then(|| cover.clone());
}

impl Models {
    pub(super) fn ready_for(&self, cover: &crate::regional::voxels::Cover) -> bool {
        self.buildings.is_empty() || self.prepared.as_ref() == Some(cover)
    }
    pub(super) fn publish(
        &mut self,
        ecs: &mut bevy::prelude::World,
        live: &crate::regional::voxels::Resident,
        pages: &mut super::voxel::Picture,
        header: &ashfox_bevy_foundation::regional::RegionalHeader,
    ) -> Result<(), ashfox_voxel_core::Error> {
        for b in self.buildings.values() {
            let Some(next) = &b.pending else { continue };
            if header.archetypes[b.at].voxels.is_none() {
                continue;
            }
            for (id, &root) in next.ids.iter().zip(&next.roots) {
                let file = self
                    .file(b.at, id)
                    .ok_or(ashfox_voxel_core::Error::Unavailable)?;
                super::trim::partition(ecs, pages, live, root, file, (b.at, id), &b.name)?;
            }
        }
        let mut changed = false;
        for (&building, b) in &mut self.buildings {
            let Some(next) = b.pending.take() else {
                continue;
            };
            changed = true;
            if let Some(old) = b.live.take() {
                for e in old.roots {
                    ecs.despawn(e);
                }
            }
            let children = ecs
                .get::<Children>(building)
                .map(|c| c.to_vec())
                .unwrap_or_default();
            for child in children {
                let visible = next.ids.is_empty() || next.roots.contains(&child);
                ecs.entity_mut(child).insert(if visible {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                });
            }
            b.live = Some(next);
        }
        if changed {
            self.prepared = None;
        }
        Ok(())
    }
    pub(super) fn file(&self, at: usize, id: &str) -> Option<&Handle<Gltf>> {
        let Model::Ready(_, file, _) = self.fragments.get(&(at, id.to_owned()))? else {
            return None;
        };
        Some(file)
    }
    pub(super) fn fragment_keys(&self) -> impl Iterator<Item = (usize, String)> + '_ {
        self.fragments.keys().cloned()
    }
    pub(super) fn published(&self) -> bool {
        self.buildings
            .values()
            .all(|b| b.live.is_some() && b.pending.is_none())
    }
    pub(super) fn complete(&self) -> bool {
        self.published()
            && self
                .models
                .values()
                .chain(self.fragments.values())
                .all(|m| matches!(m, Model::Ready(..) | Model::Missing(_)))
    }

    pub(super) fn dependencies(&self) -> impl Iterator<Item = usize> + '_ {
        self.models.keys().copied()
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
            start(source, archetype, None, maps, at.to_string())
        });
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

    pub(crate) fn clear(&mut self, commands: &mut Commands) {
        for template in self.templates.values() {
            commands.entity(template.scene).try_despawn();
        }
        for model in self.models.values().chain(self.fragments.values()) {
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
        let outside = self
            .models
            .iter_mut()
            .map(|(k, v)| (k, v, self.dressed.contains(k)));
        let inside = self
            .fragments
            .iter_mut()
            .map(|(k, v)| (&k.0, v, self.surfaces.contains(k)));
        for (&at, model, dressed) in outside.chain(inside) {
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
                    if !dressed {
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
        fragment: Option<&str>,
    ) {
        let model = match fragment {
            Some(id) => self.fragments.get(&(at, id.to_owned())),
            None => self.models.get(&at),
        };
        if design
            .targets
            .iter()
            .any(|t| t.fragment.as_deref() == fragment)
            && let Some(Model::Ready(_, file, _)) = model
        {
            entity.insert(super::playback::Fixtures {
                file: file.clone(),
                building,
                prop,
                fragment: fragment.map(str::to_owned),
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
            if *serial == open.base.generation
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
            if *serial == open.base.generation && changed.contains(id) {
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

type ScenePart = (
    &'static Mesh3d,
    Option<&'static MeshMaterial3d<StandardMaterial>>,
    Option<&'static MeshMaterial3d<ashfox_bevy_look::post::AshfoxAirMaterial>>,
    Option<&'static MeshMaterial3d<AshfoxWetMaterial>>,
    Option<&'static MeshMaterial3d<AshfoxGlassMaterial>>,
    Option<&'static MeshMaterial3d<AshfoxWaterMaterial>>,
);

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
    meshes: Query<'w, 's, ScenePart>,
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

    fn wait_for_part(&self, entity: Entity, waiting: &mut Waiting) {
        let Ok((mesh, plain, air, wet, glass, water)) = self.meshes.get(entity) else {
            return;
        };
        waiting.meshes.push(mesh.id());
        waiting.materials.extend(
            [
                plain.map(|m| m.0.id().untyped()),
                air.map(|m| m.0.id().untyped()),
                wet.map(|m| m.0.id().untyped()),
                glass.map(|m| m.0.id().untyped()),
                water.map(|m| m.0.id().untyped()),
            ]
            .into_iter()
            .flatten(),
        );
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
        let serial = open.base.generation;
        let picture = &mut open.picture;
        // Tile replacements may share references with each other and with a room.
        // Keep actor products and template entities while their batches own them.
        let used = picture
            .resident
            .values()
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
        stage_fragments(open, &mut commands, &scenes, &look);
        for (key, tile) in raise(open, &mut commands, &scenes, &look, &mut cluster_assets) {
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
    assets: &mut ClusterAssets,
) -> Vec<(TileKey, Waiting)> {
    let index = &open.index;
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
        let resident = picture.resident.get_mut(&key).unwrap();
        resident.rows = picture.clusters.prepare(
            super::clusters::Submission::Tile(tile),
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
                        .fixtures(&mut entity, design, at, building, None, None);
                }
                if !design.leaves.is_empty() {
                    entity.insert(LeafRig::new(&id, at, open.base.generation));
                }
                if design.interior.is_some() {
                    picture.models.buildings.insert(
                        entity.id(),
                        Building {
                            name: id.clone(),
                            at,
                            live: None,
                            pending: None,
                        },
                    );
                    picture.models.prepared = None;
                    entity.insert(Exterior(id, open.base.generation));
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
                scenes.wait_for_part(part, &mut tile.assets);
                for place in &places {
                    commands.entity(part).clone_and_spawn().insert((
                        ChildOf(tile.root),
                        *place * from,
                        Visibility::Inherited,
                    ));
                }
            }
        }
        tile.stood = true;
    }
    let mut stood = Vec::new();
    for key in complete {
        if let Some(mut tile) = picture.raising.remove(&key) {
            for &entity in &tile.raised {
                for (part, _) in scenes.parts_under(entity) {
                    scenes.wait_for_part(part, &mut tile.assets);
                }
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
        rig.joints.retain(|(e, _, _)| transforms.contains(*e));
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
