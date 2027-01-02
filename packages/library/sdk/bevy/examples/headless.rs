//! Minimal headless server example (`MinimalPlugins` + `AssetPlugin` + `AshfoxPlugins`).
//!
//! Run with:
//! `cargo run --example headless` (optional: `ASHFOX_REAL_EXPORT_DIR=/path/to/pack`).

use ashfox_bevy::{
    AshfoxAssetState, AshfoxAssetTracker, AshfoxChangeQueue, AshfoxGameManifest,
    AshfoxRegionalState, AshfoxRegionalWorlds, AshfoxWorldPhase, AssetKey, FloatingOriginObserver,
    build_server_app, foundation::regional::spatial::SpatialWorld,
};
use bevy::asset::{AssetPlugin, AssetServer, Assets};
use bevy::state::state::NextState;
use std::time::{Duration, Instant};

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
    app.world_mut().spawn(FloatingOriginObserver);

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
        let world = app
            .world()
            .resource::<Assets<AshfoxGameManifest>>()
            .get(&mh)
            .and_then(|m| m.worlds.iter().next())
            .map(|(id, entry)| AshfoxRegionalWorlds::of(id.clone(), entry));
        if let Some(world) = world {
            app.insert_resource(world);
            let until = Instant::now() + Duration::from_secs(30);
            loop {
                app.update();
                let state = app.world().resource::<AshfoxRegionalState>();
                if let Some(error) = state.error() {
                    println!("The world did not load: {error}");
                    break;
                }
                if app.world().contains_resource::<SpatialWorld>() {
                    println!("Ready for play with {} tiles", state.shown_tiles().len());
                    break;
                }
                if Instant::now() >= until {
                    println!("Timed out waiting for playable ground");
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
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
