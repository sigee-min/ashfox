//! Follows the steps of the stream with entities, one root per uploaded tile, and builds the
//! materials the tiles of a world share.

use super::closing::Closing;
use super::lamps;
use super::material::{RegionalTerrainMaterial, terrain_material, water_material};
use super::models::{Models, Raising};
use super::ready::{Uploads, Waiting};
use super::textures::{ArrayFiles, decode_array, layer_arrays, read_arrays};
use crate::regional::plugin::{AshfoxRegionalState, AshfoxRegionalWorldFailed, RegionalFrame};
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement, TileKey};
use ashfox_bevy_foundation::{
    AshfoxOriginConfig, AshfoxWorldPhase, CellLocalOffset, FloatingOriginRoot, GridCell,
    OriginAnchor, normalize_cell_local, relative_f32,
};
use ashfox_bevy_look::AshfoxWaterMaterial;
use ashfox_bevy_look::layers::AshfoxLayerArrays;
use bevy::asset::{Assets, Handle};
use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Commands, Res, ResMut, SystemParam};
use bevy::image::{CompressedImageFormats, Image};
use bevy::light::NotShadowCaster;
use bevy::math::{DVec3, Quat, Vec3};
use bevy::mesh::{Mesh, Mesh3d};
use bevy::pbr::MeshMaterial3d;
use bevy::render::renderer::RenderDevice;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::tasks::{IoTaskPool, Task, block_on, poll_once};
use bevy::transform::components::Transform;
use std::collections::{HashMap, HashSet};
use std::f32::consts::FRAC_PI_2;

/// The materials all tiles of the open world share. The terrain one holds its handle before its
/// textures have arrived; a tile is not ready until it is prepared, and models wait for the
/// textures of theirs.
pub(crate) struct Surfaces {
    pub(crate) terrain: Handle<RegionalTerrainMaterial>,
    pub(crate) water: Handle<AshfoxWaterMaterial>,
}

#[derive(Resource, Default)]
pub(crate) struct RegionalDraw {
    generation: String,
    surfaces: Option<Surfaces>,
    reading: Option<Task<Result<ArrayFiles, String>>>,
    built: bool,
    /// The array of buildings and trees, in a world that has one.
    pub(crate) arrays: Option<AshfoxLayerArrays>,
    tiles: HashMap<TileKey, Entity>,
    /// Tiles on screen.
    pub(crate) shown: HashSet<TileKey>,
    pub(crate) models: Models,
    pub(crate) raising: HashMap<TileKey, Raising>,
}

impl RegionalDraw {
    pub(crate) fn surfaces(&self) -> Option<&Surfaces> {
        self.surfaces.as_ref().filter(|_| self.built)
    }

    fn reset(&mut self, commands: &mut Commands, uploads: &Uploads) {
        for (key, root) in self.tiles.drain() {
            uploads.forget(key);
            commands.entity(root).try_despawn();
        }
        self.models.clear(commands);
        *self = Self::default();
    }
}

#[derive(SystemParam)]
pub(crate) struct DrawAssets<'w> {
    images: ResMut<'w, Assets<Image>>,
    terrain: ResMut<'w, Assets<RegionalTerrainMaterial>>,
    water: ResMut<'w, Assets<AshfoxWaterMaterial>>,
    device: Res<'w, RenderDevice>,
}

/// Starts over for a new generation and builds its materials as their inputs arrive.
pub(crate) fn open_surfaces(
    mut commands: Commands,
    state: Res<AshfoxRegionalState>,
    uploads: Res<Uploads>,
    mut draw: ResMut<RegionalDraw>,
    mut assets: DrawAssets,
) {
    let Some(open) = state.open.as_ref() else {
        draw.reset(&mut commands, &uploads);
        return;
    };
    if draw.generation != open.source.generation {
        draw.reset(&mut commands, &uploads);
        draw.generation.clone_from(&open.source.generation);
        draw.surfaces = Some(Surfaces {
            terrain: assets.terrain.reserve_handle(),
            water: assets.water.add(water_material()),
        });
        let arrays = open.index.header.arrays.clone();
        let source = open.source.clone();
        draw.reading = Some(IoTaskPool::get().spawn(read_arrays(source, arrays)));
    }
    if let Some(result) = draw.reading.as_mut().and_then(|t| block_on(poll_once(t))) {
        draw.reading = None;
        let header = &open.index.header;
        if let Err(message) = result.and_then(|files| dress(&mut draw, header, &files, &mut assets))
        {
            commands.trigger(AshfoxRegionalWorldFailed { message });
        }
    }
}

/// Builds the materials from the files of the arrays.
fn dress(
    draw: &mut RegionalDraw,
    header: &RegionalHeader,
    files: &ArrayFiles,
    assets: &mut DrawAssets<'_>,
) -> Result<(), String> {
    let supported = CompressedImageFormats::from_features(assets.device.features());
    let mut arrays = files
        .iter()
        .map(|f| decode_array(f, supported, &mut assets.images));
    let ground = arrays.next().ok_or("a world has a ground array")??;
    draw.arrays = match (&header.arrays.archetype, arrays.next()) {
        (Some(record), Some(images)) => Some(layer_arrays(record, images?)),
        _ => None,
    };
    let terrain = terrain_material(&header.arrays.terrain, header.block_meters, ground);
    if let Some(surfaces) = &draw.surfaces {
        let _ = assets.terrain.insert(surfaces.terrain.id(), terrain);
        draw.built = true;
    }
    Ok(())
}

/// Where a point of the world stands for the floating origin.
fn place(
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

/// The place of a model from the origin of its tile: its pivot lands on the anchor.
fn stand(header: &RegionalHeader, archetype: usize, anchor: Vec3, turn: u8) -> Transform {
    let turn = quarter(turn);
    let [x, z] = header.archetypes[archetype]
        .pivot
        .map(|v| v * header.block_meters);
    let at = anchor - turn * DVec3::new(x, 0.0, z).as_vec3();
    Transform::from_translation(at).with_rotation(turn)
}

/// Uploads, shows, hides and releases tiles as the last step of the stream says.
pub(crate) fn draw_tiles(
    mut commands: Commands,
    frame: Res<RegionalFrame>,
    origin: Origin,
    uploads: Res<Uploads>,
    mut state: ResMut<AshfoxRegionalState>,
    mut draw: ResMut<RegionalDraw>,
    mut meshes: ResMut<Assets<Mesh>>,
) {
    let step = &frame.0;
    for key in &step.release {
        uploads.forget(*key);
        draw.shown.remove(key);
        draw.raising.remove(key);
        if let Some(root) = draw.tiles.remove(key) {
            commands.entity(root).try_despawn();
        }
    }
    let Some(open) = state.open.as_mut() else {
        return;
    };
    let anchor = origin.anchor.map_or_else(GridCell::default, |a| a.cell);
    let draw = &mut *draw;
    for &key in &step.upload {
        let Some(tile) = open.tiles.get_mut(&key) else {
            continue;
        };
        let (Some(picture), Some(surfaces)) = (tile.picture.take(), &draw.surfaces) else {
            continue;
        };
        let Some(placed) = place(picture.origin, &origin.config, anchor) else {
            continue;
        };
        let scope = DespawnOnExit(AshfoxWorldPhase::Active);
        let root = commands
            .spawn((placed, Visibility::Hidden, FloatingOriginRoot, scope))
            .id();
        let mut assets = Waiting {
            meshes: Vec::new(),
            materials: Vec::new(),
        };
        if let Some(mesh) = picture.terrain {
            let mesh = meshes.add(mesh);
            assets.meshes.push(mesh.id());
            assets.materials.push(surfaces.terrain.id().untyped());
            let material = MeshMaterial3d(surfaces.terrain.clone());
            commands.spawn((Mesh3d(mesh), material, ChildOf(root)));
        }
        for ([dx, dz], mesh) in picture.closing {
            let mesh = meshes.add(mesh);
            assets.meshes.push(mesh.id());
            let material = MeshMaterial3d(surfaces.terrain.clone());
            let against = Closing(TileKey::new(key.level, key.x + dx, key.z + dz));
            let walls = (Mesh3d(mesh), material, against, Visibility::Inherited);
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
            lamps::hang(&mut commands, root, header, p, picture.origin);
        }
        let wanted = tile.ground.placements.iter().map(|p| {
            draw.models
                .request(&open.source, &header.archetypes, p.archetype);
            let anchor = anchor_of(header, p, picture.origin);
            (p.archetype, stand(header, p.archetype, anchor, p.turn))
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
        draw.tiles.insert(key, root);
    }
    for key in &step.hide {
        draw.shown.remove(key);
    }
    draw.shown.extend(&step.show);
    for (keys, visibility) in [
        (&step.hide, Visibility::Hidden),
        (&step.show, Visibility::Inherited),
    ] {
        for root in keys.iter().filter_map(|key| draw.tiles.get(key)) {
            commands.entity(*root).insert(visibility);
        }
    }
    for key in uploads.take() {
        open.stream.ready(key);
    }
}
