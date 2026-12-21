//! Headless contract tests for `ashfox-bevy-streaming` (no GPU, window, or renderer).

use ashfox_bevy_foundation::*;
use ashfox_bevy_streaming::*;
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{AssetApp, AssetPath, AssetPlugin, AssetServer, Assets};
use bevy::ecs::{entity::Entity, observer::On, resource::Resource, system::ResMut};
use bevy::state::state::NextState;
use bevy::{MinimalPlugins, app::App, math::DVec3, transform::components::Transform};
use std::path::Path;

#[derive(Resource, Default)]
struct Log(Vec<(ChunkCoord, ChunkTier, bool, u64)>);
type St = AshfoxStreamingState;
type Mt = AshfoxStreamingMetrics;
type Cfg = AshfoxStreamingConfig;
fn mk(mem: Option<Dir>, ap: AssetPlugin, c: Cfg) -> App {
    let mut a = App::new();
    if let Some(d) = mem {
        let s = AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
        a.register_asset_source(AssetSourceId::Default, s);
    }
    let ps = (MinimalPlugins, ap, AshfoxOriginPlugin);
    a.add_plugins((ps, AshfoxStreamingPlugin, AshfoxCollisionPlugin))
        .insert_resource(c)
        .init_resource::<Log>();
    a.add_observer(|e: On<AshfoxChunkLoaded>, mut l: ResMut<Log>| {
        l.0.push((e.coord, e.tier, e.reused_handle, e.io_bytes));
    });
    a.add_observer(|e: On<AshfoxChunkUnloaded>, mut l: ResMut<Log>| {
        l.0.push((e.coord, ChunkTier::Unloaded, false, e.generation));
    });
    a
}
fn glb(len: usize) -> Vec<u8> {
    let jb = b"{\"nodes\":[{\"name\":\"LOD0\"},{\"name\":\"LOD1\"}]}";
    let mut out = vec![0u8; len.max(20 + jb.len())];
    out[0..4].copy_from_slice(&0x4654_6C67u32.to_le_bytes());
    out[4..8].copy_from_slice(&2u32.to_le_bytes());
    let total = out.len() as u32;
    out[8..12].copy_from_slice(&total.to_le_bytes());
    out[12..16].copy_from_slice(&(jb.len() as u32).to_le_bytes());
    out[16..20].copy_from_slice(&0x4E4F_534Au32.to_le_bytes());
    out[20..20 + jb.len()].copy_from_slice(jb);
    out
}
fn tick(a: &mut App, n: usize) {
    for _ in 0..n {
        a.update();
        std::thread::yield_now();
    }
}
fn mv(a: &mut App, e: Entity, p: DVec3) {
    let cs = a.world().resource::<AshfoxOriginConfig>().cell_size_m;
    let (c, l) = normalize_cell_local(GridCell::default(), p, cs).unwrap();
    *a.world_mut().get_mut::<GridCell>(e).unwrap() = c;
    a.world_mut().get_mut::<CellLocalOffset>(e).unwrap().0 = l;
}
fn ev_c(a: &App, c: ChunkCoord) -> usize {
    a.world()
        .resource::<Log>()
        .0
        .iter()
        .filter(|e| e.0 == c)
        .count()
}
#[test]
fn trajectories_budgets_hysteresis_starvation_and_cleanup() {
    let (dir, wid) = (Dir::default(), AssetKey::new("w").unwrap());
    let (mut g, stub) = (WorldGrid::default(), glb(256));
    (g.world_size_m, g.chunk_size_m, g.chunks_per_axis) = (256.0, 64.0, 4);
    for cx in 0..4 {
        let p = format!("chunks/c_{cx}_0.glb");
        if cx != 2 {
            dir.insert_asset(Path::new(&p), stub.clone());
        }
        let mn = DVec3::new(cx as f64 * 64.0, 0.0, 0.0);
        let gp = Some(AssetPath::from(p));
        let (level_paths, level_bytes) = ([None, gp.clone(), gp], [64, 256, 256]);
        let (lod_errors, lod_distances) = ([0.0, 0.5, 1.0], [64.0, 128.0, 256.0]);
        let d = WorldChunkDescriptor {
            coord: ChunkCoord::new(cx, 0),
            world_id: wid.clone(),
            bounds_min: mn,
            bounds_max: mn + DVec3::new(64.0, 12.0, 64.0),
            lod_errors,
            lod_distances,
            level_paths,
            level_bytes,
            expected_children: 5,
        };
        g.register_chunk(d);
    }
    let rr = [
        TierRadii::new(220., 260.),
        TierRadii::new(110., 140.),
        TierRadii::new(40., 60.),
    ];
    let cfg = Cfg {
        tier_radii: rr,
        max_in_flight_jobs: 2,
        max_in_flight_bytes: 512,
        max_cached_handles: 3,
        max_spawns_per_frame: 1,
        max_despawns_per_frame: 1,
        max_child_ops_per_frame: 2,
        frame_cpu_budget_us: 100_000,
        max_starvation_frames: 4,
        retry_base_ticks: 2,
        retry_max_ticks: 8,
        ..Default::default()
    };
    let mut a = mk(Some(dir), AssetPlugin::default(), cfg.clone());
    a.insert_resource(g);
    a.world_mut()
        .resource_mut::<NextState<_>>()
        .set(AshfoxWorldPhase::Active);
    let obs = (FloatingOriginObserver, AshfoxStreamingAnchor::default());
    let (cam, p2) = (
        a.world_mut().spawn(obs).id(),
        a.world_mut().spawn(AshfoxStreamingAnchor::default()).id(),
    );
    let (c0, c2) = (ChunkCoord::new(0, 0), ChunkCoord::new(2, 0));
    mv(&mut a, cam, DVec3::new(32.0, 0.0, 32.0));
    mv(&mut a, p2, DVec3::new(32.0, 0.0, 32.0));
    tick(&mut a, 24);
    let (st, m) = (a.world().resource::<St>(), a.world().resource::<Mt>());
    assert_eq!(
        (st.resident_tier(c0), st.resident_tier(c2)),
        (ChunkTier::Full, ChunkTier::Unloaded)
    );
    assert!(
        m.max_spawns_per_frame <= cfg.max_spawns_per_frame
            && m.max_child_ops_per_frame <= cfg.max_child_ops_per_frame
    );
    assert!(
        m.peak_in_flight_jobs <= cfg.max_in_flight_jobs
            && m.peak_in_flight_bytes <= cfg.max_in_flight_bytes
    );
    assert!(m.failed_loads >= 1 && m.total_io_bytes > 0);
    let ev0 = ev_c(&a, c0);
    for x in [115.0_f64, 130.0, 118.0, 128.0] {
        mv(&mut a, cam, DVec3::new(x, 0.0, 32.0));
        tick(&mut a, 2);
    }
    assert_eq!(
        a.world().resource::<St>().resident_tier(c0),
        ChunkTier::Full
    );
    mv(&mut a, p2, DVec3::new(115.0, 0.0, 32.0));
    tick(&mut a, 6);
    assert_eq!(
        (a.world().resource::<St>().resident_tier(c0), ev_c(&a, c0)),
        (ChunkTier::Full, ev0)
    );
    let wp = |st, w, sc, cx| WorkPriority {
        starved: st,
        waited_frames: w,
        score: sc,
        distance_m: sc,
        coord: ChunkCoord::new(cx, 0),
        tier: ChunkTier::Full,
        generation: 1,
    };
    assert!(
        wp(true, 5, 99.0, 9)
            .cmp_order(&wp(false, 1, 1.0, 0))
            .is_lt()
    );
    assert!(
        wp(false, 0, 10.0, 0)
            .cmp_order(&wp(false, 0, 10.0, 1))
            .is_lt()
    );
    mv(&mut a, cam, DVec3::new(100_000.0, 0.0, 32.0));
    mv(&mut a, p2, DVec3::new(100_000.0, 0.0, 32.0));
    tick(&mut a, 20);
    assert!(a.world().resource::<OriginAnchor>().shift_count >= 1);
    assert_eq!(
        a.world().resource::<St>().resident_tier(c0),
        ChunkTier::Unloaded
    );
    assert!(a.world().resource::<Mt>().max_despawns_per_frame <= cfg.max_despawns_per_frame);
    assert!(
        a.world()
            .get::<Transform>(cam)
            .unwrap()
            .translation
            .length()
            <= 1024.0
    );
    mv(&mut a, cam, DVec3::new(32.0, 0.0, 32.0));
    mv(&mut a, p2, DVec3::new(32.0, 0.0, 32.0));
    tick(&mut a, 16);
    assert_eq!(
        a.world().resource::<St>().resident_tier(c0),
        ChunkTier::Full
    );
    a.world_mut()
        .resource_mut::<NextState<_>>()
        .set(AshfoxWorldPhase::Idle);
    tick(&mut a, 4);
    let n = a
        .world_mut()
        .query::<&AshfoxChunkResidency>()
        .iter(a.world())
        .count();
    let se = a.world().resource::<St>();
    let end = (
        se.in_flight_count(),
        se.queue_depth(),
        se.cached_handle_count(),
        n,
    );
    assert_eq!(end, (0, 0, 0, 0));
    assert_eq!(a.world().resource::<ChunkCollisionIndex>().len(), 0);
}
#[test]
fn standalone_collision_sidecars_queries_and_dedup() {
    let (mut a, c) = (App::new(), ChunkCoord::new(0, 0));
    a.add_plugins((MinimalPlugins, AshfoxCollisionPlugin));
    let fmt = WorldHeightBinFormat {
        layout: "column_top_u16".into(),
        samples_per_axis: 2,
        spacing: 32.0,
        decode_min: 0.0,
        decode_max: 65.535,
    };
    let hb: Vec<u8> = [0u16, 1000, 2000, 3000]
        .into_iter()
        .flat_map(u16::to_le_bytes)
        .collect();
    let mut sub = b"ASUB".to_vec();
    for v in [1u16, 2u16] {
        sub.extend_from_slice(&v.to_le_bytes());
    }
    sub.extend_from_slice(&1u32.to_le_bytes());
    sub.extend_from_slice(&0u16.to_le_bytes());
    sub.extend_from_slice(&[1u8, 128u8]);
    for v in [-4.0f32, 0.0f32] {
        sub.extend_from_slice(&v.to_le_bytes());
    }
    let j = r#"{"cx":0,"cz":0,"boundsMin":[0,0,0],"boundsMax":[64,16,64],"heightMin":0,"heightMax":16,"worldHeightMin":0,"worldHeightMax":16,"lodErrors":[0,0.5,1],"lodDistances":[64,128,256],"drawCallsLod0":1,"scatterCount":0,"poiCount":1,"settlements":["s"],"bridgeCount":0,"caveCount":1,"navRes":4,"zoneIds":["z"],"landmarkCount":1,"boxColliderCount":1,"boxColliders":[{"min":[1,0,1],"max":[5,4,5],"kind":"structure"}]}"#;
    let meta: AshfoxChunkMeta = serde_json::from_str(j).unwrap();
    assert!(ChunkHeightField::decode(c, [0., 0.], 64., &[0; 3], &fmt).is_err());
    assert!(ChunkNavGrid::decode(c, [0., 0.], 64., 4, &[0; 1]).is_err());
    assert!(ChunkSubSpans::decode(c, [0., 0.], 64., b"NOPE").is_err());
    let (h, nb) = (Some((hb.as_slice(), &fmt)), [0b0000_0101u8, 0]);
    let inp = || ChunkCollisionInput {
        coord: c,
        origin_xz: [0., 0.],
        chunk_size_m: 64.,
        meta: &meta,
        height: h,
        nav_bytes: Some(&nb),
        sub_bytes: Some(&sub),
    };
    let (e1, e2) = (
        bind_chunk_collision(a.world_mut(), inp()).unwrap(),
        bind_chunk_collision(a.world_mut(), inp()).unwrap(),
    );
    assert_eq!(
        (e1, a.world().resource::<ChunkCollisionIndex>().len()),
        (e2, 1)
    );
    assert_eq!(
        (
            query_height_at(a.world(), c, 16., 16., None),
            query_height_at(a.world(), c, 16., 16., Some(-3.))
        ),
        (Some(0.), Some(-4.))
    );
    assert_eq!(
        (
            query_walkable_at(a.world(), c, 4., 4., None),
            query_walkable_at(a.world(), c, 20., 4., None)
        ),
        (Some(true), Some(false))
    );
    assert!(
        sample_vertical_span(a.world(), c, 16., 16., -3., true)
            .unwrap()
            .subterranean
    );
    assert_eq!(
        query_box_colliders_at(a.world(), c, DVec3::new(2., 2., 2.)).len(),
        1
    );
    assert!(query_subterranean_factor(a.world(), c, 16., -2., 16.) > 0.4);
}
#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    use WorldChunkFileKind::{Glb, Height, Meta, Nav};
    let env = std::env::var("ASHFOX_REAL_EXPORT_DIR").unwrap();
    let (dir, km) = (Path::new(&env), AssetKey::new("m").unwrap());
    let ap = AssetPlugin {
        file_path: env.clone(),
        ..Default::default()
    };
    let mut a = mk(None, ap, Cfg::default());
    a.add_plugins(AshfoxAssetsPlugin);
    let srv = a.world().resource::<AssetServer>().clone();
    let mh = a
        .world_mut()
        .resource_mut::<AshfoxAssetTracker>()
        .request::<AshfoxGameManifest>(&srv, km.clone(), "manifest.json")
        .handle;
    for _ in 0..400 {
        a.update();
        if matches!(
            a.world().resource::<AshfoxAssetTracker>().state(&km),
            Some(AshfoxAssetState::Ready { .. })
        ) {
            break;
        }
    }
    let m = a
        .world()
        .resource::<Assets<AshfoxGameManifest>>()
        .get(&mh)
        .unwrap()
        .clone();
    let (_, wh) = m.world_handles.iter().next().unwrap();
    let wm = a
        .world()
        .resource::<Assets<AshfoxWorldManifest>>()
        .get(wh)
        .unwrap()
        .clone();
    let c0 = wm.chunks[0];
    let p = |k| dir.join(wm.chunk_file_path(c0, k).unwrap().path());
    let est = std::fs::metadata(p(Glb)).unwrap().len();
    a.insert_resource(WorldGrid::from_world_manifest(&wm, est, 4).unwrap());
    a.world_mut()
        .resource_mut::<NextState<_>>()
        .set(AshfoxWorldPhase::Active);
    let obs = a
        .world_mut()
        .spawn((FloatingOriginObserver, AshfoxStreamingAnchor::default()))
        .id();
    mv(&mut a, obs, DVec3::ZERO);
    tick(&mut a, 120);
    let meta: AshfoxChunkMeta = serde_json::from_slice(&std::fs::read(p(Meta)).unwrap()).unwrap();
    let (hb, nb) = (
        std::fs::read(p(Height)).unwrap(),
        std::fs::read(p(Nav)).unwrap(),
    );
    let (ox, oz) = (
        -wm.size * 0.5 + f64::from(c0.cx) * wm.chunk_size,
        -wm.size * 0.5 + f64::from(c0.cz) * wm.chunk_size,
    );
    let inp = ChunkCollisionInput {
        coord: c0,
        origin_xz: [ox, oz],
        chunk_size_m: wm.chunk_size,
        meta: &meta,
        height: Some((&hb, &wm.height_bin)),
        nav_bytes: Some(&nb),
        sub_bytes: None,
    };
    bind_chunk_collision(a.world_mut(), inp).unwrap();
    let ey = wm.height_bin.decode_min
        + u16::from_le_bytes([hb[0], hb[1]]) as f64 / 65535.
            * (wm.height_bin.decode_max - wm.height_bin.decode_min);
    assert!(
        (query_height_at(
            a.world(),
            c0,
            ox + 0.5 * wm.height_bin.spacing,
            oz + 0.5 * wm.height_bin.spacing,
            None
        )
        .unwrap()
            - ey)
            .abs()
            < 1e-2
    );
    let t = a.world().resource::<Mt>();
    println!(
        "REAL_STREAM chunks={} max_s={} max_d={} max_c={} p95={} p99={} worst={} q={} bytes={} io={} reuses={} first={:?}",
        wm.chunks.len(),
        t.max_spawns_per_frame,
        t.max_despawns_per_frame,
        t.max_child_ops_per_frame,
        t.p95_update_us(),
        t.p99_update_us(),
        t.worst_update_us(),
        t.peak_queue_depth,
        t.peak_in_flight_bytes,
        t.total_io_bytes,
        t.handle_reuses,
        t.first_usable_tier
    );
}
