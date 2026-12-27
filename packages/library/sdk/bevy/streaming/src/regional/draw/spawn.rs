//! Follows the steps of each open world with what its tile entities draw, and builds the
//! materials the tiles of a world share.

use super::actors::Actors;
use super::interiors::Interiors;
use super::lamps;
use super::material::{RegionalTerrainMaterial, terrain_material, water_material};
use super::models::{Models, Raising};
use super::pool::{Batch, Changes, Pool, Slot, Surface};
use super::ready::{Uploads, Waiting};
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

use bevy::math::{DVec3, Quat, Vec3};
use bevy::mesh::Mesh;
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

/// Static geometry owned by a residency marker.
pub(super) struct Resident {
    // The host marker is a generational Bevy entity. Its index alone cannot
    // distinguish a late visibility update from a new occupant of this tile.
    generation: Entity,
    terrain: Vec<Slot>,
    pub(super) kinds: Vec<usize>,
    pub plants: Vec<Slot>,
    pub origin: DVec3,
    pub root: Option<Entity>,
    pub rows: Option<super::clusters::TileRows>,
}
#[derive(Default)]
pub(crate) struct WorldPicture {
    pub(super) presented: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub(super) surfaces: Option<Surfaces>,
    pub(super) pool: Pool,
    pub(crate) retired_slots: u64,
    pub(super) resident: HashMap<TileKey, Resident>,
    pub(super) staged: HashMap<TileKey, Resident>,
    terrain_updates: HashMap<TileKey, Vec<Slot>>,
    hidden: HashSet<TileKey>,
    visible: HashSet<TileKey>,
    layers: Layers,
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
    pub(crate) fn has_staging(&self) -> bool {
        !self.staged.is_empty() || !self.terrain_updates.is_empty()
    }

    pub(crate) fn presented(&self) -> bool {
        !self.interiors.inside_pending && self.presented.load(std::sync::atomic::Ordering::Acquire)
    }

    pub(crate) fn complete(&self) -> bool {
        self.layers.complete()
            && self.raising.is_empty()
            && !self.interiors.pending
            && self.models.complete()
    }

    pub(crate) fn close(mut self, commands: &mut Commands) {
        self.clusters.clear(commands);
        self.pool.clear(commands);
        for root in self
            .resident
            .into_values()
            .chain(self.staged.into_values())
            .filter_map(|tile| tile.root)
        {
            commands.entity(root).try_despawn();
        }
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
        let header = &open
            .pending
            .as_ref()
            .map_or(&open.index, |p| &p.index)
            .header;
        let result = (|| {
            // Start layer demand when the decoded tile arrives. Geometry can
            // spend several frames waiting for its turn in the upload queue.
            let mut models = picture.models.dependencies().collect::<HashSet<_>>();
            let staged = open.pending.iter().flat_map(|p| &p.tiles);
            for (&key, decoded) in open.tiles.iter().chain(staged) {
                let tile = open
                    .pending
                    .as_ref()
                    .and_then(|p| p.record(key))
                    .unwrap_or_else(|| open.stream.record(key));
                if let Some(meshes) = &decoded.picture {
                    let kinds = decoded
                        .ground
                        .placements
                        .iter()
                        .map(|p| p.archetype)
                        .filter(|&at| header.archetypes[at].behaviour.is_none())
                        .chain(meshes.plants.iter().map(|p| p.archetype));
                    models.extend(kinds.map(|at| (at, "exterior.glb")));
                }
                for &layer in &tile.terrain_layers {
                    picture.layers.need(header, 0, u32::from(layer))?;
                }
            }
            picture.models.dressed.clear();
            for (at, role) in models {
                if let Some(design) = header.archetypes.get(at)
                    && picture.layers.model(header, design, role)?
                {
                    picture.models.dressed.insert((at, role));
                }
            }
            open.source.formats = CompressedImageFormats::from_features(assets.device.features());
            picture.layers.poll(
                &open.source,
                &mut assets.images,
                &open.index,
                &changes,
                &mut open.stream,
            )
        })();
        if let Err(why) = result {
            if let Some(p) = open.pending.as_mut() {
                p.failure = Some(why);
                continue;
            }
            open.failure = Some(why.clone());
            failed = Some(why);
        }
    }
    if let Some(message) = failed {
        state.fail(&mut commands, message);
    }
}

fn dress(picture: &mut WorldPicture, header: &RegionalHeader, assets: &mut DrawAssets<'_>) {
    let ground = picture
        .layers
        .reserve(&assets.images, header.arrays.terrain.layers.len());
    if let Some(record) = &header.arrays.archetype {
        picture.arrays = Some(layer_arrays(
            record,
            picture.layers.reserve(&assets.images, record.layers.len()),
        ));
    }
    for page in &header.prop_pages {
        let [base, mr, normal] = picture.layers.reserve(&assets.images, page.layers as usize);
        picture.clusters.pages.push(AshfoxLayerArrays {
            base,
            mr,
            normal,
            uv_scale: 1. / page.tile_px as f32,
            glow_from: 0,
            surfaces: Default::default(),
        });
    }
    let terrain = terrain_material(
        &header.arrays.terrain,
        header.block_meters,
        header.tile_blocks,
        ground,
    );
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
    let [x, z] = header.archetypes[archetype]
        .pivot
        .map(|v| v * header.block_meters);
    let at = anchor - turn * DVec3::new(x, 0.0, z).as_vec3();
    Transform::from_translation(at).with_rotation(turn)
}

/// Uploads, shows, hides and releases tiles as the last step of each open world says.
pub(crate) fn draw_tiles(
    look: Res<super::look::AshfoxRegionalLook>,
    mut commands: Commands,
    origin: Origin,
    uploads: Res<Uploads>,
    mut state: ResMut<AshfoxRegionalState>,
    mut meshes: ResMut<Assets<Mesh>>,
    (device, changes): (Res<RenderDevice>, Res<Changes>),
) {
    let anchor = origin.anchor_cell();
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        let mut batch = Batch {
            commands: &mut commands,
            meshes: &mut meshes,
            device: &device,
            changes: &changes,
            config: &origin.config,
            anchor,
        };
        follow(open, &mut batch, &uploads, &look.key);
    }
    for (serial, key) in uploads.take() {
        let mut worlds = state.open.iter_mut().chain(&mut state.next);
        if let Some(open) = worlds.find(|o| o.serial == serial)
            && !open
                .pending
                .as_mut()
                .is_some_and(|p| p.waiting.remove(&key))
        {
            open.stream.ready(key);
        }
    }
    let worlds = [&state.open, &state.next];
    uploads.keep(|serial| worlds.iter().copied().flatten().any(|o| o.serial == serial));
}

fn follow(
    open: &mut OpenWorld,
    batch: &mut Batch,
    uploads: &Uploads,
    look: &ashfox_bevy_foundation::AssetKey,
) {
    let draw = &mut open.picture;
    for key in &open.replaced {
        if let Some(next) = draw.terrain_updates.remove(key) {
            let tile = draw.resident.get_mut(key).unwrap();
            for slot in std::mem::replace(&mut tile.terrain, next) {
                draw.retired_slots += 1;
                draw.pool.retire(slot, batch);
            }
        } else if let Some(next) = draw.staged.remove(key) {
            let old = draw.resident.insert(*key, next).unwrap();
            draw.retire(old, batch);
        }
    }
    if open.pending.is_none() {
        for (key, tile) in std::mem::take(&mut draw.staged) {
            uploads.forget((open.serial, key));
            draw.raising.remove(&key);
            draw.retire(tile, batch);
        }
        for (key, slots) in draw.terrain_updates.drain() {
            uploads.forget((open.serial, key));
            for slot in slots {
                draw.retired_slots += 1;
                draw.pool.retire(slot, batch);
            }
        }
    }
    for key in &open.step.release {
        uploads.forget((open.serial, *key));
        draw.shown.remove(key);
        draw.raising.remove(key);
        draw.hidden.remove(key);
        draw.visible.remove(key);
        if let Some(tile) = draw.resident.remove(key) {
            draw.retire(tile, batch);
        }
    }
    if open.failure.is_some() {
        return;
    }
    let staged: Vec<_> = open
        .pending
        .iter()
        .flat_map(|p| p.waiting.iter().copied())
        .collect();
    for &key in open.step.upload.iter().chain(&staged) {
        let pending = open.pending.as_mut().filter(|p| p.waiting.contains(&key));
        let next = pending.is_some();
        let (tile, previous, layers, header, source) = if let Some(pending) = pending {
            let before = pending
                .same_models
                .contains(&key)
                .then(|| &open.tiles[&key].ground);
            let layers = draw.layers.terrain(pending.record(key).unwrap());
            (
                pending.tiles.get_mut(&key).unwrap(),
                before,
                layers,
                &pending.index.header,
                &pending.source,
            )
        } else {
            let layers = draw.layers.terrain(open.stream.record(key));
            (
                open.tiles.get_mut(&key).unwrap(),
                None,
                layers,
                &open.index.header,
                &open.source,
            )
        };
        let (Some(picture), Some(surfaces)) = (tile.picture.take(), &draw.surfaces) else {
            continue;
        };
        let mut assets = Waiting {
            layers,
            meshes: Vec::new(),
            materials: Vec::new(),
        };
        let mut slots = Vec::new();
        if let Some(mesh) = picture.terrain {
            let (slot, id) = draw.pool.upload(
                batch,
                key,
                picture.origin,
                mesh,
                Surface::Ground(surfaces.terrain.clone()),
                (picture.scale, &picture.closing),
            );
            slots.push(slot);
            assets.meshes.push(id);
            assets.materials.push(surfaces.terrain.id().untyped());
        }
        if let Some(mesh) = picture.water {
            let (slot, id) = draw.pool.upload(
                batch,
                key,
                picture.origin,
                mesh,
                Surface::Water(surfaces.water.clone()),
                (picture.scale, &[]),
            );
            slots.push(slot);
            assets.meshes.push(id);
            assets.materials.push(surfaces.water.id().untyped());
        }
        // A changed height affects only plants anchored on that cell. Keep every
        // existing row and moving hierarchy if its placement inputs are unchanged.
        if let Some(before) = previous
            && draw.resident[&key].origin == picture.origin
            && picture.plants.iter().flat_map(|p| &p.cells).all(|&cell| {
                before.height.get(cell as usize) == tile.ground.height.get(cell as usize)
            })
        {
            draw.terrain_updates.insert(key, slots);
            uploads.wait((open.serial, key), assets);
            continue;
        }
        let dynamic = tile.ground.placements.iter().any(|p| {
            let a = &header.archetypes[p.archetype];
            !a.lights.is_empty()
                || a.batch
                    .as_ref()
                    .is_none_or(|b| b.runs.iter().any(|r| r.driver.is_some()))
        });
        let animated_plant = picture.plants.iter().any(|p| {
            header.archetypes[p.archetype]
                .batch
                .as_ref()
                .is_some_and(|b| b.runs.iter().any(|r| r.driver.is_some()))
        });
        let root = if dynamic || animated_plant {
            let Some(placed) = place(picture.origin, batch.config, batch.anchor) else {
                continue;
            };
            batch
                .commands
                .spawn((placed, Visibility::Hidden, FloatingOriginRoot))
                .id()
        } else {
            open.entities[&key]
        };
        let target = if next {
            &mut draw.staged
        } else {
            &mut draw.resident
        };
        target.insert(
            key,
            Resident {
                generation: open.entities[&key],
                origin: picture.origin,
                root: (root != open.entities[&key]).then_some(root),
                terrain: slots,
                kinds: tile
                    .ground
                    .placements
                    .iter()
                    .map(|p| p.archetype)
                    .chain(picture.plants.iter().map(|p| p.archetype))
                    .collect::<std::collections::BTreeSet<_>>()
                    .into_iter()
                    .collect(),
                plants: Vec::new(),
                rows: None,
            },
        );
        for p in &tile.ground.placements {
            lamps::hang(batch.commands, root, look, header, p, picture.origin);
        }
        // Those that move are drawn where they are, not with their tile.
        let still = tile.ground.placements.iter();
        let still = still.filter(|p| header.archetypes[p.archetype].behaviour.is_none());
        let wanted = still.map(|p| {
            draw.models.request(source, &header.archetypes, p.archetype);
            let anchor = anchor_of(header, p, picture.origin);
            let place = stand(header, p.archetype, anchor, p.turn);
            (p.archetype, place, Some(p.id.clone()))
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
        .chain(&open.replaced)
    {
        draw.visibility(key, batch.commands, batch.changes);
    }
}

impl WorldPicture {
    fn retire(&mut self, tile: Resident, batch: &mut Batch) {
        self.clusters
            .release(tile.rows, batch.changes, batch.commands);
        if let Some(root) = tile.root {
            batch.commands.entity(root).try_despawn();
        }
        for slot in tile.terrain.into_iter().chain(tile.plants) {
            self.retired_slots += 1;
            self.pool.retire(slot, batch);
        }
    }
    fn visibility(&mut self, key: TileKey, commands: &mut Commands, changes: &Changes) {
        let visible = self.shown.contains(&key) && !self.hidden.contains(&key);
        if visible {
            self.visible.insert(key);
        } else {
            self.visible.remove(&key);
        }
        if let Some(tile) = self.resident.get_mut(&key) {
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
                for slot in tile.terrain.iter_mut().chain(&mut tile.plants) {
                    self.pool.show(
                        slot,
                        self.visible.contains(&k),
                        &self.visible,
                        changes,
                        commands,
                    );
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
