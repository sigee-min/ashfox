//! Native offscreen Metal client example (`--features client`).
//!
//! Renders real CLI-exported glTF assets into PNGs without opening a window:
//! - `day.png`, `twilight.png`, `storm.png`, `night.png`
//! - `env_attach.png`, `env_replace.png`, `env_remove.png` (same plan fixed)
//!
//! Writes `manifest.json` with camera, inputs, revision, frame times, and RGB probes.
//!
//! Usage:
//! `ASHFOX_REAL_EXPORT_DIR=/path/to/pack ASHFOX_CAPTURE_DIR=/tmp/ashfox-std-3444 cargo run --features client --example world`

use ashfox_bevy::{
    AshfoxInstanceMap, AshfoxLookCamera, AshfoxLookDiagnostics, AshfoxLookEnvironmentMaps,
    AshfoxLookRegistry, AshfoxLookRenderStats, AshfoxLookSun, AshfoxPlugins, AshfoxWorldPhase,
    AssetKey, EnvironmentEnergySource, GlbDecodeLimits, LookStage, plan_world_look_from_json,
    register_ashfox_glb_source, spawn_gltf_instance,
};
use bevy::MinimalPlugins;
use bevy::app::{App, SubApps};
use bevy::asset::io::AssetSourceId;
use bevy::asset::{AssetPlugin, AssetServer, Assets, RenderAssetUsages};
use bevy::camera::{Camera3d, RenderTarget};
use bevy::color::Color;
use bevy::core_pipeline::CorePipelinePlugin;
use bevy::gltf::GltfPlugin;
use bevy::image::{Image, ImagePlugin};
use bevy::light::{DirectionalLight, LightPlugin, PointLight};
use bevy::log::LogPlugin;
use bevy::math::{Quat, Vec3};
use bevy::mesh::{Mesh, Mesh3d, MeshPlugin};
use bevy::pbr::{MeshMaterial3d, PbrPlugin, StandardMaterial};
use bevy::render::RenderPlugin;
use bevy::render::render_resource::{
    Extent3d, PollType, TextureDimension, TextureFormat, TextureViewDescriptor,
    TextureViewDimension,
};
use bevy::render::renderer::RenderDevice;
use bevy::render::view::screenshot::{Screenshot, save_to_disk};
use bevy::state::state::NextState;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::transform::components::Transform;
use bevy::window::{ExitCondition, WindowPlugin};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Instant;

const WIDTH: u32 = 960;
const HEIGHT: u32 = 540;

fn solid_cubemap(rgba: [u8; 4]) -> Image {
    let mut img = Image::new_fill(
        Extent3d {
            width: 4,
            height: 4,
            depth_or_array_layers: 6,
        },
        TextureDimension::D2,
        &rgba,
        TextureFormat::Rgba8UnormSrgb,
        RenderAssetUsages::RENDER_WORLD,
    );
    img.texture_view_descriptor = Some(TextureViewDescriptor {
        dimension: Some(TextureViewDimension::Cube),
        ..Default::default()
    });
    img
}

fn patch_rain(raw: &[u8], rain: f64, fog_density: f64) -> Vec<u8> {
    let mut v: Value = serde_json::from_slice(raw).expect("valid world json");
    if let Some(atmo) = v.get_mut("atmosphere").and_then(Value::as_object_mut) {
        atmo.insert("fogDensity".into(), json!(fog_density));
        if let Some(w) = atmo.get_mut("weather").and_then(Value::as_object_mut) {
            w.insert("rain".into(), json!(rain));
            w.insert("wetness".into(), json!(rain * 0.8));
        } else {
            atmo.insert(
                "weather".into(),
                json!({
                    "rain": rain,
                    "wetness": rain * 0.8,
                    "puddleLevel": rain * 0.5,
                    "rippleRate": if rain > 0.0 { 1.5 } else { 0.0 }
                }),
            );
        }
    }
    serde_json::to_vec(&v).expect("serialize world json")
}

fn ensure_atmosphere(raw: &[u8]) -> Vec<u8> {
    let mut v: Value = serde_json::from_slice(raw).expect("valid world json");
    if v.get("atmosphere").is_none() || v["atmosphere"].is_null() {
        v["atmosphere"] = json!({
            "preset": "clear_day",
            "sunElevationDeg": 48.0,
            "sunAzimuthDeg": 215.0,
            "sunKeyRgb": [1.0, 0.99, 0.95],
            "skyBounceRgb": [0.36, 0.42, 0.52],
            "groundBounceRgb": [120, 118, 108],
            "fogColor": "#d8e2ec",
            "fogDensity": 0.0024,
            "fogHeightFalloff": 0.01,
            "clouds": { "altitude": 220.0, "coverage": 0.32, "density": 1.0, "contrast": 1.0 },
            "alpenglow": 0.08,
            "mieHalo": 0.35,
            "exposureEv": 0.2,
            "grade": { "warmRgb": [255, 224, 188], "coolRgb": [168, 198, 232] },
            "blockLightRgb": [255, 196, 128],
            "nightEmissiveGain": 1.5
        });
    }
    serde_json::to_vec(&v).expect("serialize world json")
}

fn find_export_world_and_glbs(export_dir: &Path) -> (PathBuf, Vec<String>, Vec<String>) {
    let manifest: Value =
        serde_json::from_slice(&std::fs::read(export_dir.join("manifest.json")).expect("manifest"))
            .expect("valid manifest.json");
    let assets = manifest["assets"].as_array().expect("assets array");
    let world_entry = assets
        .iter()
        .find(|a| a["kind"] == "world")
        .expect("world entry in manifest.json");
    let world_meta = export_dir.join(world_entry["meta"].as_str().expect("world meta path"));
    let world_json: Value =
        serde_json::from_slice(&std::fs::read(&world_meta).expect("world json")).expect("json");
    let world_dir = world_meta
        .parent()
        .and_then(|p| p.strip_prefix(export_dir).ok())
        .unwrap_or_else(|| Path::new(""));
    let mut chunk_glbs = Vec::new();
    if let Some(chunks) = world_json["chunks"].as_array() {
        for c in chunks {
            let cx = c["cx"].as_i64().unwrap_or(0);
            let cz = c["cz"].as_i64().unwrap_or(0);
            let rel = world_dir.join(format!("chunks/c_{cx}_{cz}.glb"));
            if export_dir.join(&rel).is_file() {
                chunk_glbs.push(rel.to_string_lossy().into_owned());
            }
        }
    }
    let mut model_glbs = Vec::new();
    for a in assets {
        if matches!(a["kind"].as_str(), Some("model" | "structure"))
            && let Some(m) = a["model"].as_str()
            && export_dir.join(m).is_file()
        {
            model_glbs.push(m.to_owned());
        }
    }
    (world_meta, chunk_glbs, model_glbs)
}

fn pump(sub_apps: &mut SubApps) -> f64 {
    let t0 = Instant::now();
    sub_apps.update();
    sub_apps
        .main
        .world()
        .resource::<RenderDevice>()
        .wgpu_device()
        .poll(PollType::Wait {
            submission_index: None,
            timeout: None,
        })
        .expect("gpu poll");
    t0.elapsed().as_secs_f64() * 1000.0
}

fn capture(
    sub_apps: &mut SubApps,
    target_img: &bevy::asset::Handle<Image>,
    out_path: PathBuf,
) -> Vec<f64> {
    let mut times = Vec::new();
    for _ in 0..3 {
        times.push(pump(sub_apps));
    }
    sub_apps
        .main
        .world_mut()
        .spawn(Screenshot::image(target_img.clone()))
        .observe(save_to_disk(out_path));
    for _ in 0..4 {
        times.push(pump(sub_apps));
    }
    times
}

fn png_mean_rgb(path: &Path) -> [f64; 3] {
    let data = std::fs::read(path).expect("read png");
    let img = Image::from_buffer(
        &data,
        bevy::image::ImageType::Extension("png"),
        bevy::image::CompressedImageFormats::NONE,
        false,
        bevy::image::ImageSampler::Default,
        RenderAssetUsages::MAIN_WORLD,
    )
    .expect("decode png");
    let bytes = img.data.as_deref().expect("png bytes");
    let step = bytes.len().max(4) / 4;
    let (mut r, mut g, mut b) = (0.0_f64, 0.0_f64, 0.0_f64);
    for px in bytes.as_chunks::<4>().0 {
        r += f64::from(px[0]);
        g += f64::from(px[1]);
        b += f64::from(px[2]);
    }
    let n = step as f64;
    [r / n, g / n, b / n]
}

fn main() {
    let export_dir = PathBuf::from(
        std::env::var("ASHFOX_REAL_EXPORT_DIR")
            .expect("ASHFOX_REAL_EXPORT_DIR must point at a CLI-exported game-assets pack"),
    );
    let out_dir = PathBuf::from(
        std::env::var("ASHFOX_CAPTURE_DIR").unwrap_or_else(|_| "/tmp/ashfox-std-3444".into()),
    );
    std::fs::create_dir_all(&out_dir).expect("create capture dir");

    let (world_meta_path, chunk_glbs, model_glbs) = find_export_world_and_glbs(&export_dir);
    let raw_world_json = ensure_atmosphere(&std::fs::read(&world_meta_path).expect("world json"));
    let storm_json = patch_rain(&raw_world_json, 1.0, 0.012);

    let mut app = App::new();
    // Register the normalizing GLB source BEFORE AssetPlugin so original CLI GLBs load directly.
    register_ashfox_glb_source(
        &mut app,
        AssetSourceId::Default,
        &export_dir,
        GlbDecodeLimits::default(),
    );
    app.add_plugins((
        MinimalPlugins,
        LogPlugin::default(),
        bevy::diagnostic::DiagnosticsPlugin,
        WindowPlugin {
            primary_window: None,
            exit_condition: ExitCondition::DontExit,
            ..Default::default()
        },
        AssetPlugin {
            file_path: export_dir.to_string_lossy().into_owned(),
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

    let mut sub_apps = std::mem::take(app.sub_apps_mut());
    let key = AssetKey::new("capture_world").expect("valid key");

    let target_handle = {
        let mut target =
            Image::new_target_texture(WIDTH, HEIGHT, TextureFormat::Rgba8UnormSrgb, None);
        target.asset_usage = RenderAssetUsages::RENDER_WORLD;
        sub_apps
            .main
            .world_mut()
            .resource_mut::<Assets<Image>>()
            .add(target)
    };
    let (warm_d, warm_s, cool_d, cool_s) = {
        let mut imgs = sub_apps.main.world_mut().resource_mut::<Assets<Image>>();
        (
            imgs.add(solid_cubemap([255, 165, 90, 255])),
            imgs.add(solid_cubemap([255, 190, 120, 255])),
            imgs.add(solid_cubemap([80, 175, 255, 255])),
            imgs.add(solid_cubemap([120, 200, 255, 255])),
        )
    };

    let camera_pos = Vec3::new(92.0, 34.0, 96.0);
    let camera_target = Vec3::new(-2.0, 12.0, 6.0);
    let cam_tf = Transform::from_translation(camera_pos).looking_at(camera_target, Vec3::Y);

    let cam_entity = {
        let w = sub_apps.main.world_mut();
        w.resource_mut::<NextState<AshfoxWorldPhase>>()
            .set(AshfoxWorldPhase::Active);
        let cam = w
            .spawn((
                Camera3d::default(),
                bevy::pbr::AtmosphereSettings::default(),
                RenderTarget::Image(target_handle.clone().into()),
                cam_tf,
                AshfoxLookCamera { key: key.clone() },
                DespawnOnExit(AshfoxWorldPhase::Active),
            ))
            .id();
        w.spawn((
            DirectionalLight {
                shadow_maps_enabled: true,
                ..Default::default()
            },
            Transform::from_rotation(Quat::from_euler(bevy::math::EulerRot::XYZ, -0.7, 0.5, 0.0)),
            AshfoxLookSun { key: key.clone() },
            DespawnOnExit(AshfoxWorldPhase::Active),
        ));
        w.spawn((
            PointLight {
                color: Color::srgb(1.0, 0.72, 0.36),
                intensity: 120_000.0,
                range: 36.0,
                ..Default::default()
            },
            Transform::from_xyz(0.0, 6.0, 8.0),
            DespawnOnExit(AshfoxWorldPhase::Active),
        ));
        // Reference metallic/rough calibration spheres so env-map attach/replace/remove is unmistakably visible.
        let mut meshes = w.resource_mut::<Assets<Mesh>>();
        let sphere = meshes.add(bevy::shape::Sphere::new(2.2));
        let mut mats = w.resource_mut::<Assets<StandardMaterial>>();
        let chrome = mats.add(StandardMaterial {
            base_color: Color::WHITE,
            metallic: 1.0,
            perceptual_roughness: 0.15,
            ..Default::default()
        });
        let matte = mats.add(StandardMaterial {
            base_color: Color::srgb(0.85, 0.85, 0.85),
            metallic: 0.0,
            perceptual_roughness: 0.85,
            ..Default::default()
        });
        let sphere2 = sphere.clone();
        w.spawn((
            Mesh3d(sphere),
            MeshMaterial3d(chrome),
            Transform::from_xyz(68.0, 24.0, 74.0),
            DespawnOnExit(AshfoxWorldPhase::Active),
        ));
        w.spawn((
            Mesh3d(sphere2),
            MeshMaterial3d(matte),
            Transform::from_xyz(74.0, 24.0, 68.0),
            DespawnOnExit(AshfoxWorldPhase::Active),
        ));
        cam
    };

    // Instantiate real exported GLB scenes via AssetServer + GltfAssetLabel::Scene(0).
    let asset_server = sub_apps.main.world().resource::<AssetServer>().clone();
    let mut spawned = Vec::new();
    let mut spawned_keys = Vec::new();
    for (idx, rel) in chunk_glbs.iter().enumerate() {
        let ik = AssetKey::new(format!("chunk_{idx}")).expect("key");
        let w = sub_apps.main.world_mut();
        w.resource_scope(|wd, mut map: bevy::ecs::world::Mut<AshfoxInstanceMap>| {
            let mut cmd = wd.commands();
            let ent = spawn_gltf_instance(
                &mut cmd,
                &asset_server,
                &mut map,
                ik.clone(),
                rel.clone(),
                0,
            );
            cmd.entity(ent)
                .insert(ashfox_bevy::AshfoxLookSceneRoot { key: key.clone() });
            spawned.push(ent);
        });
        spawned_keys.push(ik);
    }
    for (idx, rel) in model_glbs.iter().take(2).enumerate() {
        let ik = AssetKey::new(format!("model_{idx}")).expect("key");
        let w = sub_apps.main.world_mut();
        w.resource_scope(|wd, mut map: bevy::ecs::world::Mut<AshfoxInstanceMap>| {
            let mut cmd = wd.commands();
            let ent = spawn_gltf_instance(
                &mut cmd,
                &asset_server,
                &mut map,
                ik.clone(),
                rel.clone(),
                0,
            );
            cmd.entity(ent).insert((
                ashfox_bevy::AshfoxLookSceneRoot { key: key.clone() },
                Transform::from_xyz(66.0 + (idx as f32) * 10.0, 20.0, 66.0 - (idx as f32) * 8.0),
            ));
            spawned.push(ent);
        });
        spawned_keys.push(ik);
    }

    // Set initial noon plan and wait until every original GLB emits WorldInstanceReady.
    let initial_plan = plan_world_look_from_json(
        key.clone(),
        &raw_world_json,
        Some(LookStage::Noon),
        EnvironmentEnergySource::default(),
    )
    .expect("day plan");
    sub_apps
        .main
        .world_mut()
        .resource_mut::<AshfoxLookRegistry>()
        .set(initial_plan);
    let ready_deadline = Instant::now() + std::time::Duration::from_secs(60);
    loop {
        pump(&mut sub_apps);
        let map = sub_apps.main.world().resource::<AshfoxInstanceMap>();
        if spawned_keys.iter().all(|ik| map.is_ready(ik)) {
            break;
        }
        assert!(
            Instant::now() < ready_deadline,
            "timed out waiting for WorldInstanceReady ({}/{})",
            spawned_keys.iter().filter(|ik| map.is_ready(ik)).count(),
            spawned_keys.len()
        );
    }
    let ready_count = spawned_keys.len();
    for _ in 0..4 {
        pump(&mut sub_apps);
    }

    let mut records = Vec::new();
    let shots = [
        (
            "day",
            &raw_world_json[..],
            LookStage::Noon,
            EnvironmentEnergySource::default(),
        ),
        (
            "twilight",
            &raw_world_json[..],
            LookStage::GoldenHour,
            EnvironmentEnergySource::default(),
        ),
        (
            "storm",
            &storm_json[..],
            LookStage::Noon,
            EnvironmentEnergySource::default(),
        ),
        (
            "night",
            &raw_world_json[..],
            LookStage::Night,
            EnvironmentEnergySource::default(),
        ),
    ];

    for (name, bytes, stage, env_src) in shots {
        let plan =
            plan_world_look_from_json(key.clone(), bytes, Some(stage), env_src).expect("plan");
        let rev = sub_apps
            .main
            .world_mut()
            .resource_mut::<AshfoxLookRegistry>()
            .set(plan);
        let path = out_dir.join(format!("{name}.png"));
        let frame_ms = capture(&mut sub_apps, &target_handle, path.clone());
        let mean_rgb = png_mean_rgb(&path);
        records.push(json!({
            "name": name,
            "path": path.to_string_lossy(),
            "stage": stage.as_str(),
            "revision": rev,
            "envMode": "atmosphere_ibl",
            "frameTimesMs": frame_ms,
            "meanRgb": mean_rgb,
        }));
    }

    // Fixed EnvironmentMap plan: attach warm -> replace cool -> remove (no stale lighting).
    let fixed_env_plan = plan_world_look_from_json(
        key.clone(),
        &raw_world_json,
        Some(LookStage::Night),
        EnvironmentEnergySource::EnvironmentMap {
            intensity_cd_m2: Some(2_500.0),
        },
    )
    .expect("fixed env plan");
    let fixed_rev = sub_apps
        .main
        .world_mut()
        .resource_mut::<AshfoxLookRegistry>()
        .set(fixed_env_plan);
    let env_transitions = [
        ("env_attach", Some((warm_d, warm_s))),
        ("env_replace", Some((cool_d, cool_s))),
        ("env_remove", None),
    ];
    for (name, pair) in &env_transitions {
        let mut ec = sub_apps.main.world_mut().entity_mut(cam_entity);
        match pair {
            Some((d, s)) => {
                ec.insert(AshfoxLookEnvironmentMaps {
                    diffuse: Some(d.clone()),
                    specular: Some(s.clone()),
                });
            }
            None => {
                ec.remove::<AshfoxLookEnvironmentMaps>();
            }
        }
        let path = out_dir.join(format!("{name}.png"));
        let frame_ms = capture(&mut sub_apps, &target_handle, path.clone());
        let mean_rgb = png_mean_rgb(&path);
        records.push(json!({
            "name": name,
            "path": path.to_string_lossy(),
            "stage": "night",
            "revision": fixed_rev,
            "envMode": name,
            "frameTimesMs": frame_ms,
            "meanRgb": mean_rgb,
        }));
    }

    let stats = sub_apps
        .main
        .world()
        .resource::<AshfoxLookRenderStats>()
        .clone();
    let diag_count = sub_apps
        .main
        .world()
        .resource::<AshfoxLookDiagnostics>()
        .entries
        .len();
    let adapter = sub_apps
        .main
        .world()
        .resource::<bevy::render::renderer::RenderAdapterInfo>();
    let manifest = json!({
        "width": WIDTH,
        "height": HEIGHT,
        "backend": "metal-offscreen",
        "adapter": {
            "name": adapter.name,
            "backend": format!("{:?}", adapter.backend),
            "deviceType": format!("{:?}", adapter.device_type),
            "driver": adapter.driver,
            "driverInfo": adapter.driver_info,
        },
        "instancesReady": ready_count,
        "exportDir": export_dir.to_string_lossy(),
        "worldMeta": world_meta_path.to_string_lossy(),
        "chunkGlbs": chunk_glbs,
        "modelGlbs": model_glbs.iter().take(2).collect::<Vec<_>>(),
        "camera": { "position": camera_pos.to_array(), "target": camera_target.to_array() },
        "renderStats": {
            "materialsCreated": stats.materials_created,
            "materialsReused": stats.materials_reused,
            "materialsUpdated": stats.materials_updated,
            "mediumsCreated": stats.mediums_created,
            "mediumsUpdated": stats.mediums_updated,
            "cameraSyncs": stats.camera_syncs,
            "sunSyncs": stats.sun_syncs,
            "readinessEvents": stats.readiness_events,
            "skippedUnchanged": stats.skipped_unchanged,
        },
        "diagnosticCount": diag_count,
        "captures": records,
    });
    std::fs::write(
        out_dir.join("manifest.json"),
        serde_json::to_string_pretty(&manifest).expect("pretty manifest"),
    )
    .expect("write manifest.json");
    println!(
        "Captured {} PNGs to {} (readiness_events={}, materials_created={}, diagnostics={})",
        shots.len() + env_transitions.len(),
        out_dir.display(),
        stats.readiness_events,
        stats.materials_created,
        diag_count,
    );
}
