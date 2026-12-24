//! Native offscreen client example (`--features client`): draws the regional world of a game pack
//! into one PNG for each stage of the day, without opening a window.
//!
//! Usage:
//! `ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/captures cargo run --features client --example world`

use ashfox_bevy::{
    AshfoxAssetTracker, AshfoxGameManifest, AshfoxLookCamera, AshfoxLookSun, AshfoxPlugins,
    AshfoxRegionalLook, AshfoxRegionalState, AshfoxRegionalWorld, AshfoxWorldPhase, AssetKey,
    CellLocalOffset, FloatingOriginObserver, GridCell, LookStage,
};
use bevy::MinimalPlugins;
use bevy::app::{App, PluginGroup, ScheduleRunnerPlugin, SubApps};
use bevy::asset::{AssetPlugin, AssetServer, Assets, Handle, RenderAssetUsages};
use bevy::camera::{Camera3d, RenderTarget};
use bevy::core_pipeline::CorePipelinePlugin;
use bevy::gltf::GltfPlugin;
use bevy::image::{Image, ImagePlugin};
use bevy::light::{DirectionalLight, LightPlugin};
use bevy::log::LogPlugin;
use bevy::math::{DVec3, Vec3};
use bevy::mesh::MeshPlugin;
use bevy::pbr::PbrPlugin;
use bevy::render::RenderPlugin;
use bevy::render::render_resource::{PollType, TextureFormat};
use bevy::render::renderer::RenderDevice;
use bevy::render::view::screenshot::{Screenshot, save_to_disk};
use bevy::state::state::NextState;
use bevy::transform::components::Transform;
use bevy::window::{ExitCondition, WindowPlugin};
use std::path::PathBuf;
use std::time::{Duration, Instant};

const WIDTH: u32 = 1280;
const HEIGHT: u32 = 720;

/// One frame, with the GPU waited for.
fn pump(apps: &mut SubApps) {
    apps.update();
    let device = apps.main.world().resource::<RenderDevice>();
    let waited = device.wgpu_device().poll(PollType::Wait {
        submission_index: None,
        timeout: None,
    });
    waited.expect("gpu poll");
}

/// Frames until `done`, then those the screen needs to follow.
fn pump_until(apps: &mut SubApps, what: &str, done: impl Fn(&SubApps) -> bool) {
    let until = Instant::now() + Duration::from_secs(120);
    while !done(apps) {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        pump(apps);
        std::thread::sleep(Duration::from_millis(1));
    }
    (0..8).for_each(|_| pump(apps));
}

/// The world is on screen and nothing more is on its way.
fn settled(apps: &SubApps) -> bool {
    let state = apps.main.world().resource::<AshfoxRegionalState>();
    assert!(state.error().is_none(), "{:?}", state.error());
    let stats = state.stats();
    stats.is_some_and(|s| s.shown > 0 && s.loading == 0 && s.uploads == 0)
}

fn main() {
    let export_dir = std::env::var("ASHFOX_REAL_EXPORT_DIR")
        .expect("ASHFOX_REAL_EXPORT_DIR must point at a CLI-exported game-assets pack");
    let out_dir = PathBuf::from(
        std::env::var("ASHFOX_CAPTURE_DIR").unwrap_or_else(|_| "/tmp/ashfox-captures".into()),
    );
    std::fs::create_dir_all(&out_dir).expect("create capture dir");

    let mut app = App::new();
    app.add_plugins((
        MinimalPlugins.build().disable::<ScheduleRunnerPlugin>(),
        LogPlugin::default(),
        WindowPlugin {
            primary_window: None,
            exit_condition: ExitCondition::DontExit,
            ..Default::default()
        },
        AssetPlugin {
            file_path: export_dir,
            ..Default::default()
        },
        bevy::world_serialization::WorldSerializationPlugin,
        RenderPlugin {
            synchronous_pipeline_compilation: true,
            ..Default::default()
        },
        ImagePlugin::default(),
        MeshPlugin,
        bevy::camera::CameraPlugin,
        LightPlugin,
        CorePipelinePlugin,
        GltfPlugin::default(),
        PbrPlugin::default(),
        AshfoxPlugins,
    ));
    app.finish();
    app.cleanup();
    let mut apps = std::mem::take(app.sub_apps_mut());

    let world = apps.main.world_mut();
    let mut target = Image::new_target_texture(WIDTH, HEIGHT, TextureFormat::Rgba8UnormSrgb, None);
    target.asset_usage = RenderAssetUsages::RENDER_WORLD;
    let target: Handle<Image> = world.resource_mut::<Assets<Image>>().add(target);
    world
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Active);
    // The regional world plans its look under this key.
    let key = world.resource::<AshfoxRegionalLook>().key.clone();
    let camera = world
        .spawn((
            Camera3d::default(),
            bevy::pbr::AtmosphereSettings::default(),
            RenderTarget::Image(target.clone().into()),
            AshfoxLookCamera { key: key.clone() },
            FloatingOriginObserver,
        ))
        .id();
    world.spawn((
        DirectionalLight {
            shadow_maps_enabled: true,
            ..Default::default()
        },
        AshfoxLookSun { key },
    ));

    let server = world.resource::<AssetServer>().clone();
    let pack = AssetKey::new("capture_pack").expect("valid key");
    let manifest = world
        .resource_mut::<AshfoxAssetTracker>()
        .request::<AshfoxGameManifest>(&server, pack, "manifest.json")
        .handle;
    pump_until(&mut apps, "the manifest", |apps| {
        let manifests = apps.main.world().resource::<Assets<AshfoxGameManifest>>();
        manifests.contains(&manifest)
    });
    let world = apps.main.world_mut();
    let regional = world
        .resource::<Assets<AshfoxGameManifest>>()
        .get(&manifest)
        .and_then(|m| m.worlds.iter().next())
        .map(|(id, entry)| AshfoxRegionalWorld::of(id.clone(), entry))
        .expect("a world in manifest.json");
    world.insert_resource(regional);
    pump_until(&mut apps, "the index", |apps| {
        let state = apps.main.world().resource::<AshfoxRegionalState>();
        state.index().is_some()
    });

    // The whole world from one of its corners: the view follows from the bounds it publishes.
    let state = apps.main.world().resource::<AshfoxRegionalState>();
    let header = &state.index().expect("open").header;
    let side = f64::from(header.tile_blocks) * header.block_meters;
    let low = DVec3::new(
        header.bounds.min_tx.into(),
        0.0,
        header.bounds.min_tz.into(),
    ) * side;
    let high = DVec3::new(
        header.bounds.max_tx.into(),
        0.0,
        header.bounds.max_tz.into(),
    ) * side;
    let middle = (low + high) / 2.0;
    let eye = (middle + (high - middle) * 0.5 + DVec3::Y * side).as_vec3();
    let place = Transform::from_translation(eye).looking_at(middle.as_vec3(), Vec3::Y);
    apps.main.world_mut().entity_mut(camera).insert((
        GridCell::default(),
        CellLocalOffset(eye.as_dvec3()),
        place,
    ));

    for (name, stage) in [
        ("dawn", LookStage::Dawn),
        ("noon", LookStage::Noon),
        ("golden_hour", LookStage::GoldenHour),
        ("night", LookStage::Night),
    ] {
        let mut look = apps.main.world_mut().resource_mut::<AshfoxRegionalLook>();
        look.stage = Some(stage);
        (0..2).for_each(|_| pump(&mut apps));
        pump_until(&mut apps, name, settled);
        let path = out_dir.join(format!("{name}.png"));
        apps.main
            .world_mut()
            .spawn(Screenshot::image(target.clone()))
            .observe(save_to_disk(path));
        (0..8).for_each(|_| pump(&mut apps));
    }
    #[cfg(test)]
    {
        use ashfox_bevy_foundation::regional::{RegionalRoots, select_regional_tiles};
        let world = apps.main.world();
        let state = world.resource::<AshfoxRegionalState>();
        let index = state.index().unwrap();
        let h = &index.header;
        let roots = RegionalRoots {
            tile_blocks: h.tile_blocks,
            root_level: h.root_level,
            roots: &h.roots,
        };
        let node = |k| index.tiles.get(&k).map(|r| (r.children, r.error_ticks));
        let at = [eye.x, eye.z].map(|x| (f64::from(x) / h.block_meters).floor() as i64);
        let reach = world.resource::<ashfox_bevy::AshfoxRegionalConfig>().reach;
        let mut target = select_regional_tiles(roots, node, at, reach);
        // GPU readiness may lag a frame with no reads or uploads.
        let mut shown = state.shown_tiles();
        for _ in 0..240 {
            if shown.len() == target.len() {
                break;
            }
            pump(&mut apps);
            let state = apps.main.world().resource::<AshfoxRegionalState>();
            shown = state.shown_tiles();
        }
        target.sort();
        shown.sort();
        assert_eq!(shown, target);
    }
    println!("Captured four stages to {}", out_dir.display());
}

#[test]
#[ignore = "requires a GPU, ASHFOX_REAL_EXPORT_DIR for the harbor pack and ASHFOX_CAPTURE_DIR"]
fn harbor_reaches_the_selected_tiles() {
    main();
}
