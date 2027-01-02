//! Native offscreen client example (`--features client`): draws the regional world of a game pack
//! into one PNG for each stage of the day, without opening a window.
//!
//! Add the `audio` feature alongside `client` to play spatial sound cues.
//! Usage:
//! `ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/captures cargo run --features client --example world`

use ashfox_bevy::{
    AshfoxAssetTracker, AshfoxGameManifest, AshfoxLookCamera, AshfoxLookSun, AshfoxPlugins,
    AshfoxRegionalLook, AshfoxRegionalState, AshfoxRegionalWorld, AshfoxWorldPhase, AssetKey,
    CellLocalOffset, FloatingOriginObserver, GridCell,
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
fn pump_until(apps: &mut SubApps, what: &str, mut done: impl FnMut(&SubApps) -> bool) {
    let until = Instant::now() + Duration::from_secs(120);
    while !done(apps) {
        assert!(Instant::now() < until, "timed out waiting for {what}");
        pump(apps);
        std::thread::sleep(Duration::from_millis(1));
    }
    (0..8).for_each(|_| pump(apps));
    #[cfg(test)]
    if settled(apps) {
        use ashfox_bevy::look::interiors::{RoomLighting, WindowOpacity};
        use bevy::{gltf::GltfExtras, prelude::*};
        let w = apps.main.world_mut();
        let mut panes = w.query::<(Entity, &GltfExtras)>();
        for (pane, extra) in panes.iter(w) {
            if extra.value.contains("window_backing") {
                let mut root = pane;
                while let Some(parent) = w.get::<ChildOf>(root) {
                    root = parent.parent();
                    if w.get::<RoomLighting>(root).is_some_and(|r| r.furnished) {
                        assert!(w.get::<WindowOpacity>(root).is_some());
                    }
                }
            }
        }
    }
}

/// The world is on screen and nothing more is on its way.
fn settled(apps: &SubApps) -> bool {
    let state = apps.main.world().resource::<AshfoxRegionalState>();
    assert!(state.error().is_none(), "{:?}", state.error());
    let stats = state.stats();
    stats.is_some_and(|s| s.ready_for_view && s.settled && s.loading == 0 && s.uploads == 0)
}

fn harbor() -> (SubApps, Handle<Image>, bevy::ecs::entity::Entity) {
    let export_dir = std::env::var("ASHFOX_REAL_EXPORT_DIR")
        .expect("ASHFOX_REAL_EXPORT_DIR must point at a CLI-exported game-assets pack");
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
        #[cfg(feature = "audio")]
        bevy::audio::AudioPlugin::default(),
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
            #[cfg(feature = "audio")]
            bevy::audio::SpatialListener::default(),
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
    #[cfg(feature = "audio")]
    world.insert_resource(ashfox_bevy::audio::AshfoxSounds::new(manifest));
    world.insert_resource(regional);
    (apps, target, camera)
}

/// Draw the static grid boxes of a spatial product in the selected local region.
/// Supply the structure placement before mesh quantization.
pub fn collision_overlay(
    world: &mut bevy::prelude::World,
    body: &ashfox_bevy::foundation::regional::spatial::SpatialBody,
    placement: Transform,
    region: [Vec3; 2],
) {
    use ashfox_bevy::foundation::regional::spatial::{Layer, SpatialBox};
    use bevy::prelude::*;
    let mesh = world.resource_mut::<Assets<Mesh>>().add(Cuboid::default());
    let material = world
        .resource_mut::<Assets<StandardMaterial>>()
        .add(StandardMaterial {
            base_color: Color::srgb(0.12, 1., 0.84),
            unlit: true,
            depth_bias: 100000.,
            ..default()
        });
    for SpatialBox(layer, _, x, y, z, u, v, w, frame) in &body.boxes {
        if *layer != Layer::Structure || frame.is_some() {
            continue;
        }
        let a = DVec3::new(*x, *y, *z).as_vec3() / 16.;
        let b = DVec3::new(*u, *v, *w).as_vec3() / 16.;
        if a.cmpgt(region[1]).any() || b.cmplt(region[0]).any() {
            continue;
        }
        for axis in 0..3 {
            let i = (axis + 1) % 3;
            let j = (axis + 2) % 3;
            let mut size = Vec3::splat(0.016);
            size[axis] = b[axis] - a[axis];
            for p in [a[i], b[i]] {
                for q in [a[j], b[j]] {
                    let mut center = (a + b) * 0.5;
                    center[i] = p;
                    center[j] = q;
                    world.spawn((
                        Mesh3d(mesh.clone()),
                        MeshMaterial3d(material.clone()),
                        placement * Transform::from_translation(center).with_scale(size),
                    ));
                }
            }
        }
    }
}

fn main() {
    let out_dir = PathBuf::from(
        std::env::var("ASHFOX_CAPTURE_DIR").unwrap_or_else(|_| "/tmp/ashfox-captures".into()),
    );
    std::fs::create_dir_all(&out_dir).expect("create capture dir");

    let (mut apps, target, camera) = harbor();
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

    let state = apps.main.world().resource::<AshfoxRegionalState>();
    let scene =
        ashfox_bevy::look::LookManifestSection::from_regional_json(state.scene().unwrap()).unwrap();
    for key in scene.world_state.time_stages() {
        let name = key.stage.as_str();
        let mut look = apps.main.world_mut().resource_mut::<AshfoxRegionalLook>();
        look.stage = Some(name.to_owned());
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
        // An edit past the page reserve is drawn by one rebuild of the newest cut.
        use ashfox_bevy::RegionalVoxels;
        fn state(a: &SubApps) -> &AshfoxRegionalState {
            a.main.world().resource()
        }
        let pages = |a: &SubApps| state(a).stats().unwrap().voxel_pages;
        let restore = |apps: &mut SubApps, saved: &[u8]| {
            let base = state(apps).revision().unwrap().clone();
            let world = apps.main.world_mut();
            world.restore(&base, saved, &[]).unwrap();
        };
        let ground = state(&apps).pick_block([middle.x, 200., middle.z], [0., -200., 0.]);
        let ground = ground.unwrap().expect("ground");
        let edit = |apps: &mut SubApps, cells: std::ops::Range<i32>, at: fn(i32) -> [i32; 3]| {
            let place = |i| {
                let mut block = ground.clone();
                (0..3).for_each(|k| block.cell[k] += at(i)[k]);
                block
            };
            let base = state(apps).revision().unwrap().clone();
            let world = apps.main.world_mut();
            let cells: Vec<_> = cells.map(place).collect();
            world.apply_edits(&base, &cells, &[]).unwrap();
        };
        let (empty, saved) = (pages(&apps), apps.main.world().save().unwrap());
        restore(&mut apps, &saved);
        for cells in [0..33, 33..34, 34..35, 35..36] {
            edit(&mut apps, cells, |i| [0, 64 + 16 * i, 0]);
        }
        let drawn = |a: &SubApps| settled(a) && pages(a) == empty + 36;
        pump_until(&mut apps, "the newest cut", drawn);
        let tall = apps.main.world().save().unwrap();
        restore(&mut apps, &saved);
        restore(&mut apps, &tall);
        edit(&mut apps, 0..64, |i| [2 * (i % 8), 12, 2 * (i / 8)]);
        // A cover that is loading takes the commits made meanwhile, and still arrives.
        let mut made = 0;
        for at in [eye, eye + Vec3::Y * 4096., eye] {
            let cell = CellLocalOffset(at.as_dvec3());
            let turn = Transform::from_translation(at).looking_at(middle.as_vec3(), Vec3::Y);
            let place = (GridCell::default(), cell, turn);
            apps.main.world_mut().entity_mut(camera).insert(place);
            pump(&mut apps);
            while state(&apps).stats().unwrap().loading > 0 && made < 256 {
                made += 1;
                edit(&mut apps, made - 1..made, |i| [2 * i, 14, 0]);
                pump(&mut apps);
            }
            pump_until(&mut apps, "the restored cut", settled);
        }
        assert!((1..256).contains(&made), "a cover arrives under edits");
        // A newer cover keeps the draws of the pages it shares with the shown one,
        // and the fragments its buildings already show.
        fn with<C: bevy::ecs::component::Component>(
            apps: &mut SubApps,
        ) -> std::collections::BTreeSet<bevy::ecs::entity::Entity> {
            let world = apps.main.world_mut();
            let mut found =
                world.query_filtered::<bevy::ecs::entity::Entity, bevy::ecs::query::With<C>>();
            found.iter(world).collect()
        }
        use bevy::ecs::{hierarchy::ChildOf, query::With, query::Without};
        use bevy::{light::NotShadowCaster, mesh::MeshTag, world_serialization::WorldAssetRoot};
        use std::collections::BTreeSet;
        let draws = with::<MeshTag>(&mut apps);
        // A building is a scene itself, and its fragments are the scenes under it.
        let mut fragments = with::<WorldAssetRoot>(&mut apps);
        let (world, roots) = (apps.main.world(), fragments.clone());
        fragments.retain(|&e| {
            world
                .get::<ChildOf>(e)
                .is_some_and(|of| roots.contains(&of.parent()))
        });
        let cell = CellLocalOffset(eye.as_dvec3() + DVec3::X);
        apps.main.world_mut().entity_mut(camera).insert(cell);
        pump(&mut apps);
        pump_until(&mut apps, "the newer cover", settled);
        assert!(with::<MeshTag>(&mut apps).intersection(&draws).count() > draws.len() / 2);
        assert!(!with::<WorldAssetRoot>(&mut apps).is_disjoint(&fragments));
        // Near ground keeps its faces through a turn away and back.
        let meters = state(&apps).index().unwrap().header.block_meters;
        let spot = DVec3::new(middle.x, f64::from(ground.cell[1] + 3) * meters, middle.z);
        let mut near = None;
        for toward in [Vec3::NEG_Z, Vec3::X, Vec3::NEG_Z, Vec3::Z, Vec3::NEG_Z] {
            let turn = Transform::from_translation(spot.as_vec3()).looking_to(toward, Vec3::Y);
            let place = (GridCell::default(), CellLocalOffset(spot), turn);
            apps.main.world_mut().entity_mut(camera).insert(place);
            pump(&mut apps);
            pump_until(&mut apps, "the turned view", settled);
            let world = apps.main.world_mut();
            type Faces = (With<MeshTag>, With<NotShadowCaster>, Without<ChildOf>);
            let mut faces = world.query_filtered::<&Transform, Faces>();
            let places = faces.iter(world).map(|t| t.translation);
            let close = places.filter(|at| at.distance(spot.as_vec3()) < 32.);
            let drawn: BTreeSet<_> = close.map(|at| at.as_ivec3().to_array()).collect();
            assert!(!drawn.is_empty() && near.get_or_insert(drawn.clone()).is_subset(&drawn));
        }
        restore(&mut apps, &saved);
    }
    #[cfg(test)]
    {
        // Approach an exterior in the export, including one with no interior models.
        use ashfox_bevy::look::interiors::RoomLighting;
        use bevy::transform::components::GlobalTransform;
        let world = apps.main.world_mut();
        let mut buildings = world.query::<(&GlobalTransform, &RoomLighting)>();
        let Some((building, _)) = buildings.iter(world).next() else {
            return;
        };
        let near = building.translation();
        for (at, expected) in [(near, true), (near + Vec3::Y * 256., false), (near, true)] {
            apps.main.world_mut().entity_mut(camera).insert((
                CellLocalOffset(at.as_dvec3()),
                Transform::from_translation(at),
            ));
            pump(&mut apps);
            pump_until(&mut apps, "room", settled);
            assert_eq!(
                buildings
                    .iter(apps.main.world())
                    .any(|(t, r)| t.translation().distance(near) < 0.01 && r.furnished),
                expected
            );
        }
    }
    println!("Captured timeline to {}", out_dir.display());
}

#[test]
#[ignore = "requires a GPU, ASHFOX_REAL_EXPORT_DIR for the harbor pack and ASHFOX_CAPTURE_DIR"]
fn harbor_reaches_the_selected_tiles() {
    main();
}

#[test]
#[ignore = "requires a GPU and ASHFOX_REAL_EXPORT_DIR for the harbor pack"]
fn actor_waits_for_the_root_across_cancellation() {
    use bevy::prelude::*;
    use bevy::world_serialization::WorldAssetRoot;
    #[derive(Resource)]
    struct Held(AssetId<Gltf>, Gltf);
    let (mut apps, _, _) = harbor();
    let server = apps.main.world().resource::<AssetServer>().clone();
    let reader = server.get_source("embedded").unwrap().reader();
    let mut left = 2;
    let delay = move |mut files: ResMut<Assets<Gltf>>,
                      mut commands: Commands,
                      state: Res<AshfoxRegionalState>| {
        let Some(index) = state.index() else { return };
        let Some(flight) = index.header.flights.first() else {
            return;
        };
        let actions = &index.header.archetypes[flight.archetype]
            .behaviour
            .as_ref()
            .unwrap()["actions"];
        let gull = |(id, g): (_, &Gltf)| {
            g.named_animations
                .contains_key(actions["flap"].as_str().unwrap())
                .then_some(id)
        };
        let id = files.iter().find_map(gull);
        if let Some(id) = id.filter(|_| left > 0) {
            left -= 1;
            commands.insert_resource(Held(id, files.remove_untracked(id).unwrap()));
        }
    };
    apps.main
        .add_systems(Update, delay.before(ashfox_bevy::AshfoxSet::SpawnBudget));
    for cancel in [true, false] {
        let held = |a: &SubApps| a.main.world().contains_resource::<Held>();
        pump_until(&mut apps, "gull root", held);
        let w = apps.main.world_mut();
        let Held(id, file) = w.remove_resource::<Held>().unwrap();
        let path = server.get_path(id).unwrap();
        let present = || bevy::tasks::block_on(reader.read(path.path())).is_ok();
        let scene = file.scenes[0].clone();
        let mut roots = w.query::<&WorldAssetRoot>();
        let mut spawned = |w: &World| roots.iter(w).any(|r| r.0 == scene);
        assert!(!spawned(w));
        assert!(present());
        if cancel {
            let request = w.remove_resource::<AshfoxRegionalWorld>().unwrap();
            pump(&mut apps);
            assert!(!present());
            apps.main.world_mut().insert_resource(request);
        } else {
            let index = w.resource::<AshfoxRegionalState>().index().unwrap();
            let bird = &index.header.archetypes[index.header.flights[0].archetype];
            let actions = &bird.behaviour.as_ref().unwrap()["actions"];
            assert!(
                file.named_animations
                    .contains_key(actions["glide"].as_str().unwrap())
            );
            w.resource_mut::<Assets<Gltf>>().insert(id, file).unwrap();
            pump_until(&mut apps, "gull scene", |a| spawned(a.main.world()));
            assert!(!present());
        }
    }
}

#[test]
#[ignore = "requires a GPU and the two-house Harbor export in ASHFOX_REAL_EXPORT_DIR"]
fn failed_exterior_leaves_the_shared_furnishings_with_the_neighbor() {
    use ashfox_bevy::{AshfoxSet, AshfoxTileFailed, look::interiors::RoomLighting};
    use bevy::{prelude::*, world_serialization::WorldAssetRoot};
    #[derive(Resource, Default)]
    struct Failures(usize);
    let (mut apps, _, camera) = harbor();
    let fail = |mut files: ResMut<Assets<Gltf>>| {
        for (_, gltf) in files.iter_mut() {
            let mut names = gltf.named_materials.keys();
            if names.any(|m| m.ends_with("_backing_loft")) {
                gltf.scenes.clear();
            }
        }
    };
    let w = apps.main.world_mut();
    w.init_resource::<Failures>();
    w.entity_mut(camera).insert(GridCell::default());
    w.add_observer(|e: On<AshfoxTileFailed>, mut n: ResMut<Failures>| {
        assert!(e.message.contains("red_rowhouse"));
        n.0 += 1;
    });
    let mut lights = w.query::<&RoomLighting>();
    let mut roots = w.query::<&WorldAssetRoot>();
    apps.main
        .add_systems(Update, fail.before(AshfoxSet::SpawnBudget));
    let mut held = None;
    // First only Chandler Hall, then both (sharing the sconces), eviction and re-entry.
    for y in [70., 5., 5., 256., 70.] {
        let at = Vec3::new(-84., y, -25.);
        let offset = CellLocalOffset(at.as_dvec3());
        let mut eye = apps.main.world_mut().entity_mut(camera);
        eye.insert((offset, Transform::from_translation(at)));
        pump(&mut apps);
        let mut lit = |a: &SubApps| lights.iter(a.main.world()).any(|l| l.furnished);
        pump_until(&mut apps, "houses", |a| settled(a) && lit(a) == (y != 256.));
        let w = apps.main.world();
        assert_eq!(w.resource::<Failures>().0, 1);
        let state = w.resource::<AshfoxRegionalState>();
        let bytes = state.stats().unwrap().resident_bytes;
        let now = (bytes, roots.iter(w).count());
        let full = *held.get_or_insert(now);
        assert_eq!(lit(&apps), y != 256.);
        assert_eq!(now == full, y != 256.);
        assert_eq!(bytes < full.0, y == 256.);
    }
}

#[test]
#[ignore = "GPU and a flat 1 m world with a 128 px ground pattern in a 256 px array"]
fn streamed_ground_keeps_one_pattern_per_block() {
    use bevy::{camera::ScalingMode, prelude::*, render::view::screenshot::ScreenshotCaptured};
    let (mut apps, target, camera) = harbor();
    let eye = Vec3::Y * 10.;
    let mut lens = OrthographicProjection::default_3d();
    let viewport_height = 4.;
    lens.scaling_mode = ScalingMode::FixedVertical { viewport_height };
    let pose = Transform::from_translation(eye).looking_at(Vec3::ZERO, Vec3::Z);
    let cell = (GridCell::default(), CellLocalOffset(eye.as_dvec3()));
    let mut cam = apps.main.world_mut().entity_mut(camera);
    cam.insert((cell, pose, Projection::Orthographic(lens)));
    pump_until(&mut apps, "ground", settled);
    let (tx, rx) = std::sync::mpsc::channel();
    let mut shot = apps.main.world_mut().spawn(Screenshot::image(target));
    shot.observe(move |s: On<ScreenshotCaptured>| {
        let red = |x| s.image.get_color_at(x, HEIGHT / 2).unwrap().to_linear().red;
        let error = |d| (400..800).map(|x| (red(x) - red(x + d)).abs()).sum::<f32>();
        assert!(error(HEIGHT / 4) < error(HEIGHT / 8) * 0.5);
        tx.send(()).unwrap();
    });
    pump_until(&mut apps, "pattern", |_| rx.try_recv().is_ok());
}
