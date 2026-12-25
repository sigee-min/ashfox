//! Follows the steps of each open world with what its tile entities draw, and builds the
//! materials the tiles of a world share.

use super::actors::Actors;
use super::closing::Closing;
use super::interiors::Interiors;
use super::lamps;
use super::material::{RegionalTerrainMaterial, terrain_material, water_material};
use super::models::{Models, Raising};
use super::ready::{Uploads, Waiting};
use super::textures::{ArrayFiles, decode_array, layer_arrays, read_arrays};
use crate::regional::plugin::AshfoxRegionalState;
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement, TileKey};
use ashfox_bevy_foundation::{
    AshfoxOriginConfig, CellLocalOffset, FloatingOriginRoot, GridCell, OriginAnchor,
    normalize_cell_local, relative_f32,
};
use ashfox_bevy_look::AshfoxWaterMaterial;
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use bevy::asset::{Assets, Handle};
use bevy::camera::visibility::Visibility;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::system::{Commands, Res, ResMut, SystemParam};
use bevy::image::{CompressedImageFormats, Image};
use bevy::light::NotShadowCaster;
use bevy::math::{DVec3, Quat, Vec3};
use bevy::mesh::{Mesh, Mesh3d};
use bevy::pbr::MeshMaterial3d;
use bevy::render::renderer::RenderDevice;
use bevy::tasks::{IoTaskPool, Task, block_on, poll_once};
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

/// What a renderer holds of one open world, beside its tile entities.
#[derive(Default)]
pub(crate) struct WorldPicture {
    surfaces: Option<Surfaces>,
    reading: Option<Task<Result<ArrayFiles, String>>>,
    built: bool,
    /// The array of buildings and trees, in a world that has one.
    pub(crate) arrays: Option<AshfoxLayerArrays>,
    /// Tiles on screen.
    pub(crate) shown: HashSet<TileKey>,
    pub(crate) models: Models,
    pub(super) clusters: super::clusters::Clusters,
    pub(crate) raising: HashMap<TileKey, Raising>,
    /// Who moves on the shown tiles.
    pub(crate) actors: Actors,
    /// Where the root of each uploaded tile stands, in metres.
    pub(crate) origins: HashMap<TileKey, DVec3>,
    /// The buildings that are furnished.
    pub(crate) interiors: Interiors,
}

impl WorldPicture {
    pub(crate) fn surfaces(&self) -> Option<&Surfaces> {
        self.surfaces.as_ref().filter(|_| self.built)
    }

    pub(crate) fn close(mut self, commands: &mut Commands) {
        self.models.clear(commands);
        self.actors.clear(commands);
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
            let arrays = open.index.header.arrays.clone();
            let read = read_arrays(
                open.source.clone(),
                arrays,
                open.index.header.prop_pages.clone(),
            );
            picture.reading = Some(IoTaskPool::get().spawn(read));
        }
        let reading = picture.reading.as_mut();
        if let Some(result) = reading.and_then(|t| block_on(poll_once(t))) {
            picture.reading = None;
            let header = &open.index.header;
            let built = result.and_then(|files| dress(picture, header, &files, &mut assets));
            failed = built.err().or(failed);
        }
    }
    if let Some(message) = failed {
        state.fail(&mut commands, message);
    }
}

/// Builds the materials from the files of the arrays.
fn dress(
    picture: &mut WorldPicture,
    header: &RegionalHeader,
    files: &ArrayFiles,
    assets: &mut DrawAssets<'_>,
) -> Result<(), String> {
    let supported = CompressedImageFormats::from_features(assets.device.features());
    let mut arrays = files
        .iter()
        .map(|f| decode_array(f, supported, &mut assets.images));
    let ground = arrays.next().ok_or("a world has a ground array")??;
    if let Some(record) = &header.arrays.archetype {
        picture.arrays = Some(layer_arrays(
            record,
            arrays.next().ok_or("missing archetype textures")??,
        ));
    }
    for page in &header.prop_pages {
        let [base, mr, normal] = arrays.next().ok_or("missing prop textures")??;
        picture.clusters.pages.push(AshfoxLayerArrays {
            base,
            mr,
            normal,
            uv_scale: 1. / page.tile_px as f32,
            glow_from: 0,
            dry: Default::default(),
        });
    }
    let terrain = terrain_material(&header.arrays.terrain, header.block_meters, ground);
    if let Some(surfaces) = &picture.surfaces {
        let _ = assets.terrain.insert(surfaces.terrain.id(), terrain);
        picture.built = true;
    }
    Ok(())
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
    let [x, z] = header.archetypes[archetype]
        .pivot
        .map(|v| v * header.block_meters);
    let at = anchor - turn * DVec3::new(x, 0.0, z).as_vec3();
    Transform::from_translation(at).with_rotation(turn)
}

/// Uploads, shows, hides and releases tiles as the last step of each open world says.
pub(crate) fn draw_tiles(
    mut commands: Commands,
    origin: Origin,
    uploads: Res<Uploads>,
    mut state: ResMut<AshfoxRegionalState>,
    mut meshes: ResMut<Assets<Mesh>>,
    mut buffers: ResMut<Assets<bevy::render::storage::ShaderBuffer>>,
) {
    let anchor = origin.anchor_cell();
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        follow(
            open,
            &mut commands,
            &origin.config,
            anchor,
            &uploads,
            &mut meshes,
            &mut buffers,
        );
    }
    for (serial, key) in uploads.take() {
        let mut worlds = state.open.iter_mut().chain(&mut state.next);
        if let Some(open) = worlds.find(|o| o.serial == serial) {
            open.stream.ready(key);
        }
    }
    let worlds = [&state.open, &state.next];
    uploads.keep(|serial| worlds.iter().copied().flatten().any(|o| o.serial == serial));
}

fn follow(
    open: &mut OpenWorld,
    commands: &mut Commands,
    origin: &AshfoxOriginConfig,
    anchor: GridCell,
    uploads: &Uploads,
    meshes: &mut Assets<Mesh>,
    buffers: &mut Assets<bevy::render::storage::ShaderBuffer>,
) {
    let draw = &mut open.picture;
    for key in &open.step.release {
        uploads.forget((open.serial, *key));
        draw.shown.remove(key);
        draw.raising.remove(key);
        draw.clusters.release(key);
        draw.origins.remove(key);
    }
    for &key in &open.step.upload {
        let (Some(tile), Some(&root)) = (open.tiles.get_mut(&key), open.entities.get(&key)) else {
            continue;
        };
        let (Some(picture), Some(surfaces)) = (tile.picture.take(), &draw.surfaces) else {
            continue;
        };
        let Some(placed) = place(picture.origin, origin, anchor) else {
            continue;
        };
        commands
            .entity(root)
            .insert((placed, Visibility::Hidden, FloatingOriginRoot));
        draw.origins.insert(key, picture.origin);
        let mut assets = Waiting {
            meshes: Vec::new(),
            materials: Vec::new(),
        };
        if let Some(mesh) = picture.terrain {
            let bounds = super::mesh::bounds(&mesh, picture.scale);
            let mesh = meshes.add(mesh);
            assets.meshes.push(mesh.id());
            assets.materials.push(surfaces.terrain.id().untyped());
            let material = MeshMaterial3d(surfaces.terrain.clone());
            commands.spawn((Mesh3d(mesh), bounds, material, ChildOf(root)));
        }
        if let Some((sides, mesh)) = picture.closing {
            let against = Closing::new(key, sides, &mesh);
            let bounds = super::mesh::bounds(&mesh, picture.scale);
            let mesh = meshes.add(mesh);
            assets.meshes.push(mesh.id());
            let material = MeshMaterial3d(surfaces.terrain.clone());
            let walls = (
                Mesh3d(mesh),
                bounds,
                material,
                against,
                Visibility::Inherited,
            );
            commands.spawn((walls, ChildOf(root)));
        }
        if let Some(mesh) = picture.water {
            let mesh = meshes.add(mesh);
            assets.meshes.push(mesh.id());
            assets.materials.push(surfaces.water.id().untyped());
            let material = MeshMaterial3d(surfaces.water.clone());
            commands.spawn((Mesh3d(mesh), material, ChildOf(root), NotShadowCaster));
        }
        let header = &open.index.header;
        for p in &tile.ground.placements {
            lamps::hang(commands, root, header, p, picture.origin);
        }
        // Those that move are drawn where they are, not with their tile.
        let still = tile.ground.placements.iter();
        let still = still.filter(|p| header.archetypes[p.archetype].behaviour.is_none());
        let wanted = still.map(|p| {
            draw.models
                .request(&open.source, &header.archetypes, p.archetype);
            let anchor = anchor_of(header, p, picture.origin);
            let model = &header.archetypes[p.archetype];
            let id = (model.interior.is_some()
                || model
                    .batch
                    .as_ref()
                    .is_some_and(|b| b.runs.iter().any(|r| r.driver.is_some())))
            .then(|| p.id.clone());
            (p.archetype, stand(header, p.archetype, anchor, p.turn), id)
        });
        let wanted = wanted.collect();
        let side = header.tile_blocks;
        let corner = [key.x, key.z].map(|at| f64::from(at) * f64::from(side));
        let mut plants = Vec::new();
        for kind in &picture.plants {
            draw.models
                .request(&open.source, &header.archetypes, kind.archetype);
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
        draw.clusters.hide(key, commands);
    }
    for key in &open.step.show {
        draw.clusters.show(key, commands, &draw.models, buffers);
    }
    draw.shown.extend(&open.step.show);
    for (keys, visibility) in [
        (&open.step.hide, Visibility::Hidden),
        (&open.step.show, Visibility::Inherited),
    ] {
        for root in keys.iter().filter_map(|key| open.entities.get(key)) {
            commands.entity(*root).insert(visibility);
        }
    }
}
