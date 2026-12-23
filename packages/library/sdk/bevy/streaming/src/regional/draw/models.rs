//! What stands on the finest tiles. Each kind of model is read and verified once, handed to Bevy
//! through its in-memory asset source and shared by every placement; the look dresses its
//! materials. A tile waits for its models, so it never comes on screen half built.
//!
//! A placement is a scene of its own. Small plants are too many for that: one hidden template per
//! kind is dressed once, and each plant is a copy of its mesh entities, which Bevy batches.

use super::ready::{Uploads, Waiting};
use super::spawn::RegionalDraw;
use crate::regional::plugin::AshfoxRegionalState;
use crate::regional::source::RegionalSource;
use ashfox_bevy_foundation::regional::{RegionalArchetype, RegionalFileRef, TileKey};
use ashfox_bevy_foundation::{AshfoxWorldPhase, AssetKey, GlbDecodeLimits, normalize_glb};
use ashfox_bevy_look::AshfoxLookRegistry;
use ashfox_bevy_look::render::AshfoxLookSceneRoot;
use bevy::asset::io::embedded::EmbeddedAssetRegistry;
use bevy::asset::{AssetServer, Handle, LoadState};
use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::{ChildOf, Children};
use bevy::ecs::system::{Commands, Query, Res, ResMut, SystemParam};
use bevy::gltf::GltfAssetLabel;
use bevy::log::error;
use bevy::mesh::Mesh3d;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::tasks::{AsyncComputeTaskPool, IoTaskPool, Task, block_on, poll_once};
use bevy::transform::components::Transform;
use bevy::world_serialization::{WorldAsset, WorldAssetRoot, WorldInstance, WorldInstanceSpawner};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

enum Model {
    Reading(Task<Result<Vec<u8>, String>>),
    Loading(Handle<WorldAsset>, String),
    Ready(Handle<WorldAsset>),
    /// Failed for good; its placements stay empty.
    Missing,
}

/// A hidden scene of one kind of plant and, once it stands, its mesh entities with their places.
struct Template {
    scene: Entity,
    parts: Option<Vec<(Entity, Transform)>>,
}

/// The models of the open world, by archetype.
#[derive(Default)]
pub(crate) struct Models {
    models: HashMap<usize, Model>,
    templates: HashMap<usize, Template>,
}

/// A tile whose meshes exist and whose models are still on their way.
pub(crate) struct Raising {
    pub(crate) root: Entity,
    pub(crate) assets: Waiting,
    /// Archetype and place of each model, from the root.
    pub(crate) wanted: Vec<(usize, Transform)>,
    /// Archetype and place of each small plant, from the root.
    pub(crate) plants: Vec<(usize, Transform)>,
    pub(crate) raised: Vec<Entity>,
    /// Whether everything wanted has been spawned.
    pub(crate) stood: bool,
}

async fn read_model(source: RegionalSource, file: RegionalFileRef) -> Result<Vec<u8>, String> {
    let bytes = source.file(&file).await?;
    AsyncComputeTaskPool::get()
        .spawn(async move {
            let limits = GlbDecodeLimits::default();
            let glb = normalize_glb(&bytes, &file.path, &limits).map_err(|e| e.to_string())?;
            Ok(glb.bytes)
        })
        .await
}

impl Models {
    pub(crate) fn request(
        &mut self,
        source: &RegionalSource,
        archetypes: &[RegionalArchetype],
        at: usize,
    ) {
        self.models.entry(at).or_insert_with(|| {
            let files = archetypes.get(at).map_or(&[][..], |a| &a.files);
            let exterior = files.iter().find(|f| f.role == "exterior.glb");
            let Some(file) = exterior else {
                return Model::Missing;
            };
            let file = RegionalFileRef {
                path: file.path.clone(),
                bytes: file.bytes,
                sha256: file.sha256.clone(),
            };
            Model::Reading(IoTaskPool::get().spawn(read_model(source.clone(), file)))
        });
    }

    pub(crate) fn clear(&mut self, commands: &mut Commands) {
        for template in self.templates.values() {
            commands.entity(template.scene).try_despawn();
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
        look: Option<&AssetKey>,
    ) -> bool {
        let Some(Some(model)) = self.get(at) else {
            return true;
        };
        let model = WorldAssetRoot(model.clone());
        let template = self.templates.entry(at).or_insert_with(|| {
            let mut scene = commands.spawn((model, Transform::IDENTITY, Visibility::Hidden));
            scene.insert(DespawnOnExit(AshfoxWorldPhase::Active));
            if let Some(key) = look {
                scene.insert(AshfoxLookSceneRoot { key: key.clone() });
            }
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

    fn advance(&mut self, server: &AssetServer, memory: &EmbeddedAssetRegistry) {
        for (&at, model) in &mut self.models {
            match model {
                Model::Reading(task) => match block_on(poll_once(task)) {
                    Some(Ok(bytes)) => {
                        let path = format!("ashfox/regional/{at}_{}.glb", bytes.len());
                        memory.insert_asset(PathBuf::from(&path), Path::new(&path), bytes);
                        let scene = GltfAssetLabel::Scene(0);
                        let handle = server.load(scene.from_asset(format!("embedded://{path}")));
                        *model = Model::Loading(handle, path);
                    }
                    Some(Err(message)) => {
                        error!("[ashfox-bevy] regional model {at}: {message}");
                        *model = Model::Missing;
                    }
                    None => {}
                },
                Model::Loading(handle, path) => {
                    let failed = matches!(server.load_state(handle.id()), LoadState::Failed(_));
                    if failed || server.is_loaded_with_dependencies(handle.id()) {
                        memory.remove_asset(Path::new(path));
                        *model = if failed {
                            Model::Missing
                        } else {
                            Model::Ready(handle.clone())
                        };
                    }
                }
                Model::Ready(_) | Model::Missing => {}
            }
        }
    }

    /// `None` while the model is on its way.
    fn get(&self, at: usize) -> Option<Option<&Handle<WorldAsset>>> {
        match self.models.get(&at)? {
            Model::Ready(handle) => Some(Some(handle)),
            Model::Missing => Some(None),
            Model::Reading(_) | Model::Loading(..) => None,
        }
    }
}

#[derive(SystemParam)]
pub(crate) struct Scenes<'w, 's> {
    server: Res<'w, AssetServer>,
    memory: Res<'w, EmbeddedAssetRegistry>,
    spawner: Res<'w, WorldInstanceSpawner>,
    registry: Option<Res<'w, AshfoxLookRegistry>>,
    instances: Query<'w, 's, &'static WorldInstance>,
    children: Query<'w, 's, &'static Children>,
    meshes: Query<'w, 's, &'static Mesh3d>,
    places: Query<'w, 's, &'static Transform>,
}

impl Scenes<'_, '_> {
    fn meshes_under(&self, root: Entity, waiting: &mut Waiting) {
        let held = self.parts_under(root).into_iter();
        waiting
            .meshes
            .extend(held.filter_map(|(e, _)| self.meshes.get(e).ok().map(|m| m.id())));
    }

    fn stands(&self, entity: Entity) -> bool {
        self.instances
            .get(entity)
            .is_ok_and(|instance| self.spawner.instance_is_ready(**instance))
    }

    /// The mesh entities under a scene, each with its place from the root of the scene.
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
    state: Res<AshfoxRegionalState>,
    uploads: Res<Uploads>,
    mut draw: ResMut<RegionalDraw>,
) {
    if state.open.is_none() {
        return;
    }
    let draw = &mut *draw;
    draw.models.advance(&scenes.server, &scenes.memory);
    let look = scenes
        .registry
        .as_ref()
        .and_then(|r| r.values().next())
        .map(|plan| plan.source_key.clone());
    let mut complete: Vec<TileKey> = Vec::new();
    for (&key, tile) in &mut draw.raising {
        if tile.stood {
            if tile.raised.iter().all(|&e| scenes.stands(e)) {
                complete.push(key);
            }
            continue;
        }
        let kinds = tile.wanted.iter().chain(&tile.plants);
        if kinds.map(|w| w.0).any(|at| draw.models.get(at).is_none()) {
            continue;
        }
        let mut grown = true;
        for &(at, _) in &tile.plants {
            grown &= draw
                .models
                .template(at, &mut commands, &scenes, look.as_ref());
        }
        if !grown {
            continue;
        }
        for (at, place) in tile.wanted.drain(..) {
            let Some(Some(model)) = draw.models.get(at) else {
                continue;
            };
            let model = WorldAssetRoot(model.clone());
            let mut entity = commands.spawn((model, place, ChildOf(tile.root)));
            if let Some(key) = &look {
                entity.insert(AshfoxLookSceneRoot { key: key.clone() });
            }
            tile.raised.push(entity.id());
        }
        for (at, place) in tile.plants.drain(..) {
            let template = draw.models.templates.get(&at);
            for &(part, from) in template
                .and_then(|t| t.parts.as_ref())
                .into_iter()
                .flatten()
            {
                let mut original = commands.entity(part);
                let mut copy = original.clone_and_spawn();
                copy.insert((place * from, Visibility::Inherited, ChildOf(tile.root)));
                scenes.meshes_under(part, &mut tile.assets);
            }
        }
        tile.stood = true;
    }
    for key in complete {
        if let Some(mut tile) = draw.raising.remove(&key) {
            for &entity in &tile.raised {
                scenes.meshes_under(entity, &mut tile.assets);
            }
            uploads.wait(key, tile.assets);
        }
    }
}
