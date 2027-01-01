//! Binds the colour channels of loaded models: one material per model material, one row texture
//! per layout, and the row of each actor in the tag of its meshes.

use crate::channels::{AshfoxColors, AshfoxTag, ChannelLayout};
use crate::wet_material::AshfoxWetMaterial;
use bevy::asset::{AssetId, Assets, Handle, RenderAssetUsages};
use bevy::ecs::prelude::*;
use bevy::ecs::reflect::ReflectComponent;
use bevy::gltf::{
    GltfLoaderSettings,
    extensions::{ErasedGltfExtensionHandler, GltfExtensionHandler, GltfExtensionHandlers},
    gltf as native,
};
use bevy::image::{Image, ImageSampler};
use bevy::mesh::MeshTag;
use bevy::pbr::{MeshMaterial3d, StandardMaterial};
use bevy::reflect::Reflect;
use bevy::render::render_resource::{Extent3d, TextureDimension, TextureFormat};
use bevy::world_serialization::WorldAssetRoot;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// Colour rows are written here. Meshes have their row from then on.
#[derive(SystemSet, Debug, Clone, PartialEq, Eq, Hash)]
pub struct AshfoxChannelSet;

/// What the loader knows of a mesh of a model with channels.
#[derive(Component, Clone, Reflect)]
#[reflect(opaque)]
#[reflect(Component, Clone)]
struct ChannelSurface {
    layout: Arc<ChannelLayout>,
    /// The index image of a textured surface.
    index: Option<Handle<Image>>,
    /// Vertex alpha holds the entry id.
    entries: bool,
}

#[derive(Default)]
struct Loader {
    layout: Option<Arc<ChannelLayout>>,
    textures: HashMap<usize, Handle<Image>>,
}

impl GltfExtensionHandler for Loader {
    fn dyn_clone(&self) -> Box<dyn ErasedGltfExtensionHandler> {
        Box::<Self>::default()
    }
    fn on_root(
        &mut self,
        context: &mut bevy::asset::LoadContext,
        file: &native::Gltf,
        _: &GltfLoaderSettings,
    ) {
        let layout = file
            .as_json()
            .extras
            .as_ref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw.get()).ok())
            .map(|mut extras| extras["ashfox"]["channels"].take())
            .filter(|channels| !channels.is_null());
        if let Some(channels) = layout {
            match serde_json::from_value(channels) {
                Ok(layout) => self.layout = Some(Arc::new(layout)),
                Err(error) => bevy::log::error!("{}: colour channels: {error}", context.path()),
            }
        }
    }
    fn on_texture(&mut self, texture: &native::Texture, handle: Handle<Image>) {
        if self.layout.is_some() {
            self.textures.insert(texture.index(), handle);
        }
    }
    fn on_spawn_mesh_and_material(
        &mut self,
        _: &mut bevy::asset::LoadContext,
        primitive: &native::Primitive,
        _: &native::Mesh,
        material: &native::Material,
        entity: &mut EntityWorldMut,
        _: &str,
    ) {
        let Some(layout) = &self.layout else { return };
        let extras = |raw: &native::json::Extras| {
            raw.as_ref()
                .and_then(|r| serde_json::from_str::<serde_json::Value>(r.get()).ok())
                .unwrap_or_default()
        };
        let index = extras(material.extras())["ashfoxChannels"]["index"]
            .as_u64()
            .and_then(|i| self.textures.get(&(i as usize)).cloned());
        let entries = extras(primitive.extras())["ashfoxEntries"] == true;
        if index.is_some() || entries {
            entity.insert(ChannelSurface {
                layout: layout.clone(),
                index,
                entries,
            });
        }
    }
}

/// A bound mesh and what it keeps alive.
#[derive(Component)]
struct ChannelBound(MaterialKey);

#[derive(Clone, PartialEq, Eq, Hash)]
struct MaterialKey {
    source: bevy::asset::UntypedAssetId,
    revision: String,
    index: Option<AssetId<Image>>,
    entries: bool,
}

struct Bound {
    handle: Handle<AshfoxWetMaterial>,
    /// A wet source keeps the weather of the copy current.
    source: Option<Handle<AshfoxWetMaterial>>,
}

/// The rows of one layout. Row 0 holds the defaults.
struct Table {
    image: Handle<Image>,
    width: u32,
    rows: Vec<u8>,
    free: Vec<u32>,
    held: HashMap<Entity, (u32, BTreeMap<String, [u8; 3]>)>,
}

impl Table {
    fn capacity(&self) -> u32 {
        self.rows.len() as u32 / (self.width * 4)
    }
    fn picture(&self) -> Image {
        data_image(
            self.width,
            self.capacity(),
            self.rows.clone(),
            TextureFormat::Rgba8UnormSrgb,
        )
    }
}

fn data_image(width: u32, height: u32, data: Vec<u8>, format: TextureFormat) -> Image {
    let mut image = Image::new(
        Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        TextureDimension::D2,
        data,
        format,
        RenderAssetUsages::RENDER_WORLD,
    );
    image.sampler = ImageSampler::nearest();
    image
}

#[derive(Resource, Default)]
struct Channels {
    materials: HashMap<MaterialKey, Bound>,
    indexes: HashMap<AssetId<Image>, Handle<Image>>,
    tables: HashMap<String, Table>,
    reported: HashSet<String>,
}

/// An error that holds for many meshes or frames is said once.
fn report(reported: &mut HashSet<String>, message: String) {
    if reported.insert(message.clone()) {
        bevy::log::error!("{message}");
    }
}

/// One row of a row texture, written without touching the rest.
#[derive(Resource, Default)]
pub(crate) struct RowWrites(Mutex<Vec<(AssetId<Image>, u32, Vec<u8>)>>);

pub(crate) fn install(app: &mut bevy::app::App) {
    app.init_resource::<GltfExtensionHandlers>()
        .init_resource::<Channels>()
        .init_resource::<RowWrites>()
        .register_type::<ChannelSurface>()
        .add_systems(
            bevy::app::PostUpdate,
            (bind_materials, bind_rows.run_if(rows_stale), sync_weather)
                .chain()
                .in_set(AshfoxChannelSet)
                .before(bevy::asset::AssetEventSystems),
        );
    app.world()
        .resource::<GltfExtensionHandlers>()
        .0
        .write_blocking()
        .push(Box::<Loader>::default());
}

type Unbound<'a> = (
    Entity,
    &'a ChannelSurface,
    Option<&'a MeshMaterial3d<StandardMaterial>>,
    Option<&'a MeshMaterial3d<AshfoxWetMaterial>>,
);

fn bind_materials(
    mut commands: Commands,
    surfaces: Query<Unbound, Without<ChannelBound>>,
    standard: Res<Assets<StandardMaterial>>,
    mut materials: ResMut<Assets<AshfoxWetMaterial>>,
    mut images: ResMut<Assets<Image>>,
    mut channels: ResMut<Channels>,
) {
    let channels = &mut *channels;
    for (entity, surface, plain, wet) in &surfaces {
        let Some(source) = wet
            .map(|h| h.id().untyped())
            .or_else(|| plain.map(|h| h.id().untyped()))
        else {
            continue;
        };
        let key = MaterialKey {
            source,
            revision: surface.layout.revision.clone(),
            index: surface.index.as_ref().map(Handle::id),
            entries: surface.entries,
        };
        if !channels.materials.contains_key(&key) {
            let Some(mut material) = wet.and_then(|h| materials.get(&h.0).cloned()).or_else(|| {
                plain
                    .and_then(|h| standard.get(&h.0))
                    .map(|base| AshfoxWetMaterial {
                        base: base.clone(),
                        extension: Default::default(),
                    })
            }) else {
                continue;
            };
            if let Some(index) = &surface.index {
                let Some(atlas) = material.base.base_color_texture.clone() else {
                    continue;
                };
                let (Some(page), Some(ids)) = (images.get(&atlas), images.get(index)) else {
                    continue;
                };
                let (page, ids) = (page.size(), ids.size());
                if page != ids {
                    let message = format!(
                        "channel index is {}x{} and its atlas {}x{} (layout {})",
                        ids.x, ids.y, page.x, page.y, key.revision,
                    );
                    report(&mut channels.reported, message);
                    // The mesh keeps its authored material.
                    commands.entity(entity).remove::<ChannelSurface>();
                    continue;
                }
                // Ids are data, and the loader read their image as a colour.
                let data = match channels.indexes.get(&index.id()) {
                    Some(data) => data.clone(),
                    None => {
                        let Some(mut image) = images.get(index).cloned() else {
                            continue;
                        };
                        image.texture_descriptor.format = TextureFormat::Rgba8Unorm;
                        let data = images.add(image);
                        channels.indexes.insert(index.id(), data.clone());
                        data
                    }
                };
                material.extension.channel_index = Some(data);
                material.extension.channel_atlas = Some(atlas);
            }
            let table = channels
                .tables
                .entry(key.revision.clone())
                .or_insert_with(|| {
                    let defaults = surface.layout.row(&BTreeMap::new());
                    let width = defaults.len() as u32 / 4;
                    let mut rows = defaults;
                    rows.resize(rows.len() * 4, 0);
                    let mut table = Table {
                        image: Handle::default(),
                        width,
                        rows,
                        free: vec![3, 2, 1],
                        held: HashMap::new(),
                    };
                    table.image = images.add(table.picture());
                    table
                });
            material.extension.channel_rows = Some(table.image.clone());
            material.extension.channel_entries = surface.entries;
            let bound = Bound {
                handle: materials.add(material),
                source: wet.map(|h| h.0.clone()),
            };
            channels.materials.insert(key.clone(), bound);
        }
        commands
            .entity(entity)
            .remove::<MeshMaterial3d<StandardMaterial>>()
            .insert((
                MeshMaterial3d(channels.materials[&key].handle.clone()),
                ChannelBound(key),
            ));
    }
}

type Restless = Or<(
    Changed<AshfoxColors>,
    Changed<ChildOf>,
    Added<ChannelBound>,
    (With<ChannelBound>, Changed<MeshTag>),
)>;

/// Rows and tags only move when colours, bound meshes, their parents or their tags do.
fn rows_stale(
    changed: Query<(), Restless>,
    mut unbound: RemovedComponents<ChannelBound>,
    mut orphaned: RemovedComponents<ChildOf>,
) -> bool {
    let removed = unbound.read().count() + orphaned.read().count();
    removed > 0 || !changed.is_empty()
}

fn bind_rows(
    mut commands: Commands,
    surfaces: Query<(Entity, &ChannelSurface, &ChannelBound, Option<&MeshTag>)>,
    parents: Query<&ChildOf>,
    roots: Query<(), With<WorldAssetRoot>>,
    mut colors: Query<&mut AshfoxColors>,
    mut materials: ResMut<Assets<AshfoxWetMaterial>>,
    mut images: ResMut<Assets<Image>>,
    mut channels: ResMut<Channels>,
    writes: Res<RowWrites>,
) {
    // The outermost model root of a mesh is its actor.
    let mut actors: HashMap<Entity, Vec<(Entity, &ChannelSurface, u32)>> = HashMap::new();
    for (entity, surface, _, tag) in &surfaces {
        let Some(root) = std::iter::once(entity)
            .chain(parents.iter_ancestors(entity))
            .filter(|&e| roots.contains(e))
            .last()
        else {
            continue;
        };
        actors
            .entry(root)
            .or_default()
            .push((entity, surface, tag.map_or(0, |t| t.value)));
    }
    let channels = &mut *channels;
    let mut live = HashSet::new();
    let mut dirty: HashMap<&str, HashSet<u32>> = HashMap::new();
    let mut tags = Vec::new();
    for (&root, meshes) in &actors {
        let mut layouts: BTreeMap<&str, &Arc<ChannelLayout>> = BTreeMap::new();
        for (_, surface, _) in meshes {
            layouts.insert(&surface.layout.revision, &surface.layout);
        }
        let Ok(mut actor) = colors.get_mut(root) else {
            commands.entity(root).try_insert(AshfoxColors {
                layouts: layouts.values().map(|&l| l.clone()).collect(),
                ..Default::default()
            });
            continue;
        };
        if !actor
            .layouts
            .iter()
            .map(|l| l.revision.as_str())
            .eq(layouts.keys().copied())
        {
            actor.bypass_change_detection().layouts =
                layouts.values().map(|&l| l.clone()).collect();
        }
        for &(entity, surface, tag) in meshes {
            let revision = surface.layout.revision.as_str();
            let Some(table) = channels.tables.get_mut(revision) else {
                continue;
            };
            let values: BTreeMap<_, _> = actor
                .values
                .iter()
                .filter(|(name, _)| surface.layout.channels.iter().any(|c| &c.name == *name))
                .map(|(name, &value)| (name.clone(), value))
                .collect();
            let row = if values.is_empty() {
                0
            } else {
                live.insert((revision, root));
                let held = table.held.get(&root);
                let row = match held {
                    Some(&(row, _)) => row,
                    None => {
                        if table.free.is_empty() {
                            let old = table.capacity();
                            let new = (old * 2).min(AshfoxTag::ROWS);
                            table.rows.resize((new * table.width * 4) as usize, 0);
                            table.free.extend((old..new).rev());
                        }
                        table.free.pop().unwrap_or(0)
                    }
                };
                if row == 0 {
                    let message = format!("no colour row is left for layout {revision}");
                    report(&mut channels.reported, message);
                } else if held.is_none_or(|(_, prior)| *prior != values) {
                    let at = (row * table.width * 4) as usize;
                    let data = surface.layout.row(&values);
                    table.rows[at..at + data.len()].copy_from_slice(&data);
                    table.held.insert(root, (row, values));
                    dirty.entry(revision).or_default().insert(row);
                }
                row
            };
            let next = AshfoxTag(tag).coloured(row).0;
            if next != tag && (row != 0 || tag >> 20 & 0x7ff != 0) {
                tags.push((entity, next));
            }
        }
    }
    for (entity, tag) in tags {
        commands.entity(entity).try_insert(MeshTag::new(tag));
    }
    // What no bound mesh uses any more is let go with its last actor.
    let used: HashSet<&MaterialKey> = surfaces.iter().map(|(_, _, bound, _)| &bound.0).collect();
    channels.materials.retain(|key, _| used.contains(key));
    channels
        .indexes
        .retain(|&id, _| used.iter().any(|key| key.index == Some(id)));
    channels
        .tables
        .retain(|revision, _| used.iter().any(|key| &key.revision == revision));
    // A freed row is written again only through the queue, after the frames that read it.
    for (revision, table) in &mut channels.tables {
        table.held.retain(|&root, &mut (row, _)| {
            let keep = live.contains(&(revision.as_str(), root));
            if !keep {
                table.free.push(row);
            }
            keep
        });
        // A grown texture is filled before the materials change over to it.
        let grown = images
            .get(&table.image)
            .is_some_and(|i| i.height() != table.capacity());
        if grown {
            table.image = images.add(table.picture());
            for (key, bound) in &channels.materials {
                if &key.revision == revision
                    && let Some(mut material) = materials.get_mut(&bound.handle)
                {
                    material.extension.channel_rows = Some(table.image.clone());
                }
            }
        } else if let Some(rows) = dirty.get(revision.as_str()) {
            let stride = (table.width * 4) as usize;
            let mut writes = writes.0.lock().unwrap();
            for &row in rows {
                let at = row as usize * stride;
                writes.push((table.image.id(), row, table.rows[at..at + stride].to_vec()));
            }
        }
    }
}

fn sync_weather(channels: Res<Channels>, mut materials: ResMut<Assets<AshfoxWetMaterial>>) {
    for bound in channels.materials.values() {
        let Some(params) = bound
            .source
            .as_ref()
            .and_then(|h| materials.get(h))
            .map(|m| m.extension.params)
        else {
            continue;
        };
        if materials
            .get(&bound.handle)
            .is_some_and(|m| m.extension.params != params)
            && let Some(mut material) = materials.get_mut(&bound.handle)
        {
            material.extension.params = params;
        }
    }
}

/// Render-world copy of the writes of the extracted frame.
#[derive(Resource, Default)]
pub(crate) struct PendingRows(Vec<(AssetId<Image>, u32, Vec<u8>)>);

pub(crate) fn extract_rows(
    writes: bevy::render::Extract<Res<RowWrites>>,
    mut pending: ResMut<PendingRows>,
) {
    pending.0.append(&mut writes.0.lock().unwrap());
}

/// Runs once images are prepared, so a row texture of this frame takes its rows too.
pub(crate) fn upload_rows(
    mut pending: ResMut<PendingRows>,
    images: Res<bevy::render::render_asset::RenderAssets<bevy::render::texture::GpuImage>>,
    queue: Res<bevy::render::renderer::RenderQueue>,
) {
    for (id, row, data) in pending.0.drain(..) {
        let Some(image) = images.get(id) else {
            continue;
        };
        let mut target = image.texture.as_image_copy();
        target.origin.y = row;
        queue.write_texture(
            target,
            &data,
            bevy::render::render_resource::TexelCopyBufferLayout::default(),
            Extent3d {
                width: data.len() as u32 / 4,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
    }
}
