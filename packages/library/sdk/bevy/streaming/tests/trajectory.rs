//! Headless contract tests for `ashfox-bevy-streaming` (no GPU, window, or renderer).

use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer, Assets};
use bevy::ecs::{entity::Entity, observer::On, resource::Resource, system::ResMut, world::Mut};
use bevy::{MinimalPlugins, app::App, math::DVec3, state::state::NextState};
use {AshfoxAssetTracker as Tr, ChunkTier::*, FloatingOriginObserver as Fo};
use {AshfoxStreamingAnchor as Sa, AshfoxWorldPhase as Ph};
use {AshfoxStreamingMetrics as Mt, AshfoxStreamingState as Ss};
use {ashfox_bevy_foundation::*, ashfox_bevy_streaming::*, std::path::Path};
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
fn desc(cx: i32, p: Option<&str>, lb: [u64; 3], ch: usize) -> WorldChunkDescriptor {
    let (mn, gp) = (
        DVec3::new(cx as f64 * 64., 0., 0.),
        p.map(|s| s.to_owned().into()),
    );
    WorldChunkDescriptor {
        coord: ChunkCoord::new(cx, 0),
        world_id: AssetKey::new("w").unwrap(),
        bounds_min: mn,
        bounds_max: mn + DVec3::new(64., 12., 64.),
        lod_errors: [0., 0.5, 1.],
        lod_distances: [64., 128., 256.],
        level_paths: [None, gp.clone(), gp],
        level_bytes: lb,
        expected_children: ch,
    }
}
fn mk_cfg() -> AshfoxStreamingConfig {
    let (mut c, r) = (AshfoxStreamingConfig::default(), TierRadii::new);
    c.tier_radii = [r(220., 260.), r(110., 140.), r(40., 60.)];
    (c.max_in_flight_jobs, c.max_in_flight_bytes) = (2, 512);
    c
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
        g.register_chunk(desc(cx, Some(&p), [64, 256, 256], 5));
    }
    let mut cfg = mk_cfg();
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
    assert!(m.peak_in_flight_jobs <= 2 && m.peak_reserved_bytes <= 512);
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
    // Interrupted budgeted eviction: cx=0 only, expected_children=5, max_child_ops=2.
    let (d2, mut g2) = (Dir::default(), WorldGrid::default());
    let gb = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ";
    for p in ["r0", "r1"] {
        d2.insert_asset(Path::new(p), gb.to_vec());
    }
    g2.register_chunk(desc(0, Some("r0"), [64, 256, 256], 5));
    let mut c2_ = mk_cfg();
    (c2_.max_spawns_per_frame, c2_.max_despawns_per_frame) = (1, 1);
    c2_.max_child_ops_per_frame = 2;
    let mut b = mk(Some(d2), AssetPlugin::default(), c2_);
    b.insert_resource(g2);
    b.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let ba = b.world_mut().spawn((Fo, Sa::default())).id();
    let bp = b.world_mut().spawn(Sa::default()).id();
    let c1 = ChunkCoord::new(1, 0);
    let sn = |a: &mut App, c| {
        let w = a.world_mut();
        let mut rq = w.query::<(Entity, &AshfoxChunkResidency)>();
        let r: Vec<_> = rq.iter(w).filter(|x| x.1.coord == c).collect();
        let rs_: Vec<_> = r.into_iter().map(|(e, r)| (e, r.generation)).collect();
        let mut kq = w.query::<(Entity, &AshfoxChunkChild, &bevy::ecs::hierarchy::ChildOf)>();
        let mut k: Vec<_> = kq.iter(w).filter(|x| x.1.coord == c).collect();
        k.sort_unstable_by_key(|x| x.1.slot);
        let ks: Vec<_> = k.into_iter().map(|(e, k, p)| (k.slot, e, p.0)).collect();
        (rs_, ks)
    };
    let ck = |a: &mut App, c, n: u32| {
        let (r, k) = sn(a, c);
        assert!(r.len() == 1 && k.iter().all(|x| x.2 == r[0].0));
        let sl = k.iter().map(|x| x.0).collect::<Vec<_>>();
        assert_eq!(sl, (0..n).collect::<Vec<_>>());
        (r[0], k.into_iter().map(|x| x.1).collect::<Vec<_>>())
    };
    let evs = |a: &App| (rs::<Mt>(a).loaded_events, rs::<Mt>(a).unloaded_events);
    let step = |a: &mut App, x, n| (mv(a, &[ba, bp], x), tick(a, n));
    step(&mut b, 32., 24);
    let ((_, g0), _) = ck(&mut b, c0, 5);
    step(&mut b, 500., 1);
    assert!(rs::<Ss>(&b).resident_tier(c0) == Full && sn(&mut b, c0).1.len() == 3);
    step(&mut b, 32., 21);
    let ((_, g1), _) = ck(&mut b, c0, 5);
    assert!(g1 > g0 && evs(&b) == (2, 1));
    step(&mut b, 500., 2);
    assert_eq!(sn(&mut b, c0).1.len(), 1);
    step(&mut b, 32., 20);
    let ((_, g2_), _) = ck(&mut b, c0, 5);
    assert!(g2_ > g1 && evs(&b) == (3, 2));
    let reg = |a: &mut App, d| a.world_mut().resource_mut::<WorldGrid>().register_chunk(d);
    reg(&mut b, desc(1, Some("r1"), [64, 256, 256], 5));
    tick(&mut b, 20);
    let ((r1, k1), e0) = (ck(&mut b, c1, 5), evs(&b));
    step(&mut b, 500., 1);
    reg(&mut b, desc(0, Some("r1"), [64, 256, 256], 3));
    step(&mut b, 32., 20);
    let ((_, g3), _) = ck(&mut b, c0, 3);
    assert!(g3 > g2_ && ck(&mut b, c1, 5) == (r1, k1) && evs(&b) == (e0.0 + 1, e0.1 + 1));
    step(&mut b, 500., 20);
    assert!(rs::<Ss>(&b).resident_tier(c0) == Unloaded && sn(&mut b, c0).0.is_empty());
    b.world_mut().resource_mut::<NextState<_>>().set(Ph::Idle);
    tick(&mut b, 4);
    let live = sn(&mut b, c0).0.len() + sn(&mut b, c1).0.len();
    let (s, m) = (rs::<Ss>(&b), rs::<Mt>(&b));
    let n = s.in_flight_count() + s.queue_depth() + s.cached_handle_count() + live;
    assert!(s.in_flight_bytes() + n as u64 == 0 && m.max_child_ops_per_frame <= 2);
    assert!(m.max_spawns_per_frame <= 1 && m.max_despawns_per_frame <= 1);
}
#[test]
fn admission_cap_overflow_proxy_and_shared_glb() {
    use {AdmissionDecision::*, AdmissionRejection::*, AdmissionWait::*};
    let cfg = mk_cfg();
    let mut mc = cfg.clone();
    mc.max_in_flight_bytes = u64::MAX;
    let ad = |next_in_flight_bytes| Admit {
        next_in_flight_bytes,
    };
    for (j, b, v, c, e) in [
        (0, 0, 511, &cfg, ad(511)),
        (0, 0, 512, &cfg, ad(512)),
        (0, 0, 513, &cfg, Reject(ExceedsCap)),
        (1, 1, 511, &cfg, ad(512)),
        (1, 1, 512, &cfg, Wait(ByteCap)),
        (1, 1, 513, &cfg, Reject(ExceedsCap)),
        (0, 0, 0, &cfg, Reject(ZeroEstimate)),
        (0, 0, u64::MAX, &cfg, Reject(ExceedsCap)),
        (1, u64::MAX - 10, 20, &mc, Wait(ByteCap)),
        (1, u64::MAX - 10, 10, &mc, ad(u64::MAX)),
    ] {
        assert_eq!(check_admission(j, b, v, c), e);
    }
    let glb = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ".to_vec();
    let (dir, c) = (Dir::default(), [0, 1, 2, 3].map(|x| ChunkCoord::new(x, 0)));
    dir.insert_asset(Path::new("chunks/s.glb"), glb.clone());
    let run = |d, items: &[(i32, Option<&str>, [u64; 3])], x: f64| {
        let mut g = WorldGrid::default();
        for &(cx, p, lb) in items {
            g.register_chunk(desc(cx, p, lb, 1));
        }
        let mut a = mk(d, AssetPlugin::default(), cfg.clone());
        a.add_observer(|e: On<AshfoxChunkRejected>, mut l: ResMut<Log>| l.0.push(e.coord));
        a.insert_resource(g);
        let cam = a.world_mut().spawn((Fo, Sa::default())).id();
        a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
        mv(&mut a, &[cam], x);
        tick(&mut a, 12);
        (a, cam)
    };
    let rt = |x: &App, i: usize| rs::<Ss>(x).resident_tier(c[i]);
    let rr = |x: &App, i: usize| rs::<Ss>(x).rejected_reason(c[i]);
    let (s, l) = (Some("chunks/s.glb"), [64, 256, 513]);
    let it = [
        (0, s, l),
        (1, s, [64, 256, 256]),
        (2, s, [0; 3]),
        (3, None, [513; 3]),
    ];
    let (mut a, cam) = run(Some(dir), &it, 10.);
    let m = rs::<Mt>(&a);
    assert!(rt(&a, 0) == Unloaded && rr(&a, 0) == Some(ExceedsCap) && rt(&a, 1) == Coarse);
    assert!(rr(&a, 2) == Some(ZeroEstimate) && rr(&a, 3) == Some(ExceedsCap));
    assert!(m.total_io_bytes == glb.len() as u64 && m.max_wait_frames_observed == 0);
    assert!(m.peak_reserved_bytes <= 512 && rs::<Log>(&a).0.contains(&c[0]));
    mv(&mut a, &[cam], 130.);
    tick(&mut a, 12);
    let (m, rej) = (rs::<Mt>(&a), rs::<Mt>(&a).rejected_requests);
    assert!(rt(&a, 0) == Coarse && rt(&a, 1) == Full && m.handle_reuses >= 2);
    assert_eq!(m.total_io_bytes, glb.len() as u64);
    mv(&mut a, &[cam], 10.);
    tick(&mut a, 16);
    assert!(rt(&a, 0) == Coarse && rr(&a, 0) == Some(ExceedsCap));
    assert_eq!(rs::<Mt>(&a).rejected_requests, rej + 3);
    tick(&mut a, 12);
    assert_eq!(rs::<Mt>(&a).rejected_requests, rej + 3);
    let (a2, _) = run(None, &[(0, None, [512; 3]), (1, None, [0; 3])], 200.);
    assert!(rt(&a2, 0) == Horizon && rr(&a2, 1) == Some(ZeroEstimate));
    assert!(rs::<Mt>(&a2).peak_reserved_bytes == 512 && rs::<Mt>(&a2).total_io_bytes == 0);
    let cap = |x: &mut App, b| {
        x.world_mut()
            .resource_mut::<AshfoxStreamingConfig>()
            .max_in_flight_bytes = b
    };
    cap(&mut a, 1024);
    tick(&mut a, 12);
    assert_eq!(rt(&a, 0), Full);
    cap(&mut a, 256);
    a.world_mut()
        .resource_scope(|w, mut s: Mut<Ss>| s.cancel_chunk(c[0], &mut w.resource_mut::<Mt>()));
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Idle);
    tick(&mut a, 4);
    let s = rs::<Ss>(&a);
    let sum = s.in_flight_count() + s.queue_depth() + s.cached_handle_count();
    assert_eq!(s.in_flight_bytes() + sum as u64, 0);
    // Derived Horizon -> pending Full -> same Horizon preserves proxy; replacement updates it.
    let hd = Dir::default();
    hd.insert_asset(Path::new("chunks/s.glb"), glb);
    let ps = Some("chunks/s.glb");
    let (mut ha, hc) = run(Some(hd), &[(0, ps, [64, 256, 256])], 220.);
    let p0 = rs::<Ss>(&ha).horizon_proxy(c[0]).cloned().unwrap();
    let ev = |x: &App| (rs::<Mt>(x).loaded_events, rs::<Mt>(x).unloaded_events);
    let step = |a: &mut App, x, n| {
        mv(a, &[hc], x);
        tick(a, n);
    };
    let (g0, ev0) = (rs::<Ss>(&ha).active_generation(c[0]), ev(&ha));
    step(&mut ha, 32., 1);
    assert_eq!(rt(&ha, 0), Horizon);
    step(&mut ha, 220., 12);
    let s0 = rs::<Ss>(&ha);
    assert!((rt(&ha, 0), s0.active_generation(c[0]), ev(&ha)) == (Horizon, g0, ev0));
    assert_eq!(s0.horizon_proxy(c[0]), Some(&p0));
    let d1 = desc(0, ps, [64, 256, 256], 1);
    let mut d2 = d1.clone();
    d2.bounds_max.y = 32.;
    let hp = |x: &App| rs::<Ss>(x).horizon_proxy(c[0]).map(|p| p.mean_elevation_m);
    let pend = |x: &App| rs::<Ss>(x).in_flight_count() + rs::<Ss>(x).queue_depth();
    let rc = |a: &mut App| {
        let w = a.world_mut();
        let r = w
            .query::<(Entity, &AshfoxChunkResidency)>()
            .iter(w)
            .find(|x| x.1.coord == c[0])
            .map(|(e, r)| (e, r.generation, r.tier));
        let mut ks: Vec<_> = w
            .query::<(Entity, &AshfoxChunkChild, &bevy::ecs::hierarchy::ChildOf)>()
            .iter(w)
            .filter(|x| x.1.coord == c[0])
            .map(|(e, k, p)| (k.slot, e, p.0))
            .collect();
        ks.sort_unstable();
        (r, ks)
    };
    let (s0_rc, reg) = (rc(&mut ha), |x: &mut App, d, n| {
        x.world_mut().resource_mut::<WorldGrid>().register_chunk(d);
        tick(x, n);
    });
    let ck_keep = |a: &mut App, chk_gen: bool| {
        let s = rs::<Ss>(a);
        assert_eq!(s.horizon_proxy(c[0]), Some(&p0));
        assert!(!chk_gen || s.active_generation(c[0]) == g0);
        assert!(rc(a) == s0_rc && ev(a) == ev0);
    };
    let mut d_rej = d2.clone();
    d_rej.level_bytes[0] = 513;
    reg(&mut ha, d_rej, 12);
    assert_eq!(rr(&ha, 0), Some(ExceedsCap));
    ck_keep(&mut ha, false);
    reg(&mut ha, d1.clone(), 12);
    assert_eq!(rr(&ha, 0), None);
    ck_keep(&mut ha, true);
    reg(&mut ha, d2.clone(), 1);
    assert_eq!(pend(&ha), 1);
    ck_keep(&mut ha, false);
    reg(&mut ha, d1, 12);
    assert_eq!(pend(&ha), 0);
    ck_keep(&mut ha, true);
    reg(&mut ha, d2.clone(), 12);
    assert_eq!(hp(&ha), Some(16.));
    let ev1 = ev(&ha);
    step(&mut ha, 500., 12);
    assert!(rt(&ha, 0) == Unloaded && hp(&ha).is_none() && ev(&ha) == (ev1.0, ev1.1 + 1));
    step(&mut ha, 220., 12);
    assert!(rt(&ha, 0) == Horizon && hp(&ha) == Some(16.) && ev(&ha) == (ev1.0 + 1, ev1.1 + 1));
    d2.level_paths[0] = ps.map(|p| p.to_owned().into());
    reg(&mut ha, d2, 12);
    assert!(rt(&ha, 0) == Horizon && hp(&ha).is_none() && ev(&ha) == (ev1.0 + 2, ev1.1 + 1));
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
fn descriptor_replacement_invalidates_stale_generations() {
    #[derive(Resource, Default)]
    struct Ev(Vec<(u64, u64)>, Vec<u64>);
    let g1 = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ";
    let g2 = b"glTF\x02\0\0\0\x40\0\0\0\x2c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"},{\"name\":\"LOD1\"}]} ";
    let (dir, mut cfg) = (Dir::default(), mk_cfg());
    let (c0, c1) = (ChunkCoord::new(0, 0), ChunkCoord::new(1, 0));
    [
        ("a", &g1[..]),
        ("b", &g2[..]),
        ("c", &g1[..]),
        ("n", &g1[..]),
    ]
    .into_iter()
    .for_each(|(p, b)| dir.insert_asset(Path::new(p), b.to_vec()));
    cfg.max_child_ops_per_frame = 2;
    let mut a = mk(Some(dir), AssetPlugin::default(), cfg);
    a.init_resource::<Ev>();
    a.add_observer(|e: On<AshfoxChunkLoaded>, mut v: ResMut<Ev>| {
        if e.coord == ChunkCoord::new(0, 0) {
            v.0.push((e.generation, e.io_bytes));
        }
    });
    a.add_observer(|e: On<AshfoxChunkRejected>, mut v: ResMut<Ev>| v.1.push(e.reserved_bytes));
    let mut gr = WorldGrid::default();
    gr.register_chunk(desc(0, Some("a"), [64, 256, 256], 1));
    gr.register_chunk(desc(1, Some("n"), [64, 256, 256], 1));
    a.insert_resource(gr);
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let cam = a.world_mut().spawn((Fo, Sa::default())).id();
    mv(&mut a, &[cam], 32.);
    tick(&mut a, 16);
    let res = |a: &mut App, c| {
        let mut q = a.world_mut().query::<&AshfoxChunkResidency>();
        let r = q.iter(a.world()).find(|r| r.coord == c).unwrap();
        (r.tier, r.generation, r.lod_group_count)
    };
    let kids = |a: &mut App, c| {
        let mut q = a.world_mut().query::<&AshfoxChunkChild>();
        q.iter(a.world()).filter(|k| k.coord == c).count()
    };
    let set = |a: &mut App, p, b, ch| {
        let d = desc(0, Some(p), [64, 256, b], ch);
        a.world_mut().resource_mut::<WorldGrid>().register_chunk(d);
    };
    let (r0, n0, e0) = (res(&mut a, c0).1, res(&mut a, c1).1, rs::<Ev>(&a).0.len());
    set(&mut a, "a", 256, 1);
    tick(&mut a, 6);
    assert!((res(&mut a, c0), rs::<Ev>(&a).0.len()) == ((Full, r0, 1), e0));
    let (mut prev, mut lod) = (r0, 1);
    for (p, b, ch, wl, io) in [
        ("b", 256, 2, 2, 64),
        ("b", 513, 2, 2, 0),
        ("c", 256, 1, 1, 48),
    ] {
        set(&mut a, p, b, ch);
        tick(&mut a, 12);
        let cur = res(&mut a, c0);
        if b > 512 {
            assert!(rs::<Ss>(&a).rejected_reason(c0) == Some(AdmissionRejection::ExceedsCap));
            assert!(cur == (Full, prev, lod) && rs::<Ev>(&a).1.contains(&513));
        } else {
            assert!(rs::<Ss>(&a).rejected_reason(c0).is_none() && cur.1 > prev);
            assert!((cur.2, kids(&mut a, c0), res(&mut a, c1).1) == (wl, ch, n0));
            assert!(rs::<Ev>(&a).0.contains(&(cur.1, io)));
            (prev, lod) = (cur.1, wl);
        }
    }
    for (prep_ch, new_ch) in [(1, 3), (5, 2)] {
        let mut g = WorldGrid::default();
        g.register_chunk(desc(1, Some("n"), [64, 256, 256], 1));
        a.insert_resource(g);
        tick(&mut a, 8);
        let s = rs::<Ss>(&a);
        assert!(s.resident_tier(c0) == Unloaded && s.active_generation(c0).is_none());
        set(&mut a, "a", 256, prep_ch);
        let caught = (0..12).any(|_| {
            tick(&mut a, 1);
            let k = kids(&mut a, c0);
            let s = rs::<Ss>(&a);
            (prep_ch == 1 && s.in_flight_count() == 1)
                || (prep_ch == 5 && k > 0 && s.resident_tier(c0) == Unloaded)
        });
        let gp = rs::<Ss>(&a).active_generation(c0).unwrap();
        set(&mut a, "b", 256, new_ch);
        tick(&mut a, 16);
        let rn = res(&mut a, c0);
        assert!(caught && rn.1 > gp && !rs::<Ev>(&a).0.iter().any(|&(g, _)| g == gp));
        assert_eq!((rn.2, kids(&mut a, c0), res(&mut a, c1).1), (2, new_ch, n0));
    }
    let m = rs::<Mt>(&a);
    assert!(m.peak_reserved_bytes <= 512 && m.max_spawns_per_frame <= 2);
    assert!(m.max_despawns_per_frame <= 4);
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Idle);
    tick(&mut a, 4);
    assert!(rs::<Ss>(&a).in_flight_count() + rs::<Ss>(&a).cached_handle_count() == 0);
}
#[test]
fn terrain_multipart_and_damaged_slot_err() {
    let (mut k, h, t) = ([0u8; 176], sha256_hex, WORLD_TERRAIN_ARRAYS_FILE);
    k[..12].copy_from_slice(b"\xabKTX 20\xbb\r\n\x1a\n");
    (k[20], k[24], k[32], k[36], k[40], k[44]) = (4, 4, 2, 1, 3, 2);
    for i in 0..3 {
        (k[80 + i * 24], k[88 + i * 24]) = (152 + i as u8 * 8, 8);
    }
    let j = r#"{"format":"ashfox-terrain-arrays","version":1,"encoder":"ktx2-encoder@0.6.0","generation":"","profile":{"codec":"uastc","uastcLevel":0,"rdoScalar":0,"zstdLevel":12},"sourceCols":2,"sourceRows":2,"tilePx":4,"layerCount":2,"mipLevels":3,"layerMap":[1,3],"slots":[{"id":"base","path":"c/b.ktx2","sourcePath":"c/b.png","sourceSha256":"H","srgb":true,"hasAlpha":true,"normalRenorm":false,"size":176,"sha256":"H"},{"id":"mr","path":"c/m.ktx2","sourcePath":"c/m.png","sourceSha256":"H","srgb":false,"hasAlpha":true,"normalRenorm":false,"size":176,"sha256":"H"},{"id":"normal","path":"c/n.ktx2","sourcePath":"c/n.png","sourceSha256":"H","srgb":false,"hasAlpha":true,"normalRenorm":true,"size":176,"sha256":"H"}]}"#.replace('H', &h(&k));
    let mut d: TerrainArraysDescriptor = serde_json::from_str(&j).unwrap();
    d.generation = compute_terrain_arrays_generation(&d).unwrap();
    let db = serde_json::to_vec(&d).unwrap();
    let (hk, ha, hb, hd, n) = (h(&k), h(&k[..88]), h(&k[88..]), h(&db), db.len());
    let mj = format!(
        r#"{{"format":"ashfox-world-delivery","version":1,"layout":"hosted","id":"w","generation":"","files":[{{"path":"c/b.ktx2","mediaType":"image/ktx2","size":176,"sha256":"{hk}","parts":[{{"index":0,"path":"c/b.ktx2.part-000.bin","offset":0,"size":88,"sha256":"{ha}"}},{{"index":1,"path":"c/b.ktx2.part-001.bin","offset":88,"size":88,"sha256":"{hb}"}}]}},{{"path":"terrain-arrays.json","mediaType":"application/json","size":{n},"sha256":"{hd}"}}]}}"#
    );
    let mut mf: WorldDeliveryManifest = serde_json::from_str(&mj).unwrap();
    mf.generation = compute_world_delivery_generation("w", mf.layout, &mf.files).unwrap();
    let mut dlv = WorldDeliveryReader::new(mf, WorldDeliveryLimits::default());
    let mut rd = |r: &str| {
        Ok(if r == t {
            db.clone()
        } else if r.ends_with("0.bin") {
            k[..88].to_vec()
        } else {
            k[88..].to_vec()
        })
    };
    let (b, s) = (TerrainArrayBudget::default(), TerrainArraySlotId::Base);
    let mut m = TerrainArrayManager::open(&mut dlv, &mut rd, b, None, None).unwrap();
    m.acquire_slot(&mut dlv, s, &mut rd, None).unwrap();
    assert_eq!(m.leased_slot(s).unwrap().1, &k);
    #[cfg(feature = "render")]
    {
        use bevy::image::CompressedImageFormats as C;
        let f = |r: &str| Ok(if r == t { db.clone() } else { vec![0] });
        assert!(
            load_terrain_array_slots_via_delivery(f, C::ASTC_LDR, &mut Assets::default()).is_err()
        );
    }
}

/// The shared `residency` case: two roots under a budget that holds one set of four children. Its
/// index also serves to refuse arrays that do not hold what they say.
#[test]
fn regional_vectors_take_memory_in_one_order() {
    use ashfox_bevy_foundation::regional::{REGIONAL_INDEX_FORMAT, TileKey, read_regional_index};
    use ashfox_bevy_streaming::regional::{RegionalBudget, RegionalStream};
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../spec/regionalVectors.json")).unwrap();
    let case = &vectors["residency"];
    let file = serde_json::json!({ "path": "p", "bytes": 1, "sha256": "sha256:0" });
    let layer = serde_json::json!({ "wet": true, "snow": true, "triplanar": false,
        "variation": "none", "surfaceClass": "stone", "borderLayer": -1, "connectClass": 0,
        "porosity": 0, "puddleAffinity": 0, "reliefDepthM": 0 });
    let array = serde_json::json!({ "tilePx": 4, "uvScale": 1, "base": file, "mr": file,
        "normal": file, "layers": [layer] });
    let mut header = serde_json::json!({ "format": REGIONAL_INDEX_FORMAT, "revision": "r",
        "seed": 1, "blockMeters": 1, "floorTick": 0, "scene": file, "archetypes": [],
        "bounds": { "minTx": 0, "minTz": 0, "maxTx": 4, "maxTz": 2 }, "flights": [],
        "arrays": { "terrain": array } });
    let shared = case["header"].as_object().unwrap().clone();
    header.as_object_mut().unwrap().extend(shared);
    let none = serde_json::json!({ "first": 0, "count": 0 });
    let mut tiles = case["tiles"].as_array().unwrap().clone();
    tiles.sort_by_key(|tile| tile["level"].as_u64());
    let mut lines = vec![header.to_string()];
    let section = serde_json::json!({"offset":0, "length":1,
        "sha256":format!("sha256:{}", ashfox_bevy_foundation::delivery::sha256_hex(b"x"))});
    for tile in &mut tiles {
        let record = tile.as_object_mut().unwrap();
        record.remove("key");
        let rest = serde_json::json!({ "neighbours": 0, "minTick": 0, "maxTick": 1, "water": [],
            "triangles": 0, "placements": 0, "pack": file, "sections": {"mesh": section},
            "closing": { "east": none, "west": none, "south": none, "north": none } });
        record.extend(rest.as_object().unwrap().clone());
        lines.push(tile.to_string());
    }
    lines.push(serde_json::json!({ "tiles": tiles.len() }).to_string());
    let index = std::sync::Arc::new(read_regional_index(&lines.join("\n")).unwrap());
    for (at, wrong) in [
        ("tilePx", "3"),
        ("layers/0/borderLayer", "1"),
        ("glowFrom", "0"),
        ("base/path", "\"../a\""),
    ] {
        let mut broken = header.clone();
        let (under, field) = at.rsplit_once('/').map_or(("", at), |(u, f)| (u, f));
        let under = format!("/arrays/terrain/{under}");
        let under = broken.pointer_mut(under.trim_end_matches('/')).unwrap();
        under[field] = serde_json::from_str(wrong).unwrap();
        let lines = [&[broken.to_string()], &lines[1..]].concat();
        assert!(read_regional_index(&lines.join("\n")).is_err(), "{at}");
    }
    let mut slots = b"\xabKTX 20\xbb\r\n\x1a\n".to_vec();
    slots.extend([0, 1, 4, 4, 0, 1, 1, 3, 0].map(u32::to_le_bytes).concat());
    assert!(index.header.arrays.terrain.check_file(&slots).is_ok());
    slots[40] = 2;
    let cut = index.header.arrays.terrain.check_file(&slots);
    assert!(cut.is_err(), "a mip chain cut short");
    // A building names what stands in it by the number of an archetype.
    for (prop, held) in [(0, true), (1, false)] {
        let inside = serde_json::json!({ "props": [{ "archetype": prop, "position": [1, 0, 1],
            "rotation": 90 }] });
        let mut furnished = header.clone();
        furnished["archetypes"] = serde_json::json!([{ "id": "house", "pivot": [0, 0],
            "bounds": { "min": [0, 0, 0], "max": [1, 1, 1] }, "files": [], "interior": inside }]);
        let lines = [&[furnished.to_string()], &lines[1..]].concat();
        let read = read_regional_index(&lines.join("\n"));
        assert_eq!(read.is_ok(), held, "a prop of archetype {prop}");
    }
    let number = |name: &str| case["budget"][name].as_u64().unwrap();
    let budget = RegionalBudget {
        requests: number("requests") as usize,
        request_bytes: number("requestBytes"),
        uploads: number("uploads") as usize,
        upload_bytes: number("uploadBytes"),
        resident_bytes: number("residentBytes"),
    };
    // An interior takes its bytes of the same budget, up to the quarter left free.
    let mut stream = RegionalStream::new(index.clone(), budget);
    let room = budget.resident_bytes / 4 * 3;
    assert!(!stream.hold(room + 1) && stream.hold(room));
    assert_eq!(stream.stats().resident_bytes, room);
    stream.free(room);
    assert_eq!(stream.stats().resident_bytes, 0);
    let bytes = case["tileBytes"].as_u64().unwrap();
    let eye = [0, 1].map(|at| case["eye"][at].as_i64().unwrap());
    // The case ends every read before the next step. One read a step, a child of each root in
    // turn, holds parts of both sets unless the later ones give way. A child whose read fails
    // leaves its root in place.
    for (one_a_step, broken) in [(false, false), (true, false), (false, true)] {
        let mut stream = RegionalStream::new(index.clone(), budget);
        // Tiles never wait for an interior; it is the interior that has to give way.
        assert!(stream.hold(room));
        stream.retarget(eye, case["reach"].as_u64().unwrap() as u32);
        let mut reads: Vec<(TileKey, u64)> = Vec::new();
        let mut uploads = Vec::new();
        for frame in 0..100 {
            let now = std::time::Duration::from_millis(frame);
            let step = stream.step(now, false, |_| bytes, |tile| f64::from(tile.z));
            reads.extend(step.request);
            for key in step.upload {
                stream.ready(key);
                uploads.push(format!("{}/{}/{}", key.level, key.x, key.z));
            }
            reads.sort_by_key(|(key, _)| (key.x % 2, key.z, key.x));
            let ended = if one_a_step { 1 } else { reads.len() };
            for read in reads.drain(..ended.min(reads.len())) {
                let failed = broken && (read.0.level, read.0.x, read.0.z) == (0, 0, 0);
                let result = (!failed).then_some(bytes).ok_or_else(String::new);
                stream.loaded(now, read, result);
            }
        }
        assert!(stream.squeezed());
        let finest = stream.shown().filter(|key| key.level == 0).count();
        assert_eq!(finest, 4);
        let root = stream.shown().any(|key| (key.level, key.x) == (1, 0));
        assert!(!broken || root, "the root of the broken child is gone");
        if !one_a_step && !broken {
            assert_eq!(serde_json::json!(uploads), case["uploads"]);
        }
    }
    // The same index published, without the finest ground, so those tiles fail.
    use ashfox_bevy_foundation::delivery::sha256_hex;
    use ashfox_bevy_streaming::regional::*;
    let (dir, scene) = (Dir::default(), sha256_hex(b"{}"));
    let publish = |revision: &str, header: &serde_json::Value, lines: &[String]| {
        let mut header = header.clone();
        header["revision"] = revision.into();
        header["scene"] =
            serde_json::json!({ "path": "s", "bytes": 2, "sha256": format!("sha256:{scene}") });
        let text = [&[header.to_string()], &lines[1..]].concat().join("\n");
        let name = sha256_hex(text.as_bytes());
        for (at, bytes) in [("index.jsonl", text.as_str()), ("s", "{}"), ("p", "x")] {
            dir.insert_asset_text(Path::new(&format!("w/generations/{name}/{at}")), bytes);
        }
        let current = format!(r#"{{"generation":"{name}"}}"#);
        dir.insert_asset_text(Path::new("w/current.json"), &current);
    };
    publish("first", &header, &lines);
    let mut a = App::new();
    let root = dir.clone();
    let source = move || Box::new(MemoryAssetReader { root: root.clone() }) as _;
    a.register_asset_source(AssetSourceId::Default, AssetSourceBuilder::new(source));
    a.add_plugins((MinimalPlugins, AssetPlugin::default(), AshfoxRegionalPlugin));
    a.init_resource::<Log>();
    a.add_observer(|e: On<AshfoxTileFailed>, mut l: ResMut<Log>| {
        l.0.push(ChunkCoord::new(e.key.x, e.key.z));
    });
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let _eye = a.world_mut().spawn(Fo).id();
    let key = AssetKey::new("w").unwrap();
    let mut world = AshfoxRegionalWorld {
        key: key.clone(),
        current: "w/current.json".into(),
        sha256: None,
    };
    a.insert_resource(world.clone());
    let revision = |a: &App| {
        let index = rs::<AshfoxRegionalState>(a).index();
        index.map(|i| i.header.revision.clone())
    };
    let until = |a: &mut App, done: &dyn Fn(&App) -> bool| {
        for _ in 0..2000 {
            tick(a, 1);
            if done(a) {
                return;
            }
        }
        panic!(
            "the world did not settle: {:?}",
            rs::<AshfoxRegionalState>(a).error()
        );
    };
    until(&mut a, &|a| !rs::<Log>(a).0.is_empty());
    assert_eq!(rs::<AshfoxRegionalState>(&a).shown_tiles().len(), 2);
    publish("second", &header, &lines);
    let server = rs::<AssetServer>(&a).clone();
    a.world_mut().resource_mut::<Tr>().reload(&server, &key);
    until(&mut a, &|a| {
        assert_eq!(
            rs::<AshfoxRegionalState>(a).shown_tiles().len(),
            2,
            "a hole"
        );
        revision(a).as_deref() == Some("second")
    });
    world.sha256 = Some(scene.clone());
    a.insert_resource(world.clone());
    until(&mut a, &|a| rs::<AshfoxRegionalState>(a).error().is_some());
    assert_eq!(revision(&a).as_deref(), Some("second"));
    let held = a.world_mut().query::<&AshfoxTile>().iter(a.world()).count();
    assert_eq!(held, 2);

    world.sha256 = None;
    a.insert_resource(world);
    // A single authored tile in either row puts all four edges and corners in the cut.
    a.world_mut().resource_mut::<AshfoxRegionalConfig>().reach =
        case["reach"].as_u64().unwrap() as u32;
    for (name, x, z, failed) in [("north", 1, 0, 1), ("south", 2, 1, 1), ("bad", 2, 1, 2)] {
        header["bounds"] = serde_json::json!({"minTx":x,"minTz":z,"maxTx":x+1,"maxTz":z+1});
        if name == "bad" {
            let mut outside = tiles[0].clone();
            outside["sections"]["height"] = section.clone();
            lines[1] = outside.to_string();
        }
        a.world_mut().resource_mut::<Log>().0.clear();
        publish(name, &header, &lines);
        a.world_mut().resource_mut::<Tr>().reload(&server, &key);
        until(&mut a, &|a| {
            revision(a).as_deref() == Some(name)
                && rs::<AshfoxRegionalState>(a)
                    .stats()
                    .is_some_and(|s| s.ready + s.failed == tiles.len())
        });
        tick(&mut a, 1);
        let state = rs::<AshfoxRegionalState>(&a);
        assert_eq!(state.stats().unwrap().failed, failed, "{name}");
        assert!(rs::<Log>(&a).0.contains(&ChunkCoord::new(x, z)));
        assert!(state.shown_tiles().contains(&TileKey::new(1, x / 2, 0)));
        assert_eq!(state.shown_tiles().len(), if failed == 1 { 5 } else { 2 });
        let ground = rs::<AshfoxRegionalGround>(&a);
        for tile in state.shown_tiles().into_iter().filter(|k| k.level == 0) {
            let [x, z] =
                [tile.x, tile.z].map(|i| f64::from(i) * f64::from(index.header.tile_blocks));
            assert_eq!(ground.height_at(x, z, None), None);
            assert_eq!(ground.walkable_at(x, z, None), None);
        }
    }

    #[cfg(feature = "render")]
    {
        // Extend the fixture west. With one read in flight, failures expose request order.
        header["blockMeters"] = 0.5.into();
        header["rootLevel"] = 2.into();
        header["roots"] = serde_json::json!([[-1, 0], [0, 0]]);
        header["bounds"] = serde_json::json!({"minTx":0,"minTz":0,"maxTx":4,"maxTz":2});
        lines.pop();
        tiles[0]["minTick"] = 20.into();
        tiles[0]["maxTick"] = 21.into();
        lines[1] = tiles[0].to_string();
        let leaves = [(-2, 0), (-1, 0), (-2, 1), (-1, 1), (0, 1), (1, 1)];
        for (x, z) in leaves {
            let mut leaf = tiles[1].clone();
            leaf["level"] = 1.into();
            leaf["x"] = x.into();
            leaf["z"] = z.into();
            if x < 0 {
                leaf["sections"]["placements"] = section.clone();
            }
            lines.push(leaf.to_string());
        }
        for x in [-1, 0] {
            let mut root = tiles.last().unwrap().clone();
            root["level"] = 2.into();
            root["x"] = x.into();
            lines.push(root.to_string());
        }
        lines.push(serde_json::json!({"tiles":lines.len()-1}).to_string());
        let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
        config.budget.requests = 1;
        config.reach = 1;
        let lens = bevy::camera::PerspectiveProjection {
            far: 18.,
            ..Default::default()
        };
        a.world_mut().entity_mut(_eye).insert((
            bevy::camera::Projection::Perspective(lens),
            CellLocalOffset(DVec3::new(2.5, 0., 31.)),
        ));
        publish("rank", &header, &lines);
        a.world_mut().resource_mut::<Tr>().reload(&server, &key);
        until(&mut a, &|a| {
            revision(a).as_deref() == Some("rank")
                && rs::<AshfoxRegionalState>(a).shown_tiles().len() == 5
        });
        a.world_mut().resource_mut::<Log>().0.clear();
        a.world_mut().resource_mut::<AshfoxRegionalConfig>().reach = 6;
        until(&mut a, &|a| rs::<Log>(a).0.len() >= 3);
        // Looking down -Z from (5,0,62) blocks: visible west box (centre behind),
        // visible high ground, then the nearer box wholly behind the eye.
        assert_eq!(
            rs::<Log>(&a).0,
            [(-1, 0), (0, 0), (0, 1)].map(|(x, z)| ChunkCoord::new(x, z))
        );
    }
}
