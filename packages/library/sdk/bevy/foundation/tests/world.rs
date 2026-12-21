//! Headless contract tests for `ashfox-bevy-foundation` (no window, renderer, or GPU).

use ashfox_bevy_foundation::*;
use bevy::MinimalPlugins;
use bevy::app::{App, Update};
use bevy::asset::io::memory::{Dir, MemoryAssetReader};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer, LoadState};
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::observer::On;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Commands, ResMut};
use bevy::math::{DVec3, IVec3, Vec3};
use bevy::state::state::NextState;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::transform::components::Transform;
use std::path::Path;
use std::time::{Duration, Instant};

const WORLD_OK: &str = r#"{"schemaVersion":1,"id":"fantasy_harbor","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":-4,"heightMax":32,"heightBin":{"layout":"column_top_u16","samplesPerAxis":64,"spacing":1,"decodeMin":-4,"decodeMax":32},"horizonFile":"world_horizon.glb","chunks":[{"cx":0,"cz":0},{"cx":1,"cz":0}]}"#;
const META_OK: &str = r#"{"cx":0,"cz":0,"boundsMin":[-64,-4,-64],"boundsMax":[0,32,0],"heightMin":0,"heightMax":12,"worldHeightMin":-4,"worldHeightMax":32,"lodErrors":[0.0,0.5,1.0],"lodDistances":[64,128,256],"drawCallsLod0":4,"scatterCount":10,"poiCount":1,"settlements":["harbor_town"],"bridgeCount":0,"caveCount":0,"navRes":32,"zoneIds":["quay"],"landmarkCount":1,"giBinPath":"chunks/c_0_0.gi.bin","giBrickCount":2,"boxColliderCount":0,"voxelGi":{"schemaVersion":1,"cx":0,"cz":0}}"#;
const MANIFEST_OK: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"fantasy_harbor","kind":"world","meta":"worlds/fantasy_harbor.world.json","coordinateSystem":"gltf2","size":128,"chunkSize":64,"chunkCount":2,"files":[{"path":"worlds/fantasy_harbor.world.json","sha256":"abc","byteLength":200}]}]}"#;

#[derive(Resource, Default)]
struct StatusLog(Vec<AshfoxAssetStatusEvent>);
#[derive(Resource, Default)]
struct ShiftLog(Vec<OriginShiftEvent>);

fn pump_until(app: &mut App, done: impl Fn(&App) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done(app) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for async asset transition"
        );
        app.update();
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn mem_app(dir: Dir) -> App {
    let mut app = App::new();
    app.register_asset_source(
        AssetSourceId::Default,
        AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: dir.clone() })),
    )
    .add_plugins((
        MinimalPlugins,
        AssetPlugin::default(),
        AshfoxAssetsPlugin,
        AshfoxOriginPlugin,
    ))
    .init_resource::<StatusLog>()
    .add_observer(
        |ev: On<AshfoxAssetStatusEvent>, mut log: ResMut<StatusLog>| {
            log.0.push(ev.event().clone());
        },
    );
    app
}

#[test]
fn async_manifests_malformed_reload_cancel_and_cleanup() {
    let dir = Dir::default();
    dir.insert_asset_text(Path::new("manifest.json"), MANIFEST_OK);
    dir.insert_asset_text(Path::new("worlds/fantasy_harbor.world.json"), WORLD_OK);
    dir.insert_asset_text(Path::new("worlds/chunks/c_0_0.meta.json"), META_OK);
    dir.insert_asset_text(Path::new("unrelated.json"), r#"{"arbitrary":true}"#);

    let malformed: &[(&str, &str, &str)] = &[
        (
            "bad_unk/manifest.json",
            "game",
            r#"{"format":"ashfox-game-assets","version":1,"extra":1,"assets":[]}"#,
        ),
        (
            "bad_ver/manifest.json",
            "game",
            r#"{"format":"ashfox-game-assets","version":2,"assets":[]}"#,
        ),
        (
            "bad_dup/manifest.json",
            "game",
            r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"a","kind":"world","meta":"w.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"w.world.json","sha256":"0","byteLength":1}]},{"id":"a","kind":"world","meta":"w.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"w.world.json","sha256":"0","byteLength":1}]}]}"#,
        ),
        (
            "bad_trav/manifest.json",
            "game",
            r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"a","kind":"world","meta":"../escape.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"../escape.world.json","sha256":"0","byteLength":1}]}]}"#,
        ),
        (
            "bad_dep/manifest.json",
            "game",
            r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"a","kind":"world","meta":"missing.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"missing.world.json","sha256":"0","byteLength":1}]}]}"#,
        ),
        (
            "bad_grid.world.json",
            "world",
            r#"{"schemaVersion":1,"id":"w","size":99,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,"heightBin":{"layout":"column_top_u16","samplesPerAxis":4,"spacing":16,"decodeMin":0,"decodeMax":10},"chunks":[]}"#,
        ),
        (
            "dup_chunk.world.json",
            "world",
            r#"{"schemaVersion":1,"id":"w","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,"heightBin":{"layout":"column_top_u16","samplesPerAxis":4,"spacing":16,"decodeMin":0,"decodeMax":10},"chunks":[{"cx":0,"cz":0},{"cx":0,"cz":0}]}"#,
        ),
        (
            "oob_chunk.world.json",
            "world",
            r#"{"schemaVersion":1,"id":"w","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,"heightBin":{"layout":"column_top_u16","samplesPerAxis":4,"spacing":16,"decodeMin":0,"decodeMax":10},"chunks":[{"cx":2,"cz":0}]}"#,
        ),
        (
            "bad_bin.world.json",
            "world",
            r#"{"schemaVersion":1,"id":"w","size":64,"chunkSize":64,"chunksPerAxis":1,"seaLevel":0,"heightMin":0,"heightMax":10,"heightBin":{"layout":"column_top_u16","samplesPerAxis":4,"spacing":16,"decodeMin":10,"decodeMax":10},"chunks":[]}"#,
        ),
        (
            "chunks/c_0_0.meta.json",
            "meta",
            &META_OK.replace("\"cx\":0", "\"cx\":1"),
        ),
        (
            "chunks/c_1_0.meta.json",
            "meta",
            &META_OK
                .replace("\"cx\":0", "\"cx\":1")
                .replace("\"boundsMax\":[0", "\"boundsMax\":[-99"),
        ),
        (
            "chunks/c_2_0.meta.json",
            "meta",
            &META_OK
                .replace("\"cx\":0", "\"cx\":2")
                .replace(",\"giBrickCount\":2", ""),
        ),
    ];
    for (p, _, body) in malformed {
        dir.insert_asset_text(Path::new(p), body);
    }

    let mut app = mem_app(dir);
    let server = app.world().resource::<AssetServer>().clone();
    let unrelated = server.load_builder().load_untyped("unrelated.json");
    let k_ok = AssetKey::new("pack").unwrap();
    let k_meta = AssetKey::new("chunk_0_0").unwrap();
    let mut keys_bad = Vec::new();
    {
        let mut tracker = app.world_mut().resource_mut::<AshfoxAssetTracker>();
        let _ = tracker.request::<AshfoxGameManifest>(&server, k_ok.clone(), "manifest.json");
        let _ = tracker.request::<AshfoxChunkMeta>(
            &server,
            k_meta.clone(),
            "worlds/chunks/c_0_0.meta.json",
        );
        for (i, (p, kind, _)) in malformed.iter().enumerate() {
            let k = AssetKey::new(format!("bad_{i}")).unwrap();
            match *kind {
                "game" => {
                    let _ = tracker.request::<AshfoxGameManifest>(&server, k.clone(), *p);
                }
                "world" => {
                    let _ = tracker.request::<AshfoxWorldManifest>(&server, k.clone(), *p);
                }
                _ => {
                    let _ = tracker.request::<AshfoxChunkMeta>(&server, k.clone(), *p);
                }
            }
            keys_bad.push(k);
        }
    }

    pump_until(&mut app, |a| {
        let t = a.world().resource::<AshfoxAssetTracker>();
        let u = a
            .world()
            .resource::<AssetServer>()
            .get_load_state(&unrelated);
        matches!(u, Some(LoadState::Failed(_)))
            && !matches!(t.state(&k_ok), Some(AshfoxAssetState::Pending { .. }))
            && !matches!(t.state(&k_meta), Some(AshfoxAssetState::Pending { .. }))
            && keys_bad
                .iter()
                .all(|k| !matches!(t.state(k), Some(AshfoxAssetState::Pending { .. })))
    });
    let t = app.world().resource::<AshfoxAssetTracker>();
    assert!(
        matches!(t.state(&k_ok), Some(AshfoxAssetState::Ready { .. })),
        "{:?}",
        t.state(&k_ok)
    );
    assert!(
        matches!(t.state(&k_meta), Some(AshfoxAssetState::Ready { .. })),
        "{:?}",
        t.state(&k_meta)
    );
    for (i, k) in keys_bad.iter().enumerate() {
        assert!(
            matches!(t.state(k), Some(AshfoxAssetState::Failed { .. })),
            "row {i} ({}) got {:?}",
            malformed[i].0,
            t.state(k)
        );
    }

    // Concurrent reload supersedes generation and settles Ready.
    let g1 = app
        .world_mut()
        .resource_mut::<AshfoxAssetTracker>()
        .reload(&server, &k_ok)
        .unwrap();
    let g2 = app
        .world_mut()
        .resource_mut::<AshfoxAssetTracker>()
        .reload(&server, &k_ok)
        .unwrap();
    assert!(g2 > g1);
    pump_until(
        &mut app,
        |a| matches!(a.world().resource::<AshfoxAssetTracker>().state(&k_ok), Some(AshfoxAssetState::Ready { generation }) if *generation == g2),
    );

    // State-scoped cleanup (DespawnOnExit) despawns entity and cancels request via Remove observer.
    let k_scoped = AssetKey::new("scoped").unwrap();
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Active);
    app.update();
    let req = app
        .world_mut()
        .resource_mut::<AshfoxAssetTracker>()
        .request::<AshfoxChunkMeta>(&server, k_scoped.clone(), "worlds/chunks/c_0_0.meta.json");
    let ent = app
        .world_mut()
        .spawn((req, DespawnOnExit(AshfoxWorldPhase::Active)))
        .id();
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Idle);
    app.update();
    assert!(app.world().get_entity(ent).is_err());
    assert!(matches!(
        app.world()
            .resource::<AshfoxAssetTracker>()
            .state(&k_scoped),
        Some(AshfoxAssetState::Cancelled { .. })
    ));

    // Explicit cancel ignores late events.
    let k_cancel = AssetKey::new("cancel_me").unwrap();
    let _ = app
        .world_mut()
        .resource_mut::<AshfoxAssetTracker>()
        .request::<AshfoxChunkMeta>(&server, k_cancel.clone(), "worlds/chunks/c_0_0.meta.json");
    app.add_systems(Update, {
        let k = k_cancel.clone();
        move |mut tr: ResMut<AshfoxAssetTracker>, mut cmd: Commands| {
            let _ = tr.cancel(&k, &mut cmd);
        }
    });
    app.update();
    app.update();
    assert!(matches!(
        app.world()
            .resource::<AshfoxAssetTracker>()
            .state(&k_cancel),
        Some(AshfoxAssetState::Cancelled { .. })
    ));
    assert!(!app.world().resource::<StatusLog>().0.is_empty());
}

#[test]
fn floating_origin_oracle_jitter_and_hierarchy() {
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, AshfoxOriginPlugin))
        .init_resource::<ShiftLog>()
        .add_observer(|ev: On<OriginShiftEvent>, mut log: ResMut<ShiftLog>| {
            log.0.push(*ev.event())
        });

    let obs = app.world_mut().spawn(FloatingOriginObserver).id();
    assert!(app.world().get::<FloatingOriginRoot>(obs).is_some());
    assert!(app.world().get::<GridCell>(obs).is_some());
    assert!(app.world().get::<Transform>(obs).is_some());
    assert!(app.world().get::<CellLocalOffset>(obs).is_some());

    let child_off = Vec3::new(1.5, 2.0, -3.25);
    let root = app
        .world_mut()
        .spawn((
            FloatingOriginRoot,
            InterpolationHistory {
                prev_translation: DVec3::new(10.0, 0.0, 0.0),
                curr_translation: DVec3::new(12.5, 0.5, -1.0),
            },
        ))
        .id();
    let child = app
        .world_mut()
        .spawn((Transform::from_translation(child_off), ChildOf(root)))
        .id();
    let vel_before = {
        let h = app.world().get::<InterpolationHistory>(root).unwrap();
        h.curr_translation - h.prev_translation
    };
    let bound = local_quantization_bound(DEFAULT_CELL_SIZE_M);
    let mut max_jitter = 0.0_f64;

    let rel_offset = DVec3::new(42.3, -1.7, 19.1);
    let regimes = [
        0.0_f64,
        10_000.0,
        -10_000.0,
        100_000.0,
        -100_000.0,
        1_000_000.0,
        -10_000_000.0,
    ];
    let mut oracle_obs = DVec3::ZERO;
    for &base in &regimes {
        // Place observer near the negative cell edge so root sits across a cell seam.
        let target = DVec3::new(base - 511.7, -base * 0.125, base * 0.5 + 511.3);
        let (tc, tl) =
            normalize_cell_local(GridCell::default(), target, DEFAULT_CELL_SIZE_M).unwrap();
        let (rc, rl) = normalize_cell_local(
            GridCell::default(),
            target + rel_offset,
            DEFAULT_CELL_SIZE_M,
        )
        .unwrap();
        oracle_obs = target;
        *app.world_mut().get_mut::<GridCell>(obs).unwrap() = tc;
        *app.world_mut().get_mut::<CellLocalOffset>(obs).unwrap() = CellLocalOffset(tl);
        *app.world_mut().get_mut::<GridCell>(root).unwrap() = rc;
        *app.world_mut().get_mut::<CellLocalOffset>(root).unwrap() = CellLocalOffset(rl);
        app.update();
        let o_pos = app.world().get::<Transform>(obs).unwrap().translation;
        let r_pos = app.world().get::<Transform>(root).unwrap().translation;
        let residual = (o_pos.as_dvec3() - tl).abs().max_element();
        let jitter = ((r_pos - o_pos).as_dvec3() - rel_offset)
            .abs()
            .max_element();
        assert!(
            residual <= bound,
            "base {base}: residual {residual} > {bound}"
        );
        max_jitter = max_jitter.max(jitter);
        println!(
            "REGIME base_m={base:.0} cell={} local_res_m={residual:.6e} cam_jitter_m={jitter:.6e}",
            tc.0
        );
    }

    // 2,400 shifts crossing positive and negative seams every tick, then exact reversal back.
    let step = DVec3::new(1037.3, -19.7, -1111.1);
    let start_cell = *app.world().get::<GridCell>(obs).unwrap();
    let start_local = app.world().get::<CellLocalOffset>(obs).unwrap().0;
    for dir in [1.0_f64, -1.0_f64] {
        for _ in 0..1_200 {
            let d = step * dir;
            oracle_obs += d;
            app.world_mut().get_mut::<CellLocalOffset>(obs).unwrap().0 += d;
            app.world_mut().get_mut::<CellLocalOffset>(root).unwrap().0 += d;
            app.update();
            let c = *app.world().get::<GridCell>(obs).unwrap();
            let l = app.world().get::<CellLocalOffset>(obs).unwrap().0;
            let t = app.world().get::<Transform>(obs).unwrap().translation;
            let r_pos = app.world().get::<Transform>(root).unwrap().translation;
            let drift = (to_world_f64(c, l, DEFAULT_CELL_SIZE_M).unwrap() - oracle_obs)
                .abs()
                .max_element();
            assert!(drift < 1e-6, "accumulating drift {drift}");
            assert!((t.as_dvec3() - l).abs().max_element() <= bound);
            max_jitter = max_jitter.max(((r_pos - t).as_dvec3() - rel_offset).abs().max_element());
        }
    }
    assert_eq!(*app.world().get::<GridCell>(obs).unwrap(), start_cell);
    assert!(
        (app.world().get::<CellLocalOffset>(obs).unwrap().0 - start_local)
            .abs()
            .max_element()
            < 1e-9
    );
    assert_eq!(
        app.world().get::<Transform>(child).unwrap().translation,
        child_off
    );
    let vel_after = {
        let h = app.world().get::<InterpolationHistory>(root).unwrap();
        h.curr_translation - h.prev_translation
    };
    assert!(
        (vel_after - vel_before).abs().max_element() < 1e-6,
        "history delta drifted: {vel_before} -> {vel_after}"
    );
    assert!(app.world().resource::<OriginAnchor>().shift_count >= 2_400);
    assert!(!app.world().resource::<ShiftLog>().0.is_empty());
    assert!(matches!(
        normalize_cell_local(
            GridCell(IVec3::MAX),
            DVec3::splat(DEFAULT_CELL_SIZE_M),
            DEFAULT_CELL_SIZE_M
        ),
        Err(OriginError::CellOverflow { .. })
    ));
    println!(
        "ORACLE_SUMMARY shifts={} max_jitter_m={max_jitter:.6e} quant_bound_m={bound:.6e}",
        app.world().resource::<OriginAnchor>().shift_count
    );
}
