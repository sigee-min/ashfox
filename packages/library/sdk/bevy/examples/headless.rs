//! Minimal headless server example (`MinimalPlugins` + `AssetPlugin` + `AshfoxPlugins`).
//!
//! Run with:
//! `cargo run --example headless` (optional: `ASHFOX_REAL_EXPORT_DIR=/path/to/pack`).

use ashfox_bevy::{
    AshfoxAssetState, AshfoxAssetTracker, AshfoxChangeQueue, AshfoxGameManifest,
    AshfoxStreamingAnchor, AshfoxWorldManifest, AshfoxWorldPhase, AssetKey, FloatingOriginObserver,
    WorldGrid, build_server_app,
};
use bevy::asset::{AssetPlugin, AssetServer, Assets};
use bevy::state::state::NextState;

fn main() {
    let export_dir = std::env::var("ASHFOX_REAL_EXPORT_DIR").ok();
    let asset_plugin = match export_dir {
        Some(ref dir) => AssetPlugin {
            file_path: dir.clone(),
            ..Default::default()
        },
        None => AssetPlugin::default(),
    };
    let mut app = build_server_app(asset_plugin);
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Active);
    app.world_mut()
        .spawn((FloatingOriginObserver, AshfoxStreamingAnchor::default()));

    let key = AssetKey::new("demo_world").expect("valid key");
    app.world_mut()
        .resource_mut::<AshfoxChangeQueue>()
        .enqueue(key.clone(), "session_start");

    if export_dir.is_some() {
        let server = app.world().resource::<AssetServer>().clone();
        let mh = app
            .world_mut()
            .resource_mut::<AshfoxAssetTracker>()
            .request::<AshfoxGameManifest>(&server, key.clone(), "manifest.json")
            .handle;
        for _ in 0..400 {
            app.update();
            if matches!(
                app.world().resource::<AshfoxAssetTracker>().state(&key),
                Some(AshfoxAssetState::Ready { .. } | AshfoxAssetState::Failed { .. })
            ) {
                break;
            }
        }
        let world_meta = app
            .world()
            .resource::<Assets<AshfoxGameManifest>>()
            .get(&mh)
            .and_then(|m| m.world_handles.values().next().cloned())
            .and_then(|wh| {
                app.world()
                    .resource::<Assets<AshfoxWorldManifest>>()
                    .get(&wh)
            })
            .cloned();
        if let Some(wm) = world_meta {
            let grid = WorldGrid::from_world_manifest(&wm, 64 * 1024, 2).expect("valid grid");
            println!(
                "Loaded world '{}' ({:.0}m, {} chunks)",
                wm.id,
                wm.size,
                grid.len()
            );
            app.insert_resource(grid);
        }
    }

    for _ in 0..4 {
        app.update();
    }
    let dispatched = app.world().resource::<AshfoxChangeQueue>().dispatched_total;
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Idle);
    app.update();
    app.update();
    println!("Headless server completed cleanly (dispatched={dispatched}).");
}
