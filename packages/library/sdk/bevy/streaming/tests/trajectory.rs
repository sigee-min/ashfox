//! Headless contract tests for `ashfox-bevy-streaming` (no GPU, window, or renderer).

use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer, Assets};
use bevy::ecs::{entity::Entity, observer::On, resource::Resource, system::ResMut, world::Mut};
use bevy::{MinimalPlugins, app::App, math::DVec3, state::state::NextState};
use {AshfoxAssetTracker as Tr, ChunkTier::*, FloatingOriginObserver as Fo, WorldChunkFileKind::*};
use {AshfoxGameManifest as Gm, AshfoxStreamingAnchor as Sa, AshfoxWorldPhase as Ph};
use {AshfoxStreamingMetrics as Mt, AshfoxStreamingState as Ss, AshfoxWorldManifest as Wm};
use {ashfox_bevy_foundation::*, ashfox_bevy_streaming::*, std::fs, std::path::Path};
const CM: &str = r#"{"cx":0,"cz":0,"boundsMin":[0,0,0],"boundsMax":[64,16,64],"heightMin":0,"heightMax":16,"worldHeightMin":0,"worldHeightMax":16,"lodErrors":[0,0.5,1],"lodDistances":[64,128,256],"drawCallsLod0":1,"scatterCount":0,"poiCount":1,"settlements":["s"],"bridgeCount":0,"caveCount":1,"navRes":4,"zoneIds":["z"],"landmarkCount":1,"boxColliderCount":1,"boxColliders":[{"min":[1,0,1],"max":[5,4,5],"kind":"structure"}]}"#;
const FMT: &str = r#"{"layout":"column_top_u16","samplesPerAxis":2,"spacing":32,"decodeMin":0,"decodeMax":65.535}"#;
#[derive(Resource, Default)]
struct Log(Vec<ChunkCoord>);
fn rs<T: Resource>(a: &App) -> &T {
    a.world().resource()
}
fn mk(mem: Option<Dir>, ap: AssetPlugin, c: AshfoxStreamingConfig) -> App {
    let mut a = App::new();
    if let Some(d) = mem {
        let s = AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
        a.register_asset_source(AssetSourceId::Default, s);
    }
    let ps = (MinimalPlugins, ap, AshfoxOriginPlugin);
    a.add_plugins((ps, AshfoxStreamingPlugin, AshfoxCollisionPlugin));
    a.insert_resource(c).init_resource::<Log>();
    a.add_observer(|e: On<AshfoxChunkLoaded>, mut l: ResMut<Log>| l.0.push(e.coord));
    a.add_observer(|e: On<AshfoxChunkUnloaded>, mut l: ResMut<Log>| l.0.push(e.coord));
    a
}
fn tick(a: &mut App, n: usize) {
    (0..n).for_each(|_| (a.update(), std::thread::yield_now()).1);
}
fn mv(a: &mut App, es: &[Entity], x: f64) {
    let cs = rs::<AshfoxOriginConfig>(a).cell_size_m;
    let (c, l) = normalize_cell_local(GridCell::default(), DVec3::new(x, 0., 32.), cs).unwrap();
    let p = (c, CellLocalOffset(l));
    (0..es.len()).for_each(|i| _ = a.world_mut().entity_mut(es[i]).insert(p));
}
#[test]
fn trajectories_budgets_hysteresis_starvation_and_cleanup() {
    let (dir, mut g) = (Dir::default(), WorldGrid::default());
    (g.world_size_m, g.chunk_size_m, g.chunks_per_axis) = (256., 64., 4);
    let glb = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ".to_vec();
    for cx in 0..4 {
        let p = format!("chunks/c_{cx}_0.glb");
        let _ = (cx != 2).then(|| dir.insert_asset(Path::new(&p), glb.clone()));
        let (mn, gp) = (DVec3::new(cx as f64 * 64., 0., 0.), Some(p.into()));
        g.register_chunk(WorldChunkDescriptor {
            coord: ChunkCoord::new(cx, 0),
            world_id: AssetKey::new("w").unwrap(),
            bounds_min: mn,
            bounds_max: mn + DVec3::new(64., 12., 64.),
            lod_errors: [0., 0.5, 1.],
            lod_distances: [64., 128., 256.],
            level_paths: [None, gp.clone(), gp],
            level_bytes: [64, 256, 256],
            expected_children: 5,
        });
    }
    let (mut cfg, r) = (AshfoxStreamingConfig::default(), TierRadii::new);
    cfg.tier_radii = [r(220., 260.), r(110., 140.), r(40., 60.)];
    (cfg.max_in_flight_jobs, cfg.max_in_flight_bytes) = (2, 512);
    (cfg.max_cached_handles, cfg.frame_cpu_budget_us) = (3, 100_000);
    (cfg.max_spawns_per_frame, cfg.max_despawns_per_frame) = (1, 1);
    (cfg.max_child_ops_per_frame, cfg.retry_max_ticks) = (2, 8);
    let mut a = mk(Some(dir.clone()), AssetPlugin::default(), cfg);
    a.insert_resource(g);
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let cam = a.world_mut().spawn((Fo, Sa::default())).id();
    let p2 = a.world_mut().spawn(Sa::default()).id();
    let (c0, c2) = (ChunkCoord::new(0, 0), ChunkCoord::new(2, 0));
    let st = |a: &mut App, es: &[Entity], x, n, w| {
        mv(a, es, x);
        tick(a, n);
        assert_eq!(rs::<Ss>(a).resident_tier(c0), w);
    };
    st(&mut a, &[cam, p2], 32., 24, Full);
    let ev = |x: &App| rs::<Log>(x).0.iter().filter(|&&c| c == c0).count();
    let (ev0, s, m) = (ev(&a), rs::<Ss>(&a), rs::<Mt>(&a));
    assert!(s.resident_tier(c2) == Unloaded && m.failed_loads >= 1 && m.total_io_bytes > 0);
    assert!(m.max_spawns_per_frame <= 1 && m.max_child_ops_per_frame <= 2);
    assert!(m.peak_in_flight_jobs <= 2 && m.peak_in_flight_bytes <= 512);
    dir.insert_asset(Path::new("chunks/c_2_0.glb"), glb);
    tick(&mut a, 16);
    assert_eq!(rs::<Ss>(&a).resident_tier(c2), Coarse);
    let _ = [115., 130., 118., 128.].map(|x| st(&mut a, &[cam], x, 2, Full));
    st(&mut a, &[p2], 115., 6, Full);
    assert_eq!(ev(&a), ev0);
    st(&mut a, &[cam, p2], 100_000., 20, Unloaded);
    let tf = a.world().get::<bevy::transform::components::Transform>(cam);
    assert!(rs::<OriginAnchor>(&a).shift_count >= 1 && tf.unwrap().translation.length() <= 1024.);
    assert!(rs::<Mt>(&a).max_despawns_per_frame <= 1);
    mv(&mut a, &[cam, p2], 32.);
    let rc = |a: &mut App, c: Option<_>| {
        let w = a.world_mut();
        let q = &mut w.query::<&AshfoxChunkResidency>();
        q.iter(w).filter(|r| c.is_none_or(|x| r.coord == x)).count()
    };
    let _ = (0..12).find(|_| (tick(&mut a, 1), rc(&mut a, Some(c0)) == 1).1);
    assert!(a.world_mut().resource_scope(|w, mut s: Mut<Ss>| {
        s.mark_dirty();
        s.resident_tier(c0) == Unloaded && s.cancel_chunk(c0, &mut w.resource_mut::<Mt>())
    }));
    st(&mut a, &[cam, p2], 32., 16, Full);
    assert_eq!(rc(&mut a, Some(c0)), 1);
    let wp = |st, w, sc, cx| WorkPriority {
        starved: st,
        waited_frames: w,
        score: sc,
        distance_m: sc,
        coord: ChunkCoord::new(cx, 0),
        tier: Full,
        generation: 1,
    };
    let (a1, b1) = (wp(true, 5, 99., 9), wp(false, 1, 1., 0));
    let (a2, b2) = (wp(false, 0, 10., 0), wp(false, 0, 10., 1));
    assert!(a1.cmp_order(&b1).is_lt() && a2.cmp_order(&b2).is_lt());
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Idle);
    tick(&mut a, 4);
    let n = rc(&mut a, None);
    let (s, ci) = (rs::<Ss>(&a), rs::<ChunkCollisionIndex>(&a).len());
    let sum = s.in_flight_count() + s.queue_depth() + s.cached_handle_count();
    assert_eq!(sum + n + ci, 0);
}
#[test]
fn standalone_collision_sidecars_queries_and_dedup() {
    let (mut a, c) = (App::new(), ChunkCoord::new(0, 0));
    a.add_plugins((MinimalPlugins, AshfoxCollisionPlugin));
    let fmt: WorldHeightBinFormat = serde_json::from_str(FMT).unwrap();
    let meta: AshfoxChunkMeta = serde_json::from_str(CM).unwrap();
    assert!(ChunkHeightField::decode(c, [0.; 2], 64., &[0; 3], &fmt).is_err());
    assert!(ChunkNavGrid::decode(c, [0.; 2], 64., 4, &[0; 1]).is_err());
    assert!(ChunkSubSpans::decode(c, [0.; 2], 64., b"NOPE").is_err());
    let inp = || ChunkCollisionInput {
        coord: c,
        origin_xz: [0.; 2],
        chunk_size_m: 64.,
        meta: &meta,
        height: Some((b"\0\0\xe8\x03\xd0\x07\xb8\x0b", &fmt)),
        nav_bytes: Some(&[5u8, 0]),
        sub_bytes: Some(b"ASUB\x01\0\x02\0\x01\0\0\0\0\0\x01\x80\0\0\x80\xc0\0\0\0\0"),
    };
    let e1 = bind_chunk_collision(a.world_mut(), inp()).unwrap();
    let e2 = bind_chunk_collision(a.world_mut(), inp()).unwrap();
    assert_eq!((e1, rs::<ChunkCollisionIndex>(&a).len()), (e2, 1));
    let (w, h, k) = (a.world(), query_height_at, query_walkable_at);
    assert!(h(w, c, 16., 16., None) == Some(0.) && h(w, c, 16., 16., Some(-3.)) == Some(-4.));
    assert!(k(w, c, 4., 4., None) == Some(true) && k(w, c, 20., 4., None) == Some(false));
    let sp = sample_vertical_span(w, c, 16., 16., -3., true).unwrap();
    assert!(sp.subterranean && query_box_colliders_at(w, c, DVec3::splat(2.)).len() == 1);
    assert!(query_subterranean_factor(w, c, 16., -2., 16.) > 0.4);
}
#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    let env = std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR unset");
    let (dir, km) = (Path::new(&env), AssetKey::new("m").unwrap());
    let ap = AssetPlugin {
        file_path: env.clone(),
        ..Default::default()
    };
    let mut a = mk(None, ap, AshfoxStreamingConfig::default());
    a.add_plugins(AshfoxAssetsPlugin);
    let srv = rs::<AssetServer>(&a).clone();
    let mut tr = a.world_mut().resource_mut::<Tr>();
    let mh = tr.request::<Gm>(&srv, km.clone(), "manifest.json").handle;
    let ok = |x: &App| matches!(rs::<Tr>(x).state(&km), Some(AshfoxAssetState::Ready { .. }));
    let _ = (0..400).find(|_| ok(&a) || (a.update(), false).1);
    let gm = rs::<Assets<Gm>>(&a).get(&mh).unwrap();
    let wh = gm.world_handles.values().next().unwrap();
    let wm = rs::<Assets<Wm>>(&a).get(wh).unwrap().clone();
    let (c0, sz, o, b) = (wm.chunks[0], wm.chunk_size, -wm.size * 0.5, &wm.height_bin);
    let p = |k| dir.join(wm.chunk_file_path(c0, k).unwrap().path());
    let est = fs::metadata(p(Glb)).unwrap().len();
    a.insert_resource(WorldGrid::from_world_manifest(&wm, est, 4).unwrap());
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let obs = a.world_mut().spawn((Fo, Sa::default())).id();
    mv(&mut a, &[obs], 0.);
    tick(&mut a, 120);
    let meta: AshfoxChunkMeta = serde_json::from_slice(&fs::read(p(Meta)).unwrap()).unwrap();
    let (hb, nb) = (fs::read(p(Height)).unwrap(), fs::read(p(Nav)).unwrap());
    let (ox, oz) = (o + c0.cx as f64 * sz, o + c0.cz as f64 * sz);
    let inp = ChunkCollisionInput {
        coord: c0,
        origin_xz: [ox, oz],
        chunk_size_m: sz,
        meta: &meta,
        height: Some((&hb, b)),
        nav_bytes: Some(&nb),
        sub_bytes: None,
    };
    bind_chunk_collision(a.world_mut(), inp).unwrap();
    let (lo, sp) = (b.decode_min, 0.5 * b.spacing);
    let ey = lo + u16::from_le_bytes([hb[0], hb[1]]) as f64 / 65535. * (b.decode_max - lo);
    assert!((query_height_at(a.world(), c0, ox + sp, oz + sp, None).unwrap() - ey).abs() < 1e-2);
    let t = rs::<Mt>(&a);
    let ps = (t.p95_update_us(), t.p99_update_us(), t.worst_update_us());
    println!("REAL_STREAM n={} p={ps:?} {t:?}", wm.chunks.len());
}
