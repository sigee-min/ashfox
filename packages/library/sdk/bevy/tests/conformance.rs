//! Integration conformance tests for `ashfox-bevy` (`AshfoxPlugins`, ordering, lifecycle).
use ashfox_bevy::{animation::JointRole::*, animation::LimbKind::Leg, foundation::*, *};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId::Default as Def, memory::*};
use bevy::ecs::{observer::On, resource::Resource, schedule::IntoScheduleConfigs as _};
use bevy::state::{state::NextState, state_scoped::DespawnOnExit};
use bevy::time::TimeUpdateStrategy::ManualDuration;
use bevy::transform::components::{GlobalTransform, Transform};
use bevy::{animation::*, app::*, asset::*, ecs::system::*, ecs::world::Mut, math::DVec3};
use {AshfoxChangeQueue as CQ, AshfoxInstanceMap as IM, AshfoxSet as S, AshfoxWorldPhase::*};
use {std::path::Path, std::time::Duration};
#[derive(Resource, Default)]
struct Log(Vec<&'static str>, Vec<String>, usize);
const GLB: &[u8] = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ";
fn k(s: &str) -> AssetKey {
    AssetKey::new(s).unwrap()
}
fn rs<T: Resource>(a: &App) -> &T {
    a.world().resource()
}
fn tk(a: &mut App, n: usize) {
    (0..n).for_each(|_| (a.update(), std::thread::yield_now()).1);
}
fn go(a: &mut App, p: AshfoxWorldPhase) {
    a.world_mut().resource_mut::<NextState<_>>().set(p);
}
#[test]
fn plugin_group_schedule_lifecycle_actors_origin_and_streaming() {
    let (d, mut app) = (Dir::default(), App::new());
    d.insert_asset(Path::new("chunks/c_0_0.glb"), GLB.to_vec());
    let src = AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
    app.register_asset_source(Def, src);
    let ps = (bevy::MinimalPlugins, AssetPlugin::default(), AshfoxPlugins);
    let a = app.add_plugins(ps).init_resource::<Log>();
    a.insert_resource(ManualDuration(Duration::from_secs_f32(0.4)));
    assert!(a.is_plugin_added::<AshfoxAssetsPlugin>() && a.is_plugin_added::<AshfoxLookPlugin>());
    let ok = a.is_plugin_added::<AshfoxOriginPlugin>()
        && a.is_plugin_added::<AshfoxRuntimePlugin>()
        && a.is_plugin_added::<AshfoxStreamingPlugin>()
        && a.is_plugin_added::<AshfoxCollisionPlugin>()
        && a.is_plugin_added::<AshfoxAnimationPlugin>();
    assert!(ok);
    a.add_observer(|e: On<AshfoxChangeDispatched>, mut t: ResMut<Log>| t.1.push(e.label.clone()));
    a.add_observer(|e: On<AshfoxAnimationCue>, mut t: ResMut<Log>| t.1.push(e.name.clone()));
    let r = |l, s| (move |mut t: ResMut<Log>| t.0.push(l)).in_set(s);
    let u = (
        (r("a", S::AssetSync), r("o", S::OriginShift)),
        (r("s", S::StreamDiff), r("p", S::SpawnBudget)),
        (r("l", S::LookBind), r("n", S::AnimationSync)),
        r("k", S::SocketSync),
    );
    a.add_systems(Update, u);
    let (mut cfg, mut g) = (AshfoxStreamingConfig::default(), WorldGrid::default());
    let tr = TierRadii::new;
    cfg.tier_radii = [tr(220., 260.), tr(110., 140.), tr(40., 60.)];
    (cfg.max_in_flight_jobs, cfg.max_spawns_per_frame) = (1, 1);
    (g.world_size_m, g.chunk_size_m, g.chunks_per_axis) = (64., 64., 1);
    let (c0, gp) = (ChunkCoord::new(0, 0), Some("chunks/c_0_0.glb".into()));
    let w = WorldChunkDescriptor {
        coord: c0,
        world_id: k("w"),
        bounds_min: DVec3::ZERO,
        bounds_max: DVec3::new(64., 12., 64.),
        lod_errors: [0., 0.5, 1.],
        lod_distances: [64., 128., 256.],
        level_paths: [None, gp.clone(), gp],
        level_bytes: [64, 256, 256],
        expected_children: 3,
    };
    g.register_chunk(w);
    a.insert_resource(cfg).insert_resource(g);
    go(a, Active);
    let anc = (FloatingOriginObserver, AshfoxStreamingAnchor::default());
    let obs = a.world_mut().spawn(anc).id();
    let mut m = a.world_mut().resource_mut::<IM>();
    let (o1, o2) = (m.reserve_owner(&k("h")), m.reserve_owner(&k("h")));
    let sp = |a: &mut App, owner| {
        let inst = AshfoxInstance { key: k("h"), owner };
        a.world_mut().spawn((inst, DespawnOnExit(Active))).id()
    };
    let (e1, e2) = (sp(a, o1), sp(a, o2));
    let mut m = a.world_mut().resource_mut::<IM>();
    assert!(m.bind(k("h"), o1, e1).is_none() && m.bind(k("h"), o2, e2) == Some(e1));
    a.world_mut().despawn(e1);
    let mut q = a.world_mut().resource_mut::<CQ>();
    assert!(q.enqueue(k("h"), "p") && !q.enqueue(k("h"), "p"));
    let g0 = q.generation();
    a.update();
    assert!(rs::<Log>(a).0[..7] == ["a", "o", "s", "p", "l", "n", "k"]);
    assert!((rs::<IM>(a).entity(&k("h")), rs::<CQ>(a).dispatched_total) == (Some(e2), 1));
    a.world_mut().resource_mut::<CQ>().enqueue(k("h"), "s");
    go(a, Idle);
    tk(a, 2);
    let mut q = a.world_mut().resource_mut::<CQ>();
    assert!(q.generation() > g0 && !q.enqueue_for_generation(g0, k("h"), "l"));
    assert!(rs::<IM>(a).is_empty());
    go(a, Active);
    let mv = |a: &mut App, x| {
        let p = DVec3::new(x, 0., 32.);
        let (c, l) = normalize_cell_local(GridCell::default(), p, 1024.).unwrap();
        let _ = a
            .world_mut()
            .entity_mut(obs)
            .insert((c, CellLocalOffset(l)));
    };
    mv(a, 32.);
    tk(a, 24);
    assert!(rs::<AshfoxStreamingState>(a).resident_tier(c0) == ChunkTier::Full);
    mv(a, 2500.);
    a.update();
    let tr_len = a.world().get::<Transform>(obs).unwrap().translation.x.abs();
    assert!(rs::<OriginAnchor>(a).shift_count >= 1 && tr_len <= 1024.);
    let (mut cl, jd) = (AnimationClip::default(), JointDef::new);
    cl.set_duration(1.0);
    let ch = a.world_mut().resource_mut::<Assets<_>>().add(cl);
    let gk = GraphCacheKey::new(k("a"), "v1");
    let jts = vec![
        jd("r", Root, None),
        jd("p", Hips, None),
        jd("l", UpperLimb, Some(Leg)),
    ];
    let cue = serde_json::from_str(r#"{"kind":"event","time":0.25,"name":"step"}"#).unwrap();
    let c = ClipSpec {
        name: "w".into(),
        duration: 1.,
        looping: true,
        purpose: Some(MotionPurpose::Stride),
        target_joints: vec!["p".into(), "l".into()],
        cues: vec![cue],
        handle: ch,
    };
    let sc = SkeletonSchema::new(jts).unwrap();
    a.world_mut()
        .resource_scope(|w, mut gc: Mut<AshfoxGraphCache>| {
            gc.register_archetype(gk.clone(), sc, vec![c], &mut w.resource_mut())
                .unwrap();
        });
    let gid = rs::<AshfoxGraphCache>(a).get(&gk).unwrap().handle.id();
    let bone = a.world_mut().spawn(Transform::from_xyz(2., 3., 4.)).id();
    let (sk, mut sm, mut host) = (SocketId::new("h").unwrap(), AshfoxSocketMap::new(), None);
    sm.insert(sk.clone(), bone);
    for i in 0..128 {
        let gh = shared_actor_graph_handle(&mut a.world_mut().resource_mut(), &gk).unwrap();
        let (mut ac, mut pl) = (
            AshfoxAnimationActor::new(gk.clone()),
            AnimationPlayer::default(),
        );
        assert_eq!(gh.0.id(), gid);
        if i == 0 {
            let po = PlayOptions {
                layer: ActorLayer::Base,
                ..Default::default()
            };
            ac.play("w", po, rs(a), &mut pl).unwrap();
            host = Some(a.world_mut().spawn((ac, pl, gh, sm.clone())).id());
        } else {
            a.world_mut().spawn((ac, pl, gh));
        }
    }
    let att_c = AshfoxSocketAttachment {
        host: host.unwrap(),
        socket: sk,
        local_transform: Transform::IDENTITY,
    };
    let att = a.world_mut().spawn(att_c).id();
    let f = |g: &GlobalTransform| (g.translation().x - 2.).abs() < 1e-4;
    let sys = move |q: Query<&GlobalTransform>, mut t: ResMut<Log>| {
        t.2 += usize::from(q.get(att).is_ok_and(f));
    };
    a.add_systems(PostUpdate, sys.in_set(AshfoxPostSet::SocketConsumers));
    a.update();
    assert!(rs::<Log>(a).1 == vec!["p", "step"] && rs::<Log>(a).2 >= 1);
    assert!(rs::<AshfoxGraphCache>(a).get(&gk).unwrap().ref_count() == 128);
}
#[cfg(feature = "client")]
#[test]
fn client_gltf_label_helper_and_exit_cleanup() {
    use bevy::{camera::CameraPlugin as Cp, gltf::GltfPlugin as Gp, image::ImagePlugin as Ip};
    use bevy::{mesh::MeshPlugin as Mp, world_serialization::WorldAssetRoot as War};
    let (mut a, root) = (App::new(), std::env::var("ASHFOX_REAL_EXPORT_DIR").ok());
    if let Some(d) = &root {
        register_ashfox_glb_source(&mut a, Def, d, GlbDecodeLimits::default());
    }
    let mut ap = AssetPlugin::default();
    if let Some(d) = &root {
        ap.file_path = d.clone();
    }
    let a = a.add_plugins((
        bevy::MinimalPlugins,
        ap,
        Cp,
        Ip::default(),
        Mp,
        Gp::default(),
        AshfoxPlugins,
    ));
    a.finish();
    a.cleanup();
    go(a, Active);
    a.update();
    let srv = rs::<AssetServer>(a).clone();
    let sp = |a: &mut App, x: &str| {
        a.world_mut().resource_scope(|w, mut m: Mut<IM>| {
            spawn_gltf_instance(&mut w.commands(), &srv, &mut m, k(x), x.to_owned(), 0)
        })
    };
    let e = sp(a, "m.glb");
    a.update();
    assert!(a.world().get::<War>(e).is_some() && rs::<IM>(a).entity(&k("m.glb")) == Some(e));
    go(a, Idle);
    tk(a, 2);
    assert!(rs::<IM>(a).is_empty());
    let Some(r) = root else { return };
    let (mut rels, mut st) = (vec![], vec![Path::new(&r).to_path_buf()]);
    while let Some(d) = st.pop() {
        for p in std::fs::read_dir(d).unwrap().flatten().map(|e| e.path()) {
            if p.is_dir() {
                st.push(p);
                continue;
            }
            if p.extension().is_some_and(|x| x == "glb") {
                rels.push(
                    p.strip_prefix(&r)
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .replace('\\', "/"),
                );
            }
        }
    }
    go(a, Active);
    a.update();
    rels.iter().for_each(|x| {
        sp(a, x);
    });
    let end = std::time::Instant::now() + Duration::from_secs(30);
    while !rels.iter().all(|x| rs::<IM>(a).is_ready(&k(x))) {
        assert!(!rels.is_empty() && std::time::Instant::now() < end);
        tk(a, 1);
    }
    println!("REAL_CLIENT_READY count={}", rels.len());
}
