//! Follows the steps of each open world with what its tile entities draw, and builds the
//! materials the tiles of a world share.

use super::actors::Actors;
use super::interiors::Interiors;
use super::lamps;
use super::material::{RegionalTerrainMaterial, terrain_material, water_material};
use super::models::{Models, Raising};
use super::ready::{Changes, Uploads, Waiting};
use super::textures::{Layers, layer_arrays};
use crate::regional::plugin::AshfoxRegionalState;
use crate::regional::world::{AshfoxTile, OpenWorld};
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement, TileKey};
use ashfox_bevy_foundation::{
    AshfoxOriginConfig, CellLocalOffset, FloatingOriginRoot, GridCell, OriginAnchor,
    normalize_cell_local, relative_f32,
};
use ashfox_bevy_look::AshfoxWaterMaterial;
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use bevy::asset::{Assets, Handle};
use bevy::camera::visibility::Visibility;
use bevy::ecs::system::{Commands, Res, ResMut, SystemParam};
use bevy::image::{CompressedImageFormats, Image};
use bevy::prelude::{Changed, Entity, Query, RemovedComponents};

use bevy::camera::visibility::NoAutoAabb;
use bevy::light::NotShadowCaster;
use bevy::math::{DVec3, Quat, Vec3};
use bevy::mesh::{Mesh, Mesh3d, MeshTag};
use bevy::pbr::MeshMaterial3d;
use bevy::render::renderer::RenderDevice;

use bevy::transform::components::Transform;
use std::collections::{HashMap, HashSet};
use std::f32::consts::FRAC_PI_2;

/// The materials all tiles of a world share. The terrain one holds its handle before its
/// textures have arrived; a tile is not ready until it is prepared, and models wait for the
/// textures of theirs.
pub(crate) struct Surfaces {
    pub(crate) terrain: Handle<RegionalTerrainMaterial>,
    pub(crate) water: Handle<AshfoxWaterMaterial>,
}

pub(super) struct Part {
    entity: Entity,
    neighbour: Option<TileKey>,
    visible: bool,
}

/// Static geometry owned by a residency marker.
pub(super) struct Resident {
    // The host marker is a generational Bevy entity. Its index alone cannot
    // distinguish a late visibility update from a new occupant of this tile.
    generation: Entity,
    parts: Vec<Part>,
    pub(super) water: Option<super::shore::Page>,
    pub(super) kinds: Vec<usize>,
    pub origin: DVec3,
    pub root: Option<Entity>,
    pub rows: Option<super::clusters::TileRows>,
    pub(super) placements: HashMap<String, Entity>,
}
#[derive(Default)]
pub(crate) struct WorldPicture {
    pub(super) shore: super::shore::Shore,
    pub(super) lost: std::sync::Arc<std::collections::BTreeSet<String>>,
    pub(crate) pages: Option<super::voxel::Picture>,
    /// What the shown cover draws, and what the coming one does. The shown
    /// cover's work waits while the coming one projects and goes on if it is refused.
    pub(crate) projection: super::voxel::Subscriber,
    pub(super) coming: super::voxel::Subscriber,
    pub(super) presented: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub(super) surfaces: Option<Surfaces>,
    pub(super) resident: HashMap<TileKey, Resident>,
    pub(super) lamps: lamps::Catalog,
    pub(super) lamp_updates: HashSet<TileKey>,
    hidden: HashSet<TileKey>,
    pub(super) visible: HashSet<TileKey>,
    layers: Layers,
    pub(crate) voxel_ready: bool,
    /// The array of buildings and trees, in a world that has one.
    pub(crate) arrays: Option<AshfoxLayerArrays>,
    /// Tiles on screen.
    pub(crate) shown: HashSet<TileKey>,
    pub(crate) models: Models,
    pub(super) clusters: super::clusters::Clusters,
    pub(crate) raising: HashMap<TileKey, Raising>,
    /// Who moves on the shown tiles.
    pub(crate) actors: Actors,
    /// The buildings that are furnished.
    pub(crate) interiors: Interiors,
}

impl WorldPicture {
    pub(crate) fn array_stats(&self, stats: &mut crate::regional::stream::RegionalStreamStats) {
        self.layers.stats(stats);
        stats.ready_for_view &= self.voxel_ready && self.models.published();
    }
    pub(crate) fn presented(&self) -> bool {
        self.models.published()
            && !self.interiors.inside_pending
            && self.presented.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn complete(&self) -> bool {
        self.layers.complete()
            && self.raising.is_empty()
            && !self.interiors.pending
            && self.models.complete()
    }

    pub(crate) fn close(mut self, commands: &mut Commands) {
        if let Some(pages) = self.pages {
            pages.close(commands);
        }
        self.clusters.clear(commands);
        for tile in self.resident.into_values() {
            tile.despawn(commands);
        }
        self.models.clear(commands);
        self.actors.clear(commands);
        self.layers.close(commands);
    }
}

#[derive(SystemParam)]
pub(crate) struct DrawAssets<'w> {
    images: ResMut<'w, Assets<Image>>,
    terrain: ResMut<'w, Assets<RegionalTerrainMaterial>>,
    water: ResMut<'w, Assets<AshfoxWaterMaterial>>,
    device: Res<'w, RenderDevice>,
}

/// Builds the materials of each open world as their inputs arrive.
pub(crate) fn open_surfaces(
    mut commands: Commands,
    mut state: ResMut<AshfoxRegionalState>,
    mut assets: DrawAssets,
    mut bindings: super::material::Bindings,
    changes: Res<Changes>,
) {
    let state = &mut *state;
    let mut failed = None;
    for open in state.open.iter_mut().chain(&mut state.next) {
        let picture = &mut open.picture;
        if picture.surfaces.is_none() {
            picture.surfaces = Some(Surfaces {
                terrain: assets.terrain.reserve_handle(),
                water: assets.water.add(water_material()),
            });
            dress(picture, &open.index.header, &mut assets);
        }
        if open.failure.is_some() {
            continue;
        }
        let header = &open.index.header;
        let result = (|| {
            // Start layer demand when the decoded tile arrives. Geometry can
            // spend several frames waiting for its turn in the upload queue.
            let mut models = picture.models.dependencies().collect::<HashSet<_>>();
            for (&key, decoded) in &open.tiles {
                let tile = open.stream.record(key);
                if let Some(meshes) = &decoded.picture {
                    let kinds = decoded
                        .ground
                        .placements
                        .iter()
                        .map(|p| p.archetype)
                        .filter(|&at| header.archetypes[at].behaviour.is_none())
                        .chain(meshes.plants.iter().map(|p| p.archetype));
                    models.extend(kinds);
                }
                for &layer in &tile.terrain_layers {
                    picture.layers.need(0, u32::from(layer))?;
                }
            }
            picture.voxel_ready = true;
            let mut request = |resident: &crate::regional::voxels::Resident| -> Result<(), String> {
                for &(page, id) in &resident.borrow_linked().textures {
                    picture.voxel_ready &= picture.layers.need(page, id)?;
                }
                Ok(())
            };
            if let Some(voxels) = &open.voxels {
                request(&voxels.live.load())?;
            }
            if let Some((_, candidate)) = &open.incoming {
                request(candidate)?;
            }
            picture.models.surfaces.clear();
            for (at, id) in picture.models.fragment_keys().collect::<Vec<_>>() {
                let list = header.archetypes[at]
                    .fragments
                    .as_ref()
                    .ok_or("missing structure fragments")?;
                let f = list
                    .exterior
                    .iter()
                    .chain(&list.interior)
                    .find(|f| f.id == id)
                    .ok_or("missing fragment")?;
                let mut ready = true;
                for &layer in &f.layers {
                    ready &= picture.layers.need(1, layer.into())?;
                }
                if ready {
                    picture.models.surfaces.insert((at, id));
                }
            }
            picture.models.dressed.clear();
            for at in models {
                if let Some(design) = header.archetypes.get(at)
                    && picture.layers.model(design)?
                    // Partitioned scenes need the same visibility banks as the voxel draw.
                    && (design.voxels.is_none() || picture.voxel_ready)
                {
                    picture.models.dressed.insert(at);
                }
            }
            open.source.formats = CompressedImageFormats::from_features(assets.device.features());
            picture.layers.poll(
                &open.source,
                &mut assets.images,
                &open.index,
                &changes,
                &mut open.stream,
                open.eye,
                open.incoming.is_some(),
                assets.device.limits().max_texture_array_layers,
                |old, binding| {
                    for arrays in picture.arrays.iter_mut().chain(&mut picture.clusters.pages) {
                        if arrays.base == *old {
                            binding.bind(arrays);
                        }
                    }
                    bindings.publish(&mut assets.terrain, old, binding);
                },
            )?;
            if !open.announced
                && let Some(why) = &picture.layers.blocked
            {
                return Err(why.clone());
            }
            Ok(())
        })();
        if let Err(why) = result {
            open.failure = Some(why.clone());
            failed = Some(why);
        }
    }
    if let Some(message) = failed {
        state.fail(&mut commands, message);
    }
}

fn dress(picture: &mut WorldPicture, header: &RegionalHeader, assets: &mut DrawAssets<'_>) {
    let ground = picture.layers.reserve(&assets.images, 0);
    if let Some(record) = &header.arrays.archetype {
        picture.arrays = Some(layer_arrays(
            record,
            picture.layers.reserve(&assets.images, 1),
        ));
    }
    for (i, page) in header.prop_pages.iter().enumerate() {
        let [base, mr, normal] = picture.layers.reserve(&assets.images, i + 2);
        picture.clusters.pages.push(AshfoxLayerArrays {
            base,
            mr,
            normal,
            uv_scale: 1. / page.tile_px as f32,
            glow_from: 0,
            physical: Default::default(),
            surfaces: Default::default(),
        });
    }
    let terrain = terrain_material(&header.arrays.terrain, header.block_meters, ground);
    if let Some(surfaces) = &picture.surfaces {
        let _ = assets.terrain.insert(surfaces.terrain.id(), terrain);
    }
}

/// Where a point of the world stands for the floating origin.
pub(crate) fn place(
    at: DVec3,
    origin: &AshfoxOriginConfig,
    anchor: GridCell,
) -> Option<(GridCell, CellLocalOffset, Transform)> {
    let size = origin.cell_size_m;
    let (cell, local) = normalize_cell_local(GridCell::default(), at, size).ok()?;
    let translation = relative_f32(cell, local, anchor, DVec3::ZERO, size).ok()?;
    let transform = Transform::from_translation(translation);
    Some((cell, CellLocalOffset(local), transform))
}

/// The turn of a placement; one quarter carries +Z to +X.
pub(crate) fn quarter(turn: u8) -> Quat {
    Quat::from_rotation_y(f32::from(turn) * FRAC_PI_2)
}

/// Where the anchor of a placement stands from the origin of its tile.
pub(crate) fn anchor_of(header: &RegionalHeader, p: &RegionalPlacement, origin: DVec3) -> Vec3 {
    let height = f64::from(p.y) * 0.5;
    (DVec3::new(p.x, height, p.z) * header.block_meters - origin).as_vec3()
}

/// Where the floating origin stands.
#[derive(SystemParam)]
pub(crate) struct Origin<'w> {
    config: Res<'w, AshfoxOriginConfig>,
    anchor: Option<Res<'w, OriginAnchor>>,
}

impl Origin<'_> {
    pub(crate) fn config(&self) -> &AshfoxOriginConfig {
        &self.config
    }

    /// The cell that entities are placed from.
    pub(crate) fn anchor_cell(&self) -> GridCell {
        self.anchor
            .as_ref()
            .map_or_else(GridCell::default, |a| a.cell)
    }
}

/// The place of a model from the origin of its tile: its pivot lands on the anchor.
pub(crate) fn stand(
    header: &RegionalHeader,
    archetype: usize,
    anchor: Vec3,
    turn: u8,
) -> Transform {
    let turn = quarter(turn);
    let design = &header.archetypes[archetype];
    let [x, z] = design.pivot.map(|v| v * header.block_meters);
    let at = anchor - turn * DVec3::new(x, 0.0, z).as_vec3();
    let mut place = Transform::from_translation(at).with_rotation(turn);
    if design.fragments.is_some() {
        place.scale = Vec3::splat(header.block_meters as f32);
    }
    place
}

/// Uploads, shows, hides and releases tiles as the last step of each open world says.
pub(crate) fn draw_tiles(
    mut commands: Commands,
    origin: Origin,
    uploads: Res<Uploads>,
    mut state: ResMut<AshfoxRegionalState>,
    mut meshes: ResMut<Assets<Mesh>>,
    changes: Res<Changes>,
) {
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        follow(
            open,
            &mut commands,
            &mut meshes,
            &origin,
            &changes,
            &uploads,
        );
    }
    for (serial, key) in uploads.take() {
        let mut worlds = state.open.iter_mut().chain(&mut state.next);
        if let Some(open) = worlds.find(|o| o.base.generation == serial) {
            open.stream.ready(key);
        }
    }
    let worlds = [&state.open, &state.next];
    uploads.keep(|serial| {
        worlds
            .iter()
            .copied()
            .flatten()
            .any(|o| o.base.generation == serial)
    });
}

fn follow(
    open: &mut OpenWorld,
    commands: &mut Commands,
    meshes: &mut Assets<Mesh>,
    origin: &Origin,
    changes: &Changes,
    uploads: &Uploads,
) {
    let ready = open.draw_ready();
    let draw = &mut open.picture;
    if ready && let Some(cells) = &open.voxels {
        let lost = cells.live.load().snapshot().lost.clone();
        if lost != draw.lost {
            for (&key, tile) in &draw.resident {
                draw.clusters
                    .attachments(tile.rows.as_ref(), &lost, &draw.lost, changes);
                for id in lost.symmetric_difference(&draw.lost) {
                    if let Some(&entity) = tile.placements.get(id) {
                        commands.entity(entity).insert(if lost.contains(id) {
                            Visibility::Hidden
                        } else {
                            Visibility::Inherited
                        });
                    }
                }
                draw.lamp_updates.insert(key);
            }
            draw.lost = lost;
        }
    }
    for key in &open.step.release {
        uploads.forget((open.base.generation, *key));
        draw.shown.remove(key);
        draw.raising.remove(key);
        draw.hidden.remove(key);
        draw.shore.dirty |=
            draw.visible.remove(key) && draw.resident.get(key).is_some_and(|t| t.water.is_some());
        if let Some(mut tile) = draw.resident.remove(key) {
            draw.clusters.release(tile.rows.take(), changes, commands);
            tile.despawn(commands);
        }
    }
    if open.failure.is_some() {
        return;
    }
    for &key in &open.step.upload {
        let layers = draw.layers.terrain(open.stream.record(key));
        let tile = open.tiles.get_mut(&key).unwrap();
        let header = &open.index.header;
        let source = &open.source;
        let (Some(picture), Some(surfaces)) = (tile.picture.take(), &draw.surfaces) else {
            continue;
        };
        let mut assets = Waiting {
            layers,
            meshes: Vec::new(),
            materials: Vec::new(),
        };
        let Some(placed) = place(picture.origin, origin.config(), origin.anchor_cell()) else {
            open.failure = Some("tile outside the floating origin grid".into());
            return;
        };
        let mut parts =
            Vec::with_capacity(picture.terrain.len() + usize::from(picture.water.is_some()));
        if !picture.terrain.is_empty() {
            assets.materials.push(surfaces.terrain.id().untyped());
        }
        for (neighbour, mesh) in picture.terrain {
            let bounds = super::mesh::bounds(&mesh, picture.scale);
            let handle = meshes.add(mesh);
            assets.meshes.push(handle.id());
            let entity = commands
                .spawn((
                    Mesh3d(handle),
                    placed,
                    FloatingOriginRoot,
                    Visibility::Hidden,
                    bounds,
                    NoAutoAabb,
                    MeshMaterial3d(surfaces.terrain.clone()),
                    MeshTag::new(picture.scale.y.to_bits()),
                ))
                .id();
            parts.push(Part {
                entity,
                neighbour,
                visible: false,
            });
        }
        let water = picture.water.as_ref().map(|m| {
            super::shore::columns(
                m,
                picture.origin,
                header.tile_blocks as usize,
                header.block_meters,
                key,
            )
        });
        draw.shore.dirty |= water.is_some();
        if let Some(mesh) = picture.water {
            let handle = meshes.add(mesh);
            assets.meshes.push(handle.id());
            assets.materials.push(surfaces.water.id().untyped());
            let entity = commands
                .spawn((
                    Mesh3d(handle),
                    placed,
                    FloatingOriginRoot,
                    Visibility::Hidden,
                    MeshMaterial3d(surfaces.water.clone()),
                    NotShadowCaster,
                ))
                .id();
            parts.push(Part {
                entity,
                neighbour: None,
                visible: false,
            });
        }
        let dynamic = tile.ground.placements.iter().any(|p| {
            let a = &header.archetypes[p.archetype];
            !a.lights.is_empty()
                || a.batch
                    .as_ref()
                    .is_none_or(|b| b.runs.iter().any(|r| r.driver.is_some()))
        });
        let plant_root = picture.plants.iter().any(|p| {
            header.archetypes[p.archetype]
                .batch
                .as_ref()
                .is_none_or(|b| b.runs.iter().any(|r| r.driver.is_some()))
        });
        let root = if dynamic || plant_root {
            commands
                .spawn((placed, Visibility::Hidden, FloatingOriginRoot))
                .id()
        } else {
            open.entities[&key]
        };
        draw.resident.insert(
            key,
            Resident {
                water,
                generation: open.entities[&key],
                origin: picture.origin,
                root: (root != open.entities[&key]).then_some(root),
                parts,
                kinds: tile
                    .ground
                    .placements
                    .iter()
                    .map(|p| p.archetype)
                    .chain(picture.plants.iter().map(|p| p.archetype))
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect(),
                rows: None,
                placements: HashMap::new(),
            },
        );
        if dynamic {
            draw.lamp_updates.insert(key);
        }
        let wanted = tile.ground.placements.iter().filter_map(|p| {
            let fixture = (!header.archetypes[p.archetype].lights.is_empty()).then(|| {
                ashfox_bevy_look::impact_lights::LightInstance::Placement(
                    open.base.generation,
                    p.id.as_str().into(),
                )
            });
            if header.archetypes[p.archetype].behaviour.is_some() {
                return None;
            }
            let at = p.archetype;
            draw.models.request(source, &header.archetypes, at);
            let anchor = anchor_of(header, p, picture.origin);
            let place = stand(header, p.archetype, anchor, p.turn);
            Some((at, place, Some(p.id.clone()), fixture))
        });
        let wanted = wanted.collect();
        let side = header.tile_blocks;
        let corner = [key.x, key.z].map(|at| f64::from(at) * f64::from(side));
        let mut plants = Vec::new();
        for kind in &picture.plants {
            draw.models
                .request(source, &header.archetypes, kind.archetype);
            let places = kind
                .cells
                .iter()
                .zip(&kind.turns)
                .filter_map(|(&cell, &turn)| {
                    let height = *tile.ground.height.get(cell as usize)?;
                    let at = DVec3::new(
                        corner[0] + f64::from(cell % side) + 0.5,
                        f64::from(height) * 0.5,
                        corner[1] + f64::from(cell / side) + 0.5,
                    );
                    let anchor = (at * header.block_meters - picture.origin).as_vec3();
                    Some(stand(header, kind.archetype, anchor, turn))
                });
            plants.push((kind.archetype, places.collect()));
        }
        let raising = Raising {
            root,
            assets,
            wanted,
            plants,
            raised: Vec::new(),
            stood: false,
        };
        draw.raising.insert(key, raising);
    }
    for key in &open.step.hide {
        draw.shown.remove(key);
    }
    draw.shown.extend(&open.step.show);
    for &key in open
        .step
        .hide
        .iter()
        .chain(&open.step.show)
        .chain(&open.step.release)
    {
        draw.visibility(key, commands, changes);
    }
}

impl Resident {
    fn despawn(self, commands: &mut Commands) {
        for entity in self
            .root
            .into_iter()
            .chain(self.parts.into_iter().map(|p| p.entity))
        {
            commands.entity(entity).try_despawn();
        }
    }
}

impl WorldPicture {
    fn visibility(&mut self, key: TileKey, commands: &mut Commands, changes: &Changes) {
        let visible = self.shown.contains(&key) && !self.hidden.contains(&key);
        let changed = if visible {
            self.visible.insert(key)
        } else {
            self.visible.remove(&key)
        };
        if let Some(tile) = self.resident.get_mut(&key) {
            self.shore.dirty |= changed && tile.water.is_some();
            self.clusters
                .visibility(tile.rows.as_mut(), visible, commands, &self.models, changes);
            if let Some(root) = tile.root {
                commands.entity(root).insert(if visible {
                    Visibility::Inherited
                } else {
                    Visibility::Hidden
                });
            }
        }
        for (x, z) in [(0, 0), (1, 0), (-1, 0), (0, 1), (0, -1)] {
            let k = TileKey::new(key.level, key.x.saturating_add(x), key.z.saturating_add(z));
            if let Some(tile) = self.resident.get_mut(&k) {
                for part in &mut tile.parts {
                    let show = self.visible.contains(&k)
                        && part.neighbour.is_none_or(|n| !self.visible.contains(&n));
                    if part.visible != show {
                        part.visible = show;
                        commands.entity(part.entity).insert(if show {
                            Visibility::Inherited
                        } else {
                            Visibility::Hidden
                        });
                    }
                }
            }
        }
    }
}

pub(super) fn marker_visibility(
    mut state: ResMut<AshfoxRegionalState>,
    mut commands: Commands,
    changes: Res<Changes>,
    changed: Query<(Entity, &AshfoxTile, &Visibility), Changed<Visibility>>,
    markers: Query<&AshfoxTile>,
    mut removed: RemovedComponents<Visibility>,
) {
    let Some(open) = &mut state.open else { return };
    let updates = changed
        .iter()
        .map(|(e, t, v)| (e, t.key, *v == Visibility::Hidden))
        .chain(
            removed
                .read()
                .filter_map(|e| Some((e, markers.get(e).ok()?.key, false))),
        );
    for (entity, key, hidden) in updates {
        if open
            .picture
            .resident
            .get(&key)
            .is_none_or(|tile| tile.generation != entity)
        {
            continue;
        }
        if hidden {
            open.picture.hidden.insert(key);
        } else {
            open.picture.hidden.remove(&key);
        }
        open.picture.visibility(key, &mut commands, &changes);
    }
}
