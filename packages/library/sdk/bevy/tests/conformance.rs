//! Integration conformance tests for `ashfox-bevy` (`AshfoxPlugins`, ordering, lifecycle).
use ashfox_bevy::{animation::*, foundation::*, *};
use bevy::asset::io::{AssetSourceBuilder as Asb, AssetSourceId::Default as Def, memory::*};
use bevy::{math::DVec3, prelude::*, state::state_scoped::DespawnOnExit};
use {AshfoxChangeQueue as CQ, AshfoxInstanceMap as IM, AshfoxSet as S, AshfoxWorldPhase::*};
use {JointRole::*, LimbKind::Leg, std::path::Path, std::time::Duration};
#[derive(Resource, Default)]
struct Log(Vec<usize>, Vec<String>, usize);
const GLB: &[u8] = b"glTF\x02\0\0\0\x30\0\0\0\x1c\0\0\0JSON{\"nodes\":[{\"name\":\"LOD0\"}]} ";
fn rs<T: Resource>(a: &App) -> &T {
    a.world().resource()
}
fn tk(a: &mut App, n: usize) {
    (0..n).for_each(|_| (a.update(), std::thread::yield_now()).1);
}
fn go(a: &mut App, p: AshfoxWorldPhase, n: usize) {
    a.world_mut().resource_mut::<NextState<_>>().set(p);
    tk(a, n);
}
#[test]
fn plugin_group_schedule_lifecycle_actors_origin_and_streaming() {
    use {AnimationPlayer as Ap, AshfoxAnimationActor as Act, AshfoxGraphCache as Gc};
    use {AshfoxAnimationPlugin as An, AshfoxAssetsPlugin as As, AshfoxCollisionPlugin as Co};
    use {AshfoxLookPlugin as Lk, AshfoxOriginPlugin as Or, AshfoxRuntimePlugin as Rt};
    use {AshfoxSocketAttachment as Att, AshfoxStreamingPlugin as St, JointDef as J};
    use {S::*, UpperLimb as U, WorldChunkDescriptor as Wd};
    let k = |s: &str| AssetKey::new(s).unwrap();
    let (d, mut a) = (Dir::default(), App::new());
    d.insert_asset(Path::new("chunks/c_0_0.glb"), GLB.to_vec());
    let src = Asb::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
    let md = bevy::time::TimeUpdateStrategy::ManualDuration(Duration::from_secs_f32(0.4));
    let ps = (bevy::MinimalPlugins, AssetPlugin::default(), AshfoxPlugins);
    let a = a.register_asset_source(Def, src).add_plugins(ps);
    a.init_resource::<Log>().insert_resource(md);
    let ok = a.is_plugin_added::<As>() && a.is_plugin_added::<Lk>() && a.is_plugin_added::<Or>();
    assert!(ok && a.is_plugin_added::<Rt>() && a.is_plugin_added::<St>());
    assert!(a.is_plugin_added::<Co>() && a.is_plugin_added::<An>());
    a.add_observer(|e: On<AshfoxChangeDispatched>, mut t: ResMut<Log>| t.1.push(e.label.clone()));
    a.add_observer(|e: On<AshfoxAnimationCue>, mut t: ResMut<Log>| t.1.push(e.name.clone()));
    let st = [AssetSync, OriginShift, StreamDiff, SpawnBudget];
    let s2 = [LookBind, AnimationSync, SocketSync];
    for (i, s) in st.into_iter().chain(s2).enumerate() {
        a.add_systems(Update, (move |mut t: ResMut<Log>| t.0.push(i)).in_set(s));
    }
    let (mut cfg, mut g) = (AshfoxStreamingConfig::default(), WorldGrid::default());
    let tr = TierRadii::new;
    cfg.tier_radii = [tr(220., 260.), tr(110., 140.), tr(40., 60.)];
    (cfg.max_in_flight_jobs, cfg.max_spawns_per_frame) = (1, 1);
    (g.world_size_m, g.chunk_size_m, g.chunks_per_axis) = (64., 64., 1);
    let (c0, gp) = (ChunkCoord::new(0, 0), Some("chunks/c_0_0.glb".into()));
    g.register_chunk(Wd {
        coord: c0,
        world_id: k("w"),
        bounds_min: DVec3::ZERO,
        bounds_max: DVec3::new(64., 12., 64.),
        lod_errors: [0., 0.5, 1.],
        lod_distances: [64., 128., 256.],
        level_paths: [None, gp.clone(), gp],
        level_bytes: [64, 256, 256],
        expected_children: 3,
    });
    a.insert_resource(cfg).insert_resource(g);
    go(a, Active, 0);
    let anc = (FloatingOriginObserver, AshfoxStreamingAnchor::default());
    let (obs, key) = (a.world_mut().spawn(anc).id(), k("h"));
    let mut m = a.world_mut().resource_mut::<IM>();
    let (o1, o2) = (m.reserve_owner(&key), m.reserve_owner(&key));
    let i = |o| AshfoxInstance {
        key: key.clone(),
        owner: o,
    };
    let [e1, e2] = [o1, o2].map(|o| a.world_mut().spawn((i(o), DespawnOnExit(Active))).id());
    let mut m = a.world_mut().resource_mut::<IM>();
    assert!(m.bind(key.clone(), o1, e1).is_none() && m.bind(key.clone(), o2, e2) == Some(e1));
    a.world_mut().despawn(e1);
    let (g0, mut q) = (rs::<CQ>(a).generation(), a.world_mut().resource_mut::<CQ>());
    assert!(q.enqueue(key.clone(), "p") && !q.enqueue(key.clone(), "p"));
    a.update();
    let (lg, cq) = (rs::<Log>(a), rs::<CQ>(a));
    assert!(lg.0[..7] == [0, 1, 2, 3, 4, 5, 6] && cq.dispatched_total == 1);
    assert!(rs::<IM>(a).entity(&key) == Some(e2));
    a.world_mut().resource_mut::<CQ>().enqueue(key.clone(), "s");
    go(a, Idle, 2);
    let mut q = a.world_mut().resource_mut::<CQ>();
    let ok = q.generation() > g0 && !q.enqueue_for_generation(g0, key, "l");
    assert!(ok && rs::<IM>(a).is_empty());
    go(a, Active, 0);
    let mv = |a: &mut App, x, n| {
        let p = DVec3::new(x, 0., 32.);
        let (c, l) = normalize_cell_local(GridCell::default(), p, 1024.).unwrap();
        let mut e = a.world_mut().entity_mut(obs);
        e.insert((c, CellLocalOffset(l)));
        tk(a, n);
    };
    mv(a, 32., 24);
    assert!(rs::<AshfoxStreamingState>(a).resident_tier(c0) == ChunkTier::Full);
    mv(a, 2500., 1);
    let tx = a.world().get::<Transform>(obs).unwrap().translation.x.abs();
    assert!(rs::<OriginAnchor>(a).shift_count >= 1 && tx <= 1024.);
    let mut cl = AnimationClip::default();
    cl.set_duration(1.0);
    let handle = a.world_mut().resource_mut::<Assets<_>>().add(cl);
    let (gk, j) = (GraphCacheKey::new(k("a"), "v1"), J::new);
    let jts = vec![j("r", Root, None), j("p", Hips, None), j("l", U, Some(Leg))];
    let c = ClipSpec {
        name: "w".into(),
        duration: 1.,
        looping: true,
        purpose: Some(MotionPurpose::Stride),
        target_joints: vec!["p".into(), "l".into()],
        cues: vec![serde_json::from_str(r#"{"kind":"event","time":0.25,"name":"step"}"#).unwrap()],
        handle,
    };
    let sc = SkeletonSchema::new(jts).unwrap();
    a.world_mut().resource_scope(|w, mut gc: Mut<Gc>| {
        gc.register_archetype(gk.clone(), sc, vec![c], &mut w.resource_mut())
            .unwrap()
    });
    let gid = rs::<Gc>(a).get(&gk).unwrap().handle.id();
    let bone = a.world_mut().spawn(Transform::from_xyz(2., 3., 4.)).id();
    let (socket, mut sm) = (SocketId::new("h").unwrap(), AshfoxSocketMap::new());
    sm.insert(socket.clone(), bone);
    let (mut ac, mut pl, mut po) = (Act::new(gk.clone()), Ap::default(), PlayOptions::default());
    po.layer = ActorLayer::Base;
    ac.play("w", po, rs(a), &mut pl).unwrap();
    let w = a.world_mut();
    let gh = shared_actor_graph_handle(&mut w.resource_mut(), &gk).unwrap();
    assert_eq!(gh.0.id(), gid);
    let (host, local_transform) = (w.spawn((ac, pl, gh, sm)).id(), Transform::IDENTITY);
    for _ in 1..128 {
        let gh = shared_actor_graph_handle(&mut w.resource_mut(), &gk).unwrap();
        assert_eq!(gh.0.id(), gid);
        w.spawn((Act::new(gk.clone()), Ap::default(), gh));
    }
    let att = w
        .spawn(Att {
            host,
            socket,
            local_transform,
        })
        .id();
    let sys = move |q: Query<&GlobalTransform>, mut t: ResMut<Log>| {
        if let Ok(g) = q.get(att) {
            t.2 += usize::from((g.translation().x - 2.).abs() < 1e-4);
        }
    };
    a.add_systems(PostUpdate, sys.in_set(AshfoxPostSet::SocketConsumers));
    a.update();
    let ok = rs::<Log>(a).1 == vec!["p", "step"] && rs::<Log>(a).2 >= 1;
    assert!(ok && rs::<Gc>(a).get(&gk).unwrap().ref_count() == 128);
}
#[cfg(feature = "client")]
#[test]
fn client_gltf_label_helper_and_exit_cleanup() {
    use bevy::{camera::CameraPlugin as Cp, gltf::GltfPlugin as Gp, image::ImagePlugin as Ip};
    use bevy::{mesh::MeshPlugin as Mp, world_serialization::WorldAssetRoot as War};
    let k = |s: &str| AssetKey::new(s).unwrap();
    let (mut a, root) = (App::new(), std::env::var("ASHFOX_REAL_EXPORT_DIR").ok());
    let (mut ap, ip, gp) = (AssetPlugin::default(), Ip::default(), Gp::default());
    if let Some(d) = &root {
        register_ashfox_glb_source(&mut a, Def, d, GlbDecodeLimits::default());
        ap.file_path = d.clone();
    }
    let a = a.add_plugins((bevy::MinimalPlugins, ap, Cp, ip, Mp, gp, AshfoxPlugins));
    a.finish();
    a.cleanup();
    go(a, Active, 1);
    let srv = rs::<AssetServer>(a).clone();
    let sp = |a: &mut App, x: &str| {
        a.world_mut().resource_scope(|w, mut m: Mut<IM>| {
            spawn_gltf_instance(&mut w.commands(), &srv, &mut m, k(x), x.to_owned(), 0)
        })
    };
    let e = sp(a, "m.glb");
    a.update();
    assert!(a.world().get::<War>(e).is_some() && rs::<IM>(a).entity(&k("m.glb")) == Some(e));
    go(a, Idle, 2);
    assert!(rs::<IM>(a).is_empty());
    let Some(r) = root else { return };
    let (mut rels, mut st) = (vec![], vec![Path::new(&r).to_path_buf()]);
    while let Some(d) = st.pop() {
        for p in std::fs::read_dir(d).unwrap().flatten().map(|e| e.path()) {
            if p.is_dir() {
                st.push(p);
            } else if p.extension().is_some_and(|x| x == "glb") {
                let s = p.strip_prefix(&r).unwrap().to_str().unwrap();
                rels.push(s.replace('\\', "/"));
            }
        }
    }
    rels.sort();
    go(a, Active, 1);
    rels.iter().for_each(|x| _ = sp(a, x));
    let end = std::time::Instant::now() + Duration::from_secs(30);
    while !rels.iter().all(|x| rs::<IM>(a).is_ready(&k(x))) {
        assert!(!rels.is_empty() && std::time::Instant::now() < end);
        tk(a, 1);
    }
    println!("REAL_CLIENT_READY count={}", rels.len());
}
#[test]
fn physical_material_response_angles_and_iod_parity() {
    let p = env!("CARGO_MANIFEST_DIR");
    let js = format!(
        "import{{DEFAULT_ART_DIRECTION_CONTRACT as D,serializeArtDirectionContract as S}}from'file://{p}/../spec/artDirection.ts';process.stdout.write(S(D));"
    );
    let o = std::process::Command::new("node")
        .args(["--experimental-strip-types", "-e", &js])
        .output()
        .unwrap();
    assert!(o.status.success());
    let c = look::read_art_direction_contract(&o.stdout).unwrap();
    let eq = |a: f64, b: f64| assert!((a - b).abs() < 1e-6, "{a} != {b}");
    let [c0, c60, c85] = [1.0_f64, 0.5, 85.0_f64.to_radians().cos()];
    let [glass, water, iron, stone] = ["glass_clear", "water_surface", "metal_iron", "wall_stone"]
        .map(|id| c.palette.iter().find(|m| m.id == id).unwrap());
    let [g0, w0] = [glass.ior, water.ior].map(|n| look::dielectric_f0_from_ior(n).unwrap());
    eq(g0, 0.04);
    eq(w0, 0.02037318779);
    for (n, e) in [(1.5, 0.5), (1.333, 0.35683668)] {
        eq(f64::from(look::bevy_reflectance_from_ior(n).unwrap()), e);
    }
    eq(look::schlick_fresnel(c60, g0, 1.0), 0.07);
    let rg = look::resolve_physical_material(&c.moisture, glass, 0.0, 1.0, 0.35).unwrap();
    let rw = look::resolve_physical_material(&c.moisture, stone, 1.0, 1.0, 0.35).unwrap();
    let rd = look::resolve_physical_material(&c.moisture, stone, 1.0, 0.02, 1.0).unwrap();
    let rm = look::resolve_physical_material(&c.moisture, iron, 0.0, 1.0, 1.0).unwrap();
    let rwt = look::resolve_physical_material(&c.moisture, water, 0.0, 1.0, 1.0).unwrap();
    assert!(rw.roughness < rd.roughness && rw.albedo_linear[0] < rd.albedo_linear[0]);
    let [bm0, bm60, bm85] =
        [c0, c60, c85].map(|cs| look::evaluate_brdf_angles(&rm, cs, cs, 1.0, cs));
    assert!(bm0.diffuse_rgb == [0.0; 3] && bm60.fresnel_rgb[0] > bm0.fresnel_rgb[0]);
    assert!(bm85.fresnel_rgb[0] > bm60.fresnel_rgb[0] && bm0.fresnel_rgb == iron.albedo_linear);
    let b_lo = look::evaluate_brdf_angles(&rg, c60, c60, 1.0, c60);
    let rg_hi = look::ResolvedPhysicalMaterial {
        contact_visibility: 1.0,
        ..rg
    };
    assert_eq!(
        b_lo.total_rgb,
        look::evaluate_brdf_angles(&rg_hi, c60, c60, 1.0, c60).total_rgb
    );
    let bw85 = look::evaluate_brdf_angles(&rwt, c85, c85, 1.0, c85);
    assert!(bw85.fresnel_rgb[0] > 0.63 && bw85.fresnel_rgb[0] < 0.65);
    eq(look::micro_shadow(0.5, 1.0), 1.0);
    eq(look::micro_shadow(0.5, 0.7), 0.48);
    eq(look::specular_occlusion(0.5, 1.0, 0.5), 1.0);
    assert!(look::specular_occlusion(0.2, 0.5, 0.2) < look::specular_occlusion(0.8, 0.5, 0.2));
    let (dm, dr) = look::crevice_dirt(look::crevice_factor(0.65, 0.2));
    assert!(dm < 1.0 && dr > 0.0 && look::crevice_water(0.0, 0.5, 0.2) == 0.0);
    assert!(look::crevice_water(0.5, 0.65, 0.2) > look::crevice_water(0.5, 1.0, 0.9));
    #[cfg(feature = "client")]
    {
        let mut sm = bevy::pbr::StandardMaterial {
            ior: 1.333,
            ..Default::default()
        };
        calibrate_standard_material(&mut sm);
        eq(f64::from(sm.reflectance), 0.35683668);
    }
}
