//! Owner of the pictures of regional tiles. Guarantees: a tile is uploaded hidden, reported ready
//! only once the GPU holds it, shown and hidden exactly when the stream says so, and gone with its
//! release or its world.

mod closing;
mod lamps;
mod look;
mod maps;
mod material;
mod mesh;
mod models;
mod ready;
mod spawn;
mod textures;

use super::plugin::RegionalRenderer;
use super::source::RegionalSections;
use super::tile::{RegionalTile, read_list};
use ashfox_bevy_foundation::regional::{RegionalDecoration, RegionalHeader, RegionalTileRecord};
use ashfox_bevy_foundation::{AshfoxSet, configure_ashfox_sets};
use ashfox_bevy_look::AshfoxWaterMaterial;
use bevy::app::{App, Plugin, Update};
use bevy::asset::Assets;
use bevy::ecs::schedule::IntoScheduleConfigs;
use bevy::pbr::{MaterialPlugin, MeshMaterial3d};
use bevy::render::erased_render_asset::ErasedRenderAssetPlugin;
use bevy::render::{Render, RenderApp, RenderSystems};
use bevy::shader::Shader;

pub use look::AshfoxRegionalLook;
pub(crate) use mesh::TileMeshes as TilePicture;
pub(crate) use spawn::RegionalDraw;

/// Sections only a picture needs.
pub(crate) const PICTURE_SECTIONS: [&str; 2] = ["mesh", "decoration"];

/// Adds the picture of a tile to what was read of it.
pub(crate) fn with_picture(
    header: &RegionalHeader,
    record: &RegionalTileRecord,
    sections: &RegionalSections,
    mut tile: RegionalTile,
) -> Result<RegionalTile, String> {
    let bytes = sections.get("mesh").ok_or("a tile needs a mesh")?;
    // Point lights reach the finest tiles; the baked lamp light stands in for them beyond.
    let mut picture = mesh::read_meshes(bytes, record.level > 0, &record.closing)?;
    picture.plants = read_list(sections.get("decoration"))?;
    let cells = (header.tile_blocks as usize).pow(2);
    let held = |p: &RegionalDecoration| {
        p.archetype < header.archetypes.len()
            && p.cells.len() == p.turns.len()
            && p.cells.iter().all(|&c| (c as usize) < cells)
    };
    if !picture.plants.iter().all(held) || (record.level > 0 && !picture.plants.is_empty()) {
        return Err("a plant stands nowhere".to_owned());
    }
    let walls = picture.closing.iter().map(|side| &side.1);
    let meshes = picture.terrain.iter().chain(&picture.water).chain(walls);
    let held = meshes
        .map(|m| m.get_vertex_buffer_size() + m.get_index_buffer_bytes().map_or(0, <[u8]>::len));
    tile.bytes += held.sum::<usize>() as u64;
    tile.picture = Some(picture);
    Ok(tile)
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
        let uploads = ready::Uploads::default();
        app.sub_app_mut(RenderApp)
            .insert_resource(uploads.clone())
            .add_systems(Render, ready::confirm.in_set(RenderSystems::Cleanup));
        if let Some(mut shaders) = app.world_mut().get_resource_mut::<Assets<Shader>>() {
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
        configure_ashfox_sets(app);
        app.insert_resource(RegionalRenderer)
            .insert_resource(uploads)
            .init_resource::<RegionalDraw>()
            .init_resource::<AshfoxRegionalLook>()
            .add_systems(
                Update,
                (
                    (
                        look::bind_look,
                        spawn::open_surfaces,
                        spawn::draw_tiles,
                        models::raise_models,
                        closing::close_sides,
                    )
                        .chain()
                        .in_set(AshfoxSet::SpawnBudget),
                    (material::sync_surfaces, lamps::light_lamps).in_set(AshfoxSet::LookBind),
                ),
            );
    }
}
