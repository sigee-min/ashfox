//! Owner of the pictures of regional tiles. Guarantees: a tile is uploaded hidden, reported ready
//! only once the GPU holds it, shown and hidden exactly when the stream says so, and gone with its
//! release or its world. Who moves is drawn where it is, not with its tile.

mod actors;
mod cluster_shape;
mod clusters;
mod interiors;
mod lamps;
mod look;
mod maps;
mod material;
mod mesh;
mod models;
mod playback;
mod ready;
mod spawn;
mod textures;
pub(super) mod trim;
mod visibility;
pub(super) mod voxel;
pub(super) mod voxel_material;

use super::plugin::RegionalRenderer;
use super::source::RegionalSections;
use super::tile::{RegionalTile, read_list};
use ashfox_bevy_animation::AshfoxAnimationPlugin;
use ashfox_bevy_foundation::regional::{RegionalDecoration, RegionalHeader, RegionalTileRecord};
use ashfox_bevy_foundation::{AshfoxSet, configure_ashfox_sets};
use ashfox_bevy_look::AshfoxWaterMaterial;
use bevy::app::{App, Plugin, Update};
use bevy::asset::Assets;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::ecs::system::{Res, ResMut};
use bevy::pbr::{MaterialPlugin, MeshMaterial3d, Shadow};
use bevy::render::batching::gpu_preprocessing::SceneUnpackingBuffers;
use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
use bevy::render::render_phase::ViewBinnedRenderPhases;
use bevy::render::{Render, RenderApp, RenderSystems};
use bevy::shader::Shader;
use std::any::TypeId;

pub use look::AshfoxRegionalLook;
pub(crate) use mesh::{Feet, TileMeshes as TilePicture};
pub(crate) use spawn::WorldPicture;

/// Sections only a picture needs.
pub(crate) const PICTURE_SECTIONS: [&str; 2] = ["mesh", "decoration"];

/// Adds the picture of a tile to what was read of it.
pub(crate) fn with_picture(
    header: &RegionalHeader,
    record: &RegionalTileRecord,
    sections: &RegionalSections,
    mut tile: RegionalTile,
    bodies: usize,
    heights: &[Option<Vec<i16>>; 4],
) -> Result<RegionalTile, String> {
    let bytes = sections.get("mesh").ok_or("a tile needs a mesh")?;
    // Point lights reach the finest tiles; the baked lamp light stands in for them beyond.
    let mut picture = mesh::read_meshes(bytes, record, bodies)?;
    picture.plants = read_list(sections.get("decoration"))?;
    tile.feet = mesh::shown_feet(
        &picture,
        header.tile_blocks as usize,
        header.block_meters,
        heights,
    )
    .map_err(|why| format!("plant feet: {why:?}"))?;
    let tables = tile.feet.iter().flatten();
    tile.bytes += tables.map(|t| size_of_val(&**t) as u64).sum::<u64>();
    let cells = (header.tile_blocks as usize).pow(2);
    let held = |p: &RegionalDecoration| {
        p.archetype < header.archetypes.len()
            && p.cells.len() == p.turns.len()
            && p.cells.iter().all(|&c| (c as usize) < cells)
    };
    if !picture.plants.iter().all(held) || (record.level > 0 && !picture.plants.is_empty()) {
        return Err("a plant stands nowhere".to_owned());
    }
    tile.bytes += picture.bytes();
    tile.picture = Some(picture);
    Ok(tile)
}

/// Repair of Bevy 0.20.1. A shadow-mapped point light that is hidden or culled keeps its six face
/// views, without a Shadow phase (bevy_pbr `render/light.rs:482`). Their last unpacking jobs are
/// not cleared (bevy_render `batching/gpu_preprocessing.rs:2861-2865`) and run again over the
/// buffers of later frames, which draws wrong meshes.
///
/// To delete it when Bevy is raised: see whether `write_binned_instance_buffers` then clears the
/// jobs of a view without the phase, or whether light views go with their extracted light.
fn drop_ownerless_shadow_jobs(
    phases: Res<ViewBinnedRenderPhases<Shadow>>,
    mut buffers: ResMut<SceneUnpackingBuffers>,
) {
    let shadow = TypeId::of::<Shadow>();
    for (key, jobs) in &mut buffers.view_phase_buffers {
        if key.phase == shadow && !phases.contains_key(&key.view) {
            jobs.indexed_unpacking_jobs.clear();
            jobs.non_indexed_unpacking_jobs.clear();
        }
    }
}

/// Draws the regional world where the app renders.
pub(crate) struct RegionalDrawPlugin;

impl Plugin for RegionalDrawPlugin {
    fn build(&self, _app: &mut App) {}

    /// Wires in `finish`, so the host may add this before the render plugins.
    fn finish(&self, app: &mut App) {
        if app.get_sub_app(RenderApp).is_none() {
            return;
        }
        voxel_material::install(app);
        clusters::install(app);
        actors::install(app);
        let uploads = ready::Uploads::default();
        app.sub_app_mut(RenderApp)
            .insert_resource(uploads.clone())
            .init_resource::<ready::Pending>()
            .add_systems(bevy::render::ExtractSchedule, ready::extract)
            .add_systems(Render, ready::write.in_set(RenderSystems::PrepareResources))
            .add_systems(Render, ready::confirm.in_set(RenderSystems::Cleanup))
            .add_systems(
                Render,
                drop_ownerless_shadow_jobs
                    .after(RenderSystems::PrepareResourcesWritePhaseBuffers)
                    .before(RenderSystems::PrepareBindGroups),
            );
        if let Some(mut shaders) = app.world_mut().get_resource_mut::<Assets<Shader>>() {
            let _ = shaders.insert(material::VERTEX_SHADER.id(), material::vertex_shader());
            let shader = material::terrain_shader();
            let _ = shaders.insert(material::TERRAIN_SHADER.id(), shader);
        }
        if !app.is_plugin_added::<MaterialPlugin<material::RegionalTerrainMaterial>>() {
            let plugin = MaterialPlugin::<material::RegionalTerrainMaterial>::default();
            Plugin::build(&plugin, app);
            let erased = ErasedRenderAssetPlugin::<
                MeshMaterial3d<material::RegionalTerrainMaterial>,
            >::default();
            Plugin::finish(&erased, app);
        }
        if !app
            .world()
            .contains_resource::<Assets<AshfoxWaterMaterial>>()
        {
            app.add_plugins(MaterialPlugin::<AshfoxWaterMaterial>::default());
        }
        if !app.is_plugin_added::<AshfoxAnimationPlugin>() {
            app.add_plugins(AshfoxAnimationPlugin);
        }
        configure_ashfox_sets(app);
        app.add_observer(playback::bind_fixtures)
            .add_systems(
                Update,
                models::remember_switches.before(AshfoxSet::StreamDiff),
            )
            .add_systems(
                bevy::app::PostUpdate,
                look::observe
                    .in_set(ashfox_bevy_foundation::AshfoxSoundSet::Request)
                    .before(ashfox_bevy_look::interiors::SyncRoomFields),
            )
            .add_systems(
                bevy::app::PostUpdate,
                material::sync_surfaces
                    .after(ashfox_bevy_look::interiors::SyncRoomFields)
                    .before(bevy::asset::AssetEventSystems),
            )
            .insert_resource(RegionalRenderer)
            .init_resource::<ready::Changes>()
            .insert_resource(uploads)
            .init_resource::<AshfoxRegionalLook>()
            .add_systems(
                Update,
                (
                    look::bind_look,
                    spawn::open_surfaces,
                    voxel::sync,
                    spawn::draw_tiles,
                    models::raise_models,
                    interiors::furnish,
                    playback::structures,
                    playback::switch_joints,
                    playback::animate,
                    actors::move_actors,
                    spawn::marker_visibility,
                )
                    .chain()
                    .in_set(AshfoxSet::SpawnBudget),
            );
    }
}
