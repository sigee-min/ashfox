//! Headless contract tests for `ashfox-bevy-foundation` (no window, renderer, or GPU).

use ashfox_bevy_foundation::*;
use bevy::app::{App, Update};
use bevy::asset::io::memory::{Dir, MemoryAssetReader};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer, Assets, LoadState};
use bevy::ecs::system::ResMut;
use bevy::ecs::{hierarchy::ChildOf, observer::On, resource::Resource, system::Commands};
use bevy::math::{DVec3, IVec3, Vec3};
use bevy::state::{state::NextState, state_scoped::DespawnOnExit};
use bevy::{MinimalPlugins, transform::components::Transform};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const WORLD_OK: &str = r#"{"schemaVersion":1,"id":"fantasy_harbor","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":-4,"heightMax":32,"heightBin":{"layout":"column_top_u16","samplesPerAxis":64,"spacing":1,"decodeMin":-4,"decodeMax":32},"horizonFile":"world_horizon.glb","chunks":[{"cx":0,"cz":0},{"cx":1,"cz":0}]}"#;
const META_OK: &str = r#"{"cx":0,"cz":0,"boundsMin":[-64,-4,-64],"boundsMax":[0,32,0],"heightMin":0,"heightMax":12,"worldHeightMin":-4,"worldHeightMax":32,"lodErrors":[0.0,0.5,1.0],"lodDistances":[64,128,256],"drawCallsLod0":4,"scatterCount":10,"poiCount":1,"settlements":["harbor_town"],"bridgeCount":0,"caveCount":0,"navRes":32,"zoneIds":["quay"],"landmarkCount":1,"giBinPath":"chunks/c_0_0.gi.bin","giBrickCount":2,"boxColliderCount":0,"voxelGi":{"schemaVersion":1,"cx":0,"cz":0}}"#;
const MANIFEST_OK: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"fantasy_harbor","kind":"world","meta":"worlds/fantasy_harbor.world.json","coordinateSystem":"gltf2","size":128,"chunkSize":64,"chunkCount":2,"files":[{"path":"worlds/fantasy_harbor.world.json","sha256":"abc","byteLength":200}]}]}"#;

#[derive(Resource, Default)]
struct StatusLog(Vec<AshfoxAssetStatusEvent>);
#[derive(Resource, Default)]
struct ShiftLog(Vec<OriginShiftEvent>);

fn make_app(mem: Option<Dir>, plugin: AssetPlugin) -> App {
    let mut app = App::new();
    if let Some(dir) = mem {
        let src =
            AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: dir.clone() }));
        app.register_asset_source(AssetSourceId::Default, src);
    }
    let plugins = (
        MinimalPlugins,
        plugin,
        AshfoxAssetsPlugin,
        AshfoxOriginPlugin,
    );
    app.add_plugins(plugins)
        .init_resource::<StatusLog>()
        .add_observer(
            |ev: On<AshfoxAssetStatusEvent>, mut log: ResMut<StatusLog>| {
                log.0.push(ev.event().clone())
            },
        );
    app
}

fn key(s: &str) -> AssetKey {
    AssetKey::new(s).unwrap()
}
fn tr(app: &App) -> &AshfoxAssetTracker {
    app.world().resource::<AshfoxAssetTracker>()
}
fn tr_mut(app: &mut App) -> bevy::ecs::world::Mut<'_, AshfoxAssetTracker> {
    app.world_mut().resource_mut()
}
fn st(app: &App, k: &AssetKey) -> Option<AshfoxAssetState> {
    tr(app).state(k).cloned()
}
fn settled(app: &App, k: &AssetKey) -> bool {
    !matches!(
        tr(app).state(k),
        None | Some(AshfoxAssetState::Pending { .. })
    )
}
fn ready(app: &App, k: &AssetKey) -> bool {
    matches!(tr(app).state(k), Some(AshfoxAssetState::Ready { .. }))
}
fn ready_gen(app: &App, k: &AssetKey, g: u64) -> bool {
    matches!(tr(app).state(k), Some(AshfoxAssetState::Ready { generation }) if *generation == g)
}
fn failed(app: &App, k: &AssetKey) -> bool {
    matches!(tr(app).state(k), Some(AshfoxAssetState::Failed { .. }))
}
fn cancelled(app: &App, k: &AssetKey) -> bool {
    matches!(tr(app).state(k), Some(AshfoxAssetState::Cancelled { .. }))
}
fn pump(app: &mut App, done: impl Fn(&App) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done(app) {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for async transition"
        );
        app.update();
        std::thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn async_manifests_malformed_reload_cancel_and_cleanup() {
    let dir = Dir::default();
    let put = |p: &str, s: &str| dir.insert_asset_text(Path::new(p), s);
    put("manifest.json", MANIFEST_OK);
    put("worlds/fantasy_harbor.world.json", WORLD_OK);
    put("worlds/chunks/c_0_0.meta.json", META_OK);
    put("unrelated.json", r#"{"arbitrary":true}"#);

    let g = r#"{"id":"a","kind":"world","meta":"w.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"w.world.json","sha256":"0","byteLength":1}]}"#;
    let b = r#""heightBin":{"layout":"column_top_u16","samplesPerAxis":4,"spacing":16,"decodeMin":0,"decodeMax":10}"#;
    let bad = [
        (
            "b0/manifest.json",
            "g",
            r#"{"format":"ashfox-game-assets","version":1,"extra":1,"assets":[]}"#.into(),
        ),
        (
            "b1/manifest.json",
            "g",
            r#"{"format":"ashfox-game-assets","version":2,"assets":[]}"#.into(),
        ),
        (
            "b2/manifest.json",
            "g",
            format!(r#"{{"format":"ashfox-game-assets","version":1,"assets":[{g},{g}]}}"#),
        ),
        (
            "b3/manifest.json",
            "g",
            format!(
                r#"{{"format":"ashfox-game-assets","version":1,"assets":[{}]}}"#,
                g.replace("w.world.json", "../e.world.json")
            ),
        ),
        (
            "b4/manifest.json",
            "g",
            format!(
                r#"{{"format":"ashfox-game-assets","version":1,"assets":[{}]}}"#,
                g.replace("w.world.json", "missing.world.json")
            ),
        ),
        (
            "w0.world.json",
            "w",
            format!(
                r#"{{"schemaVersion":1,"id":"w","size":99,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,{b},"chunks":[]}}"#
            ),
        ),
        (
            "w1.world.json",
            "w",
            format!(
                r#"{{"schemaVersion":1,"id":"w","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,{b},"chunks":[{{"cx":0,"cz":0}},{{"cx":0,"cz":0}}]}}"#
            ),
        ),
        (
            "w2.world.json",
            "w",
            format!(
                r#"{{"schemaVersion":1,"id":"w","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":0,"heightMax":10,{b},"chunks":[{{"cx":2,"cz":0}}]}}"#
            ),
        ),
        (
            "w3.world.json",
            "w",
            format!(
                r#"{{"schemaVersion":1,"id":"w","size":64,"chunkSize":64,"chunksPerAxis":1,"seaLevel":0,"heightMin":0,"heightMax":10,{},"chunks":[]}}"#,
                b.replace("Min\":0", "Min\":10")
            ),
        ),
        (
            "chunks/c_0_0.meta.json",
            "m",
            META_OK.replace("\"cx\":0", "\"cx\":1"),
        ),
        (
            "chunks/c_1_0.meta.json",
            "m",
            META_OK
                .replace("\"cx\":0", "\"cx\":1")
                .replace("\"boundsMax\":[0", "\"boundsMax\":[-99"),
        ),
        (
            "chunks/c_2_0.meta.json",
            "m",
            META_OK
                .replace("\"cx\":0", "\"cx\":2")
                .replace(",\"giBrickCount\":2", ""),
        ),
    ];
    for (p, _, body) in &bad {
        put(p, body);
    }

    let mut app = make_app(Some(dir.clone()), AssetPlugin::default());
    let srv = app.world().resource::<AssetServer>().clone();
    let unrelated = srv.load_builder().load_untyped("unrelated.json");
    let (k_ok, k_meta) = (key("pack"), key("chunk"));
    tr_mut(&mut app).request::<AshfoxGameManifest>(&srv, k_ok.clone(), "manifest.json");
    tr_mut(&mut app).request::<AshfoxChunkMeta>(
        &srv,
        k_meta.clone(),
        "worlds/chunks/c_0_0.meta.json",
    );
    let bad_keys: Vec<_> = bad
        .iter()
        .enumerate()
        .map(|(i, (p, kind, _))| {
            let k = key(&format!("b{i}"));
            match *kind {
                "g" => {
                    tr_mut(&mut app).request::<AshfoxGameManifest>(&srv, k.clone(), *p);
                }
                "w" => {
                    tr_mut(&mut app).request::<AshfoxWorldManifest>(&srv, k.clone(), *p);
                }
                _ => {
                    tr_mut(&mut app).request::<AshfoxChunkMeta>(&srv, k.clone(), *p);
                }
            }
            k
        })
        .collect();
    pump(&mut app, |a| {
        matches!(
            a.world()
                .resource::<AssetServer>()
                .get_load_state(&unrelated),
            Some(LoadState::Failed(_))
        ) && settled(a, &k_ok)
            && settled(a, &k_meta)
            && bad_keys.iter().all(|k| settled(a, k))
    });
    assert!(ready(&app, &k_ok) && ready(&app, &k_meta));
    for (i, k) in bad_keys.iter().enumerate() {
        assert!(failed(&app, k), "row {i} ({}): {:?}", bad[i].0, st(&app, k));
    }

    // Cached load settles without waiting for a new Bevy AssetEvent.
    let k_cached = key("cached");
    tr_mut(&mut app).request::<AshfoxChunkMeta>(
        &srv,
        k_cached.clone(),
        "worlds/chunks/c_0_0.meta.json",
    );
    assert!(ready(&app, &k_cached));
    app.update();
    assert!(
        app.world()
            .resource::<StatusLog>()
            .0
            .iter()
            .any(|e| e.key == k_cached && matches!(e.state, AshfoxAssetState::Ready { .. }))
    );

    // Distinguishable concurrent reloads coalesce so the newest payload wins with monotonic events.
    put("r/c_0_0.meta.json", META_OK);
    let k_rel = key("rel");
    let rel_id = tr_mut(&mut app)
        .request::<AshfoxChunkMeta>(&srv, k_rel.clone(), "r/c_0_0.meta.json")
        .handle
        .id();
    pump(&mut app, |a| ready(a, &k_rel));
    put(
        "r/c_0_0.meta.json",
        &META_OK.replace("\"heightMax\":12", "\"heightMax\":20"),
    );
    let g2 = tr_mut(&mut app).reload(&srv, &k_rel).unwrap();
    put(
        "r/c_0_0.meta.json",
        &META_OK.replace("\"heightMax\":12", "\"heightMax\":30"),
    );
    let g3 = tr_mut(&mut app).reload(&srv, &k_rel).unwrap();
    assert!(g3 > g2);
    pump(&mut app, |a| ready_gen(a, &k_rel, g3));
    assert_eq!(
        app.world()
            .resource::<Assets<AshfoxChunkMeta>>()
            .get(rel_id)
            .unwrap()
            .height_max,
        30.0
    );
    let rel_ev: Vec<u64> = app
        .world()
        .resource::<StatusLog>()
        .0
        .iter()
        .filter_map(|e| match (e.key == k_rel, &e.state) {
            (true, AshfoxAssetState::Ready { generation }) => Some(*generation),
            _ => None,
        })
        .collect();
    assert!(
        rel_ev.len() == 2 && rel_ev[1] == g3 && rel_ev[0] < rel_ev[1],
        "{rel_ev:?}"
    );

    // Same-key reload followed by DespawnOnExit releases handle; no stale Pending(0) component.
    put("s/c_0_0.meta.json", META_OK);
    let k_sc = key("scoped");
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Active);
    app.update();
    let req = tr_mut(&mut app).request::<AshfoxChunkMeta>(&srv, k_sc.clone(), "s/c_0_0.meta.json");
    let sc_id = req.handle.id();
    let ent = app
        .world_mut()
        .spawn((req, DespawnOnExit(AshfoxWorldPhase::Active)))
        .id();
    assert!(app.world().get::<AshfoxAssetState>(ent).is_none());
    pump(&mut app, |a| ready(a, &k_sc));
    let _ = tr_mut(&mut app).reload(&srv, &k_sc).unwrap();
    app.world_mut()
        .resource_mut::<NextState<AshfoxWorldPhase>>()
        .set(AshfoxWorldPhase::Idle);
    app.update();
    app.update();
    assert!(app.world().get_entity(ent).is_err() && cancelled(&app, &k_sc));
    assert!(tr(&app).handle::<AshfoxChunkMeta>(&k_sc).is_none());
    assert!(
        app.world()
            .resource::<Assets<AshfoxChunkMeta>>()
            .get(sc_id)
            .is_none()
    );

    // Stale owner removal cannot cancel its replacement; removing the replacement cancels it.
    let k_own = key("owned");
    let r1 = tr_mut(&mut app).request::<AshfoxChunkMeta>(
        &srv,
        k_own.clone(),
        "worlds/chunks/c_0_0.meta.json",
    );
    let e1 = app.world_mut().spawn(r1).id();
    let r2 = tr_mut(&mut app).request::<AshfoxChunkMeta>(
        &srv,
        k_own.clone(),
        "worlds/chunks/c_0_0.meta.json",
    );
    let e2 = app.world_mut().spawn(r2).id();
    app.world_mut().despawn(e1);
    app.update();
    assert!(ready(&app, &k_own));
    app.world_mut().despawn(e2);
    app.update();
    assert!(cancelled(&app, &k_own));

    // Explicit cancellation ignores late events.
    let k_can = key("cancel");
    tr_mut(&mut app).request::<AshfoxChunkMeta>(
        &srv,
        k_can.clone(),
        "worlds/chunks/c_0_0.meta.json",
    );
    app.add_systems(
        Update,
        move |mut t: ResMut<AshfoxAssetTracker>, mut cmd: Commands| {
            let _ = t.cancel(&k_can, &mut cmd);
        },
    );
    app.update();
    app.update();
    assert!(cancelled(&app, &key("cancel")));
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
    assert!(
        app.world().get::<FloatingOriginRoot>(obs).is_some()
            && app.world().get::<GridCell>(obs).is_some()
    );
    assert!(
        app.world().get::<Transform>(obs).is_some()
            && app.world().get::<CellLocalOffset>(obs).is_some()
    );

    let child_off = Vec3::new(1.5, 2.0, -3.25);
    let hist = InterpolationHistory {
        prev_translation: DVec3::new(10.0, 0.0, 0.0),
        curr_translation: DVec3::new(12.5, 0.5, -1.0),
    };
    let root = app.world_mut().spawn((FloatingOriginRoot, hist)).id();
    let child = app
        .world_mut()
        .spawn((Transform::from_translation(child_off), ChildOf(root)))
        .id();
    let vel_before = hist.curr_translation - hist.prev_translation;
    let (bound, rel_off, mut max_jit, mut oracle) = (
        local_quantization_bound(DEFAULT_CELL_SIZE_M),
        DVec3::new(42.3, -1.7, 19.1),
        0.0_f64,
        DVec3::ZERO,
    );

    for base in [
        0.0_f64,
        10_000.0,
        -10_000.0,
        100_000.0,
        -100_000.0,
        1_000_000.0,
        -10_000_000.0,
    ] {
        let tgt = DVec3::new(base - 511.7, -base * 0.125, base * 0.5 + 511.3);
        let (tc, tl) = normalize_cell_local(GridCell::default(), tgt, DEFAULT_CELL_SIZE_M).unwrap();
        let (rc, rl) =
            normalize_cell_local(GridCell::default(), tgt + rel_off, DEFAULT_CELL_SIZE_M).unwrap();
        oracle = tgt;
        *app.world_mut().get_mut::<GridCell>(obs).unwrap() = tc;
        *app.world_mut().get_mut::<CellLocalOffset>(obs).unwrap() = CellLocalOffset(tl);
        *app.world_mut().get_mut::<GridCell>(root).unwrap() = rc;
        *app.world_mut().get_mut::<CellLocalOffset>(root).unwrap() = CellLocalOffset(rl);
        app.update();
        let (op, rp) = (
            app.world().get::<Transform>(obs).unwrap().translation,
            app.world().get::<Transform>(root).unwrap().translation,
        );
        let (res, jit) = (
            (op.as_dvec3() - tl).abs().max_element(),
            ((rp - op).as_dvec3() - rel_off).abs().max_element(),
        );
        assert!(res <= bound, "base {base}: residual {res} > {bound}");
        max_jit = max_jit.max(jit);
        println!(
            "REGIME base_m={base:.0} cell={} local_res_m={res:.6e} cam_jitter_m={jit:.6e}",
            tc.0
        );
    }

    let step = DVec3::new(1037.3, -19.7, -1111.1);
    let (sc, sl) = (
        *app.world().get::<GridCell>(obs).unwrap(),
        app.world().get::<CellLocalOffset>(obs).unwrap().0,
    );
    for dir in [1.0_f64, -1.0_f64] {
        for _ in 0..1_200 {
            let d = step * dir;
            oracle += d;
            app.world_mut().get_mut::<CellLocalOffset>(obs).unwrap().0 += d;
            app.world_mut().get_mut::<CellLocalOffset>(root).unwrap().0 += d;
            app.update();
            let (c, l) = (
                *app.world().get::<GridCell>(obs).unwrap(),
                app.world().get::<CellLocalOffset>(obs).unwrap().0,
            );
            let (t, rp) = (
                app.world().get::<Transform>(obs).unwrap().translation,
                app.world().get::<Transform>(root).unwrap().translation,
            );
            assert!(
                (to_world_f64(c, l, DEFAULT_CELL_SIZE_M).unwrap() - oracle)
                    .abs()
                    .max_element()
                    < 1e-6
            );
            assert!((t.as_dvec3() - l).abs().max_element() <= bound);
            max_jit = max_jit.max(((rp - t).as_dvec3() - rel_off).abs().max_element());
        }
    }
    let h = app.world().get::<InterpolationHistory>(root).unwrap();
    assert_eq!(*app.world().get::<GridCell>(obs).unwrap(), sc);
    assert!(
        (app.world().get::<CellLocalOffset>(obs).unwrap().0 - sl)
            .abs()
            .max_element()
            < 1e-9
    );
    assert_eq!(
        app.world().get::<Transform>(child).unwrap().translation,
        child_off
    );
    assert!(
        ((h.curr_translation - h.prev_translation) - vel_before)
            .abs()
            .max_element()
            < 1e-6
    );
    assert!(
        app.world().resource::<OriginAnchor>().shift_count >= 2_400
            && !app.world().resource::<ShiftLog>().0.is_empty()
    );
    assert!(matches!(
        normalize_cell_local(
            GridCell(IVec3::MAX),
            DVec3::splat(DEFAULT_CELL_SIZE_M),
            DEFAULT_CELL_SIZE_M
        ),
        Err(OriginError::CellOverflow { .. })
    ));
    println!(
        "ORACLE_SUMMARY shifts={} max_jitter_m={max_jit:.6e} quant_bound_m={bound:.6e}",
        app.world().resource::<OriginAnchor>().shift_count
    );
}

#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    let dir = PathBuf::from(
        std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR must be set"),
    );
    let read_json = |p: &Path| {
        serde_json::from_slice::<Value>(&std::fs::read(p).expect("missing file")).unwrap()
    };
    let m_raw = read_json(&dir.join("manifest.json"));
    let mut app = make_app(
        None,
        AssetPlugin {
            file_path: dir.to_string_lossy().into_owned(),
            ..Default::default()
        },
    );
    let srv = app.world().resource::<AssetServer>().clone();
    let k_pack = key("real_pack");
    let req = tr_mut(&mut app).request::<AshfoxGameManifest>(&srv, k_pack.clone(), "manifest.json");
    pump(&mut app, |a| settled(a, &k_pack));
    assert!(ready(&app, &k_pack), "{:?}", st(&app, &k_pack));
    let manifest = app
        .world()
        .resource::<Assets<AshfoxGameManifest>>()
        .get(&req.handle)
        .unwrap()
        .clone();
    assert_eq!(manifest.format, m_raw["format"].as_str().unwrap());
    assert_eq!(
        manifest.assets.len(),
        m_raw["assets"].as_array().unwrap().len()
    );
    for p in &manifest.shared_texture_paths {
        assert!(dir.join(p.path()).is_file(), "missing {p:?}");
    }
    for (wid, wh) in &manifest.world_handles {
        let w = app
            .world()
            .resource::<Assets<AshfoxWorldManifest>>()
            .get(wh)
            .unwrap()
            .clone();
        let w_raw = read_json(&dir.join(w.owner_path.path()));
        assert_eq!(
            (w.chunks.len(), w.size),
            (
                w_raw["chunks"].as_array().unwrap().len(),
                w_raw["size"].as_f64().unwrap()
            )
        );
        if let Some(ref hp) = w.horizon_path {
            assert!(dir.join(hp.path()).is_file(), "missing {hp:?}");
        }
        for &coord in &w.chunks {
            for kind in [
                WorldChunkFileKind::Glb,
                WorldChunkFileKind::Height,
                WorldChunkFileKind::Nav,
                WorldChunkFileKind::Meta,
            ] {
                let p = w.chunk_file_path(coord, kind).unwrap();
                assert!(dir.join(p.path()).is_file(), "missing {p:?}");
            }
            let mp = w.chunk_file_path(coord, WorldChunkFileKind::Meta).unwrap();
            let kc = key(&format!("{wid}_{}_{}", coord.cx, coord.cz));
            let mr = tr_mut(&mut app).request::<AshfoxChunkMeta>(&srv, kc.clone(), mp.clone());
            pump(&mut app, |a| settled(a, &kc));
            assert!(ready(&app, &kc));
            let (m, mr_raw) = (
                app.world()
                    .resource::<Assets<AshfoxChunkMeta>>()
                    .get(&mr.handle)
                    .unwrap(),
                read_json(&dir.join(mp.path())),
            );
            assert_eq!(
                (m.cx, m.cz, m.bounds_min[0], m.bounds_max[2]),
                (
                    coord.cx,
                    coord.cz,
                    mr_raw["boundsMin"][0].as_f64().unwrap(),
                    mr_raw["boundsMax"][2].as_f64().unwrap()
                )
            );
        }
        println!(
            "REAL_EXPORT world={wid} size={} chunks={} sidecars=ok",
            w.size,
            w.chunks.len()
        );
    }
}
