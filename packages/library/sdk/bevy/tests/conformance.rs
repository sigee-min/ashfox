//! Integration conformance tests for `ashfox-bevy` (`AshfoxPlugins`, ordering, lifecycle).
use ashfox_bevy::{animation::*, foundation::*, *};
use bevy::{math::DVec3, prelude::*, state::state_scoped::DespawnOnExit};
use gameplay::entities::{EntityCommand::*, *};
use {AnimationPlayer as Ap, AshfoxAnimationActor as Act, AshfoxGraphCache as Gc};
use {AshfoxChangeQueue as CQ, AshfoxInstanceMap as IM, AshfoxSet as S, AshfoxWorldPhase::*};
use {JointRole::*, LimbKind::Leg, std::time::Duration};
#[derive(Resource, Default)]
struct Log(Vec<usize>, Vec<String>, usize);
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
fn plugin_group_schedule_lifecycle_actors_origin() {
    use {AshfoxAnimationPlugin as An, AshfoxAssetsPlugin as As};
    use {AshfoxLookPlugin as Lk, AshfoxOriginPlugin as Or, AshfoxRuntimePlugin as Rt};
    use {AshfoxRegionalPlugin as St, AshfoxSocketAttachment as Att, JointDef as J};
    use {S::*, UpperLimb as U};
    let k = |s: &str| AssetKey::new(s).unwrap();
    let md = bevy::time::TimeUpdateStrategy::ManualDuration(Duration::from_secs_f32(0.4));
    let ps = (bevy::MinimalPlugins, AssetPlugin::default(), AshfoxPlugins);
    let mut app = App::new();
    let a = app.add_plugins(ps);
    a.init_resource::<Log>().insert_resource(md);
    let ok = a.is_plugin_added::<As>() && a.is_plugin_added::<Lk>() && a.is_plugin_added::<Or>();
    assert!(ok && a.is_plugin_added::<Rt>() && a.is_plugin_added::<St>());
    assert!(a.is_plugin_added::<An>());
    a.add_observer(|e: On<AshfoxChangeDispatched>, mut t: ResMut<Log>| t.1.push(e.label.clone()));
    use foundation::assets::game::{GameSoundPlayback, parse_game_manifest};
    let pack = parse_game_manifest(br#"{"format":"ashfox-game-assets","version":1,"assets":[
      {"kind":"sound","id":"step","codec":"wav","files":[{"path":"step.wav","byteLength":4844,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}],
      "variants":[{"id":"left","file":"step.wav","frames":2400,"channels":1,"sampleRate":48000,"durationSeconds":0.05,"stream":true,"playback":{"kind":"loop","startFrame":0,"endFrame":2400}}]}]}"#, &"manifest.json".into()).unwrap();
    let st = [AssetSync, OriginShift, StreamDiff, SpawnBudget];
    let s2 = [LookBind, AnimationSync, SocketSync];
    for (i, s) in st.into_iter().chain(s2).enumerate() {
        a.add_systems(Update, (move |mut t: ResMut<Log>| t.0.push(i)).in_set(s));
    }
    go(a, Active, 0);
    let (obs, key) = (a.world_mut().spawn(FloatingOriginObserver).id(), k("h"));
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
    mv(a, 2500., 1);
    let tx = a.world().get::<Transform>(obs).unwrap().translation.x.abs();
    assert!(rs::<OriginAnchor>(a).shift_count >= 1 && tx <= 1024.);
    #[cfg(feature = "audio")]
    {
        let handle = a
            .world_mut()
            .resource_mut::<Assets<AshfoxGameManifest>>()
            .add(pack.clone());
        a.insert_resource(audio::AshfoxSounds::new(handle));
    }
    a.add_observer(move |e: On<AshfoxAnimationCue>, mut t: ResMut<Log>| {
        if e.kind == CueKind::Sound && e.semantic == CueSemantic::SoundCue {
            let [asset] = pack.assets.as_slice() else {
                unreachable!()
            };
            assert_eq!(asset.id().as_str(), e.name);
            let v = asset.sound_variant(0).unwrap();
            assert_eq!((v.id, v.stream), ("left", true));
            let GameSoundPlayback::Loop {
                start_frame,
                end_frame,
            } = v.playback
            else {
                panic!("expected loop")
            };
            assert_eq!((start_frame, end_frame), (0, 2400));
        }
        t.1.push(e.name.clone());
    });
    let mut cl = AnimationClip::default();
    use bevy::animation::{AnimatedBy, AnimationTargetId, animated_field};
    let target = AnimationTargetId::from_iter(["p"]);
    use bevy::animation::animation_curves::AnimatableKeyframeCurve;
    let keys = AnimatableKeyframeCurve::new([(0., Vec3::ZERO), (1., Vec3::X)]).unwrap();
    let curve = AnimatableCurve::new(animated_field!(Transform::translation), keys);
    cl.add_curve_to_target(target, curve);
    let handle = a.world_mut().resource_mut::<Assets<_>>().add(cl);
    let j = J::new;
    let jts = vec![j("r", Root, None), j("p", Hips, None), j("l", U, Some(Leg))];
    let mut c = ClipSpec {
        travel: None,
        id: "track".into(),
        actions: vec!["w".into()],
        duration: 1.,
        mode: ClipMode::Once,
        purpose: Some(MotionPurpose::Stride),
        target_joints: vec!["p".into(), "l".into()],
        cues: vec![serde_json::from_str(r#"{"kind":"sound","phase":0.25,"eventId":"step","name":"step","edge":"point","semantic":"footstep","anchor":"h","foot":"left"}"#).unwrap()],
        handle,
    };
    let mut hold = c.clone();
    c.cues[0].semantic = CueSemantic::SoundCue;
    hold.id = "held".into();
    hold.actions = vec!["h".into()];
    hold.mode = ClipMode::HoldOnLastFrame;
    let sc = SkeletonSchema::new(jts).unwrap();
    let gk = a.world_mut().resource_scope(|w, mut gc: Mut<Gc>| {
        gc.register_archetype(k("a"), sc, vec![c, hold], &mut w.resource_mut())
            .unwrap()
    });
    let gid = rs::<Gc>(a).get(&gk).unwrap().handle.id();
    let bone = a.world_mut().spawn(Transform::from_xyz(2., 3., 4.)).id();
    let (socket, mut sm) = (SocketId::new("h").unwrap(), AshfoxSocketMap::new());
    sm.insert(socket.clone(), bone);
    let (mut ac, mut pl) = (Act::new(gk.clone()), Ap::default());
    ac.play("w", default(), rs(a), &mut pl).unwrap();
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
    #[cfg(feature = "audio")]
    {
        let mut sounds = a.world_mut().resource_mut::<audio::AshfoxSounds>();
        let [voice] = sounds.pool.voices() else {
            panic!("expected one voice for one cue")
        };
        let id = voice.id;
        sounds.cancel(host);
        a.update();
        assert!(a.world().get_entity(id).is_err());
        a.world_mut().remove_resource::<audio::AshfoxSounds>();
    }
    use gameplay::feedback::*;
    a.update();
    let w = a.world_mut();
    w.entity_mut(bone).insert((target, AnimatedBy(host)));
    w.insert_resource(Time::<Fixed>::from_seconds(0.125));
    w.despawn(att);
    let mut m = w.resource_mut::<IM>();
    let actor = m.adopt(k("runner"), host);
    let tool = m.spawn(k("tool"));
    m.command(&actor, Ready);
    m.command(&tool, Ready);
    m.command(&actor, Play(EntityAction::new("w")));
    m.command(&tool, Equip(actor.clone(), SocketId::new("h").unwrap()));
    #[cfg(feature = "client")]
    {
        use foundation::assets::game::impact::Flash;
        let key = k("view");
        let plan = plan_world_look_from_json(key.clone(), b"{}", None, default()).unwrap();
        w.resource_mut::<AshfoxLookRegistry>().set(plan).unwrap();
        w.spawn((
            AshfoxLookCamera { key },
            look::impact_lights::AshfoxImpactLights::default(),
        ));
        let flash = Flash {
            color: [1., 0.4, 0.1],
            lumens: 120.,
            ticks: 2,
        };
        w.resource_mut::<FeedbackBindings>().0.insert(
            (CueKind::Sound, "step".into()),
            FeedbackRequest {
                sound: Some("step".into()),
                flash: Some(flash.into()),
                ..default()
            },
        );
    }
    let step = |w: &mut World| w.run_schedule(FixedUpdate);
    (0..2).for_each(|_| step(w));
    assert!(w.resource::<IM>().resident(&tool));
    assert_eq!(w.get::<Transform>(bone).unwrap().translation.x, 0.25);
    let mut playback = w.query::<(Entity, &Feedback)>();
    let (handle, step_sound) = playback.single(w).unwrap();
    assert_eq!(step_sound.target, Some(bone));
    assert_eq!(step_sound.pose.translation.x, 0.25);
    assert_eq!(step_sound.request.sound.as_deref(), Some("step"));
    #[cfg(feature = "client")]
    let pulses = |w: &mut World| {
        w.run_schedule(Update);
        w.query::<(&PointLight, &Transform)>()
            .iter(w)
            .filter(|(p, _)| p.intensity > 0.)
            .map(|(_, t)| t.translation.x)
            .collect::<Vec<_>>()
    };
    #[cfg(feature = "client")]
    assert_eq!(pulses(w), [0.25]);
    use impact::{Contact, ImpactControls, ImpactDrop, Impacts, PlayImpact, play_impact};
    let matrix: ImpactMatrix = serde_json::from_str(r#"{"budgets":{},"bindings":[{"weapon":"blade","surface":"stone","bands":[{"speed":4,"sounds":null,"effect":null,"flash":null,"hitstopTicks":2,"shake":{"amplitude":0.02,"ticks":3}}]}]}"#).unwrap();
    w.resource_mut::<Impacts>().matrix = w.resource_mut::<Assets<ImpactMatrix>>().add(matrix);
    let tick = w.resource::<EntityTick>().0;
    let strike = || PlayImpact {
        emitter: host,
        event_id: "tip".into(),
        occurrence: 0,
        cue: None,
        tick,
        point: Vec3::ZERO,
        normal: Vec3::Y,
        target: None,
        contact: Contact {
            weapon: "blade".into(),
            surface: "stone".into(),
            speed: 4.,
            intensity: 1.,
            seed: 7,
            slack: 2,
        },
    };
    let impact = play_impact(w, strike()).unwrap();
    assert_eq!(play_impact(w, strike()), Err(ImpactDrop::Duplicate));
    w.run_schedule(Update);
    let controls = w.get::<ImpactControls>(impact).unwrap();
    let sample = |dt, reduced| controls.sample(tick as f64 + dt, true, 1., reduced);
    assert_eq!(sample(0., true), (0., Vec2::ZERO));
    assert!(sample(0., false).1.length() > 0.);
    assert_eq!(sample(3., false), (1., Vec2::ZERO));
    let mut hits = w.resource_mut::<Messages<EntityCue>>();
    let hit = hits.drain().next().unwrap().instance;
    w.resource_mut::<IM>().command(&hit, Resident(false));
    step(w);
    assert!(!w.resource::<IM>().resident(&tool));
    assert!(w.get_entity(handle).is_err());
    assert!(w.get_entity(impact).is_err());
    #[cfg(feature = "client")]
    assert!(pulses(w).is_empty());
    w.resource_mut::<IM>().command(&actor, Resident(true));
    (0..7).for_each(|_| step(w));
    let end = w.get::<EntityPose>(host).unwrap().action.as_ref();
    let x = w.get::<Transform>(bone).unwrap().translation.x;
    let data = include_str!("../../spec/timeline.json");
    let trace: serde_json::Value = serde_json::from_str(data).unwrap();
    let state = serde_json::json!([end.map(|v| &v.clip), x]);
    assert_eq!(state, trace["entities"]["released"]);
    assert!(w.get::<Act>(host).unwrap().controls.grip);
    let play = |name| Play(EntityAction::new(name));
    let mut repeat = EntityAction::new("w");
    repeat.looping = Some(true);
    w.despawn(obs);
    w.resource_mut::<OriginAnchor>().cell = GridCell::default();
    use foundation::regional::{TileKey, spatial::*};
    let v: serde_json::Value =
        serde_json::from_str(include_str!("../../spec/regionalVectors.json")).unwrap();
    let (mut lane, credit) = SpatialWorld::new(
        serde_json::from_value(v["spatial"]["revision"].clone()).unwrap(),
        1.,
        64,
        default(),
    )
    .unwrap();
    let floor=read_spatial(br#"{"boxes":[["structure","oak",0,-16,-16,16,0,16]],"frames":{},"solids":[],"sockets":[],"ports":[]}"#).unwrap();
    for z in [-1, 0] {
        let tile = lane.request(TileKey::new(0, 0, z));
        assert!(lane.publish(tile.prepare(&[Instance::new(
            "floor".into(),
            &floor,
            Frame::IDENTITY
        )])));
    }
    w.insert_resource(lane);
    w.insert_resource(credit);
    let pack:ImpactMatrix=serde_json::from_str(r#"{"footsteps":{"action":"boot","water":"oak","seed":5,"intensity":0.7,"slack":8,"reach":0.06},"budgets":{},"bindings":[{"weapon":"boot","surface":"oak","bands":[{"speed":0,"sounds":null,"effect":null,"flash":null,"hitstopTicks":0,"shake":null}]}]}"#).unwrap();
    w.resource_mut::<Impacts>().matrix = w.resource_mut::<Assets<ImpactMatrix>>().add(pack);
    for (next, expected) in [(Play(repeat), 0.125), (Cancel, x)] {
        w.resource_mut::<IM>().command(&actor, play("h"));
        w.resource_mut::<Messages<EntityCue>>().clear();
        (0..8).for_each(|_| step(w));
        let (id, hit) = w.query::<(Entity, &PlayImpact)>().single(w).unwrap();
        assert_eq!(
            (hit.contact.surface.as_str(), hit.point.x, hit.normal),
            ("oak", 0.25, Vec3::Y)
        );
        w.run_schedule(Update);
        assert!(w.get::<ImpactControls>(id).unwrap().silent);
        w.despawn(id);
        w.resource_mut::<IM>().command(&actor, play("missing"));
        (0..128).for_each(|_| step(w));
        assert_eq!(w.resource::<Messages<EntityCue>>().len(), 1);
        assert_eq!(w.get::<Transform>(bone).unwrap().translation.x, 1.);
        w.resource_mut::<IM>().command(&actor, next);
        step(w);
        assert_eq!(w.get::<Transform>(bone).unwrap().translation.x, expected);
    }
    w.resource_mut::<IM>().command(&actor, play("h"));
    (0..9).for_each(|_| step(w));
    let mut m = w.resource_mut::<IM>();
    let stale = m.spawn(k("runner"));
    let live = m.spawn(k("runner"));
    m.command(&stale, Ready);
    step(w);
    use EntityStatus::{Loading, Removed};
    let m = rs::<IM>(a);
    assert_eq!((m.status(&actor), m.status(&live)), (Removed, Loading));
    let id = m.entity(&tool.key).unwrap();
    assert!(m.resident(&tool) && a.world().get::<ChildOf>(id).is_none());
    let pose = a.world().get::<EntityPose>(id).unwrap();
    assert_eq!(pose.current.translation.x, 1.);
}
#[cfg(feature = "client")]
fn equipped_grip(w: &mut World, host: Entity, tool: Entity) {
    let [actor, item] = [host, tool].map(|id| w.get::<AshfoxInstance>(id).unwrap().clone());
    let sockets = w.get::<AshfoxSocketMap>(host).unwrap();
    let hand = sockets.cue_target("off_hand").unwrap();
    let equip = Equip(actor.clone(), SocketId::new("main_hand").unwrap());
    w.resource_mut::<IM>().command(&item, equip);
    w.insert_resource(Time::<Fixed>::from_seconds(0.05));
    // Three.js off_hand positions after each fixed step sequence, without a base clip.
    let idle = [0.14798, 0.86092, -0.13411];
    for (op, ticks, grip, pos) in [
        ("reload", 1, true, [-0.01763, 1.51252, -0.52021]),
        ("missing", 1, true, [0.00045, 1.48612, -0.52019]),
        ("wait", 12, true, [-0.28488, 1.43931, -0.52429]),
        ("wait", 15, true, idle),
        ("off", 1, false, [-0.34375, 0.65625, -0.0625]),
        ("reload", 1, false, [0.01178, 1.50641, -0.52030]),
        ("on", 1, true, [0.00045, 1.48612, -0.52019]),
        ("reload", 1, true, [-0.01763, 1.51252, -0.52021]),
        ("cancel", 1, true, idle),
        ("reload", 1, true, [-0.01763, 1.51252, -0.52021]),
        ("detach", 1, false, [0.02291, 1.48109, -0.52385]),
        ("wait", 28, false, [-0.34375, 0.65625, -0.0625]),
    ] {
        let mut map = w.resource_mut::<IM>();
        match op {
            "off" | "on" => w.get_mut::<Act>(host).unwrap().controls.grip = op == "on",
            "detach" => map.command(&item, Detach),
            "cancel" => map.command(&actor, Cancel),
            "wait" => (),
            clip => map.command(&actor, Play(EntityAction::new(clip))),
        }
        (0..ticks).for_each(|_| w.run_schedule(FixedUpdate));
        assert_eq!(w.get::<Act>(host).unwrap().controls.grip, grip, "{op}");
        let p = w.get::<GlobalTransform>(hand).unwrap().translation();
        assert!(p.abs_diff_eq(pos.into(), 1e-4), "{op}: {p:?} != {pos:?}");
    }
}
#[cfg(feature = "client")]
#[test]
fn client_gltf_label_helper_and_exit_cleanup() {
    use bevy::asset::io::{AssetSourceBuilder, AssetSourceId::Default as Def, memory::*};
    use bevy::mesh::MeshPlugin as Mp;
    use bevy::world_serialization::{WorldAsset, WorldAssetRoot as War};
    use bevy::{camera::CameraPlugin as Cp, gltf::GltfPlugin as Gp, image::ImagePlugin as Ip};
    use std::path::Path;
    let k = |s: &str| AssetKey::new(s).unwrap();
    let (mut a, root) = (App::new(), std::env::var("ASHFOX_REAL_EXPORT_DIR").ok());
    let dir = Dir::default();
    for hands in [1, 2] {
        let scene = serde_json::json!({"asset":{"version":"2.0"},
            "scenes":[{"nodes":[0],"extras":{"ashfox":{"rig":{"contract":"item"}}}}],
            "nodes":[{"extras":{"ashfox":{"weapon":{"hands":hands}}}}]});
        dir.insert_asset_text(Path::new(&format!("{hands}.gltf")), &scene.to_string());
    }
    let reader = move || Box::new(MemoryAssetReader { root: dir.clone() }) as _;
    a.register_asset_source("items", AssetSourceBuilder::new(reader));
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
    for hands in [1, 2] {
        let h = srv.load::<WorldAsset>(format!("items://{hands}.gltf#Scene0"));
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while !srv.is_loaded_with_dependencies(&h) {
            assert!(std::time::Instant::now() < end);
            tk(a, 1);
        }
        let scene = rs::<Assets<WorldAsset>>(a).get(&h).unwrap();
        let rig = animation::gltf::CrowdRig::from_world(&scene.world);
        assert_eq!(rig.is_some(), hands == 1);
    }
    let e = sp(a, "m.glb");
    a.world_mut().flush();
    a.world_mut().run_schedule(FixedUpdate);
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
    for planned in [false, true] {
        for x in &rels {
            if planned {
                let plan =
                    plan_world_look_from_json(k(x), b"{}", None, Default::default()).unwrap();
                let w = a.world_mut();
                w.resource_mut::<AshfoxLookRegistry>().set(plan).unwrap();
            }
            sp(a, x);
        }
        a.world_mut().flush();
        a.world_mut().run_schedule(FixedUpdate);
        let end = std::time::Instant::now() + Duration::from_secs(30);
        while !rels.iter().all(|x| rs::<IM>(a).is_ready(&k(x))) {
            assert!(std::time::Instant::now() < end);
            tk(a, 1);
        }
        a.update();
        let w = a.world_mut();
        use bevy::{
            animation::AnimatedBy,
            gltf::{GltfExtras, GltfSceneExtras},
        };
        let action = "shield_guard";
        for (_, scene) in w.resource::<Assets<WorldAsset>>().iter() {
            if let Some(rig) = animation::gltf::CrowdRig::from_world(&scene.world)
                && rig.clip(action).is_some()
            {
                let (mut cursor, mut cues, mut opts) = (None, Vec::new(), PlayOptions::default());
                let mut start =
                    |opts: &PlayOptions| rig.start(&mut cursor, action, 0., opts, e, &mut cues);
                start(&opts).unwrap();
                opts.extract_travel = true;
                assert!(start(&opts).is_err());
                assert_eq!(cues.len(), 1);
                cursor.unwrap().cancel(e, &mut cues);
                assert_eq!(cues[0].cue.edge, CueEdge::Open);
                assert_eq!(cues[1].cue.edge, CueEdge::Close);
            }
        }
        let mut children = w.query::<&Children>();
        for (scene, extras, parent) in w.query::<(Entity, &GltfSceneExtras, &ChildOf)>().iter(w) {
            let meta: serde_json::Value = serde_json::from_str(&extras.value).unwrap();
            if meta["ashfox"]["rig"].is_null() {
                continue;
            }
            let host = parent.parent();
            let children = children.query(w);
            let mut animated = false;
            for node in children.iter_descendants(scene) {
                if let Some(target) = w.get::<AnimatedBy>(node) {
                    assert_eq!(target.0, host);
                    animated = true;
                }
            }
            assert_eq!(w.get::<AshfoxAnimationActor>(host).is_some(), animated);
            if !animated {
                continue;
            }
            let sockets = w.get::<AshfoxSocketMap>(host).unwrap();
            for id in meta["ashfox"]["rig"]["slots"].as_array().unwrap() {
                let socket = SocketId::new(id.as_str().unwrap()).unwrap();
                let node = sockets.resolve(&socket).unwrap();
                assert!(children.iter_descendants(scene).any(|e| e == node));
                let data: serde_json::Value =
                    serde_json::from_str(&w.get::<GltfExtras>(node).unwrap().value).unwrap();
                assert_eq!(data["ashfox"]["hook"]["id"], *id);
            }
        }
        let mut meshes = w.query_filtered::<(Entity, &InheritedVisibility), With<Mesh3d>>();
        assert!(meshes.iter(w).any(|(_, v)| v.get()));
        for (mesh, visible) in meshes.iter(w) {
            let mut ancestors =
                std::iter::successors(Some(mesh), |&e| w.get::<ChildOf>(e).map(ChildOf::parent));
            let coarse = ancestors.find(|&e| {
                let Some(extras) = w.get::<bevy::gltf::GltfExtras>(e) else {
                    return false;
                };
                let data: serde_json::Value = serde_json::from_str(&extras.value).unwrap();
                matches!(data["ashfoxTier"].as_u64(), Some(1 | 2))
            });
            assert_eq!(visible.get(), coarse.is_none(), "planned={planned} {mesh}");
            if let Some(root) = coarse {
                assert!(w.get::<bevy::light::NotShadowCaster>(root).is_some());
            }
        }
    }
    let find = |name| rs::<IM>(a).entity(&k(name));
    if let (Some(host), Some(tool)) = (find("ranger.glb"), find("osprey.glb")) {
        equipped_grip(a.world_mut(), host, tool);
    }
    go(a, Idle, 2);
    assert!(rs::<AshfoxGraphCache>(a).is_empty());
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

#[test]
fn impact_voice_replay() {
    use ashfox_bevy::audio::{Admission::*, Delivery, Layer, Voice, VoicePool, delivery};
    let data: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../engine-core/tests/support/impact/vectors.json"
    ))
    .unwrap();
    let tick = data["source"]["tick"].as_u64().unwrap();
    let deadline = data["source"]["deadline"].as_u64().unwrap();
    for row in data["delivery"].as_array().unwrap() {
        let now = row[0].as_u64().unwrap();
        let status = match delivery(tick, deadline, now, row[1] == "ready") {
            Delivery::Wait => "wait",
            Delivery::Play => "play",
            Delivery::Expired => "expired",
        };
        assert_eq!(row[2], status);
    }
    let variants: Vec<&str> = data["variants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut policy = data["policy"].clone();
    policy["sound"] = "soft".into();
    policy["category"] = "Impact".into();
    let layer: Layer = serde_json::from_value(policy).unwrap();
    let mut pool = VoicePool::default();
    let mut world = World::new();
    let emitter = world.spawn_empty().id();
    let mut voice = Voice {
        id: emitter,
        emitter,
        layer,
        tick: 10,
        distance: 1.,
    };
    let seed = data["source"]["seed"].as_u64().unwrap() as u32;
    for (i, expected) in data["draws"].as_array().unwrap().iter().enumerate() {
        let old = pool.voices().first().map(|v| v.id);
        voice.id = world.spawn_empty().id();
        let Play { variant, steal } = pool.admit(voice.clone(), &variants, seed + i as u32) else {
            panic!()
        };
        assert_eq!(steal, old);
        assert_eq!(variants[variant], expected);
        voice.tick += 1;
        assert_eq!(pool.admit(voice.clone(), &variants, seed), Cooldown);
        voice.tick += 1;
    }
    voice.distance += 1.;
    assert_eq!(pool.admit(voice.clone(), &variants, seed), Refused);
    pool.cancel(emitter);
    assert!(pool.voices().is_empty());
    voice.layer.variant = Some("b".into());
    assert_eq!(
        pool.admit(voice.clone(), &variants, seed),
        Play {
            variant: 1,
            steal: None
        }
    );
    pool.cancel(emitter);
    voice.layer.concurrency = 24;
    voice.layer.cooldown_ticks = 0;
    let mut steals = 0;
    for i in 1..=40 {
        voice.id = world.spawn_empty().id();
        if i == 40 {
            voice.layer.priority -= 1;
        }
        match pool.admit(voice.clone(), &variants, seed) {
            Play { steal, .. } => steals += usize::from(steal.is_some()),
            Refused if i == 40 => (),
            other => panic!("{other:?}"),
        }
    }
    assert_eq!((pool.voices().len(), steals), (24, 15));
}

#[test]
fn capsule_travel() {
    use ashfox_bevy::foundation::regional::{spatial::*, *};
    use serde_json::{Value, from_str, from_value};
    let data: Value = from_str(include_str!("../../spec/regionalVectors.json")).unwrap();
    let mut s = data["spatial"].clone();
    s["body"]["boxes"] = data["control"]["boxes"].clone();
    let b = read_spatial(s["body"].to_string().as_bytes()).unwrap();
    let (mut w, mut allowance) = SpatialWorld::new(
        from_value(s["revision"].clone()).unwrap(),
        1.,
        64,
        Default::default(),
    )
    .unwrap();
    let tile = w.request(TileKey::new(0, 0, 0));
    assert!(w.publish(tile.prepare(&[Instance::new("e".into(), &b, Frame::IDENTITY)])));
    let mut reader = SpatialReader {
        world: &w,
        scratch: &mut w.scratch(),
        allowance: &mut allowance,
    };
    let profile = CapsuleConfig {
        height: 1.75,
        radius: 0.25,
        step_height: 0.5,
        min_ground_y: 0.7,
        gravity: 10.,
        jump_speed: 4.,
        water_drag: 2.,
        buoyancy: 1.5,
    };
    let min = DVec3::new(0.5, 0., 0.5);
    let goal = min + 2. * DVec3::X;
    let mut nav = Navigation::new(
        NavigationWindow {
            min,
            top: 4.,
            pitch: 1.,
            width: 5,
            depth: 1,
        },
        profile,
    );
    let field = nav.request(goal, None);
    let single = nav.request(goal, Some(min));
    let beyond = nav.request(goal + 2. * DVec3::X, Some(min));
    nav.advance(&mut reader, 1, None);
    assert_eq!(nav.route(single, None).status(), NavigationStatus::Pending);
    nav.advance(&mut reader, 20, None);
    let route = nav.route(field, Some(min));
    assert_eq!(route.status(), NavigationStatus::Path);
    assert_eq!(route.points(), &[min, DVec3::new(1.5, 0.5, 0.5), goal]);
    assert_eq!(nav.route(single, None).points(), route.points());
    #[cfg(feature = "client")]
    {
        use gameplay::debug::*;
        let mut scene = World::new();
        scene.init_resource::<Assets<Mesh>>();
        scene.init_resource::<Assets<StandardMaterial>>();
        let mut debug = GameplayDebug::default();
        let view = GameplayInspection {
            layers: &[DebugLayer::Links],
            selection: Some(&["walk"]),
            revision: w.revision(),
            observer: min,
            origin: min,
            distance: 1.,
            visits: 3,
            segments: 4,
        };
        let links = || {
            route
                .points()
                .windows(2)
                .map(|p| ("walk", GameplaySample::Link(p[0], p[1])))
        };
        let stats = debug.update(&mut scene, Some(&view), links);
        assert_eq!((stats.draws, stats.visits, stats.segments), (1, 2, 1));
        assert_eq!(scene.resource::<Assets<Mesh>>().len(), 1);
        let off = debug.update(&mut scene, None, || -> [(&str, GameplaySample); 0] {
            panic!()
        });
        assert_eq!(off, DebugStats::default());
        assert!(scene.resource::<Assets<Mesh>>().is_empty());
        assert!(scene.resource::<Assets<StandardMaterial>>().is_empty());
    }
    assert_eq!(nav.route(beyond, None).status(), NavigationStatus::Partial);
    let mut combat = Combat::default();
    let scout = AshfoxInstance {
        key: AssetKey::new("scout").unwrap(),
        owner: 1,
    };
    let release = CombatCue {
        instance: scout.clone(),
        generation: 1,
        cycle: 0,
        event_id: "fire".into(),
        semantic: CueSemantic::ProjectileRelease,
        edge: CueEdge::Point,
        time: 0.25,
        end_seconds: 1.,
    };
    let shot = CombatShot::Ballistic(
        DVec3::new(1., 1., 0.5),
        DVec3::X * 2000.,
        DVec3::NEG_Y * 10.,
        0.02,
        0.01,
    );
    let actor = CombatBody {
        instance: &scout,
        equipment: &[],
        attacks: &[],
        hurt: &[],
    };
    combat.cue(release, Some(shot), false);
    let mut hits = vec![];
    assert!(combat.step(0., 1., &[actor], Some(&mut reader), |h| {
        hits.push((h.time, h.normal));
        false
    }));
    assert_eq!(hits.len(), 1);
    assert!((hits[0].0 - 0.25099).abs() < 1e-7);
    assert_eq!(hits[0].1, DVec3::NEG_X);
    let mut input = PlayerInput::default();
    input.inject("jump", 1.);
    input.inject("jump", 1.);
    assert_eq!(input.drain().count(), 1);
    assert_eq!(input.drain().count(), 0);
    use ux::{focus::*, grid::Event};
    let mut focus = InputFocus::new("back", "aim", AimMode::Hold);
    for key in ["aim", "bag", "fire", "back", "back"] {
        input.inject(key, 1.);
        input.inject(key, 0.);
    }
    let mut owners = vec![];
    focus.drain(&mut input, "player", |f, r| {
        if r.event.phase != ux::grid::Phase::Press {
            return;
        }
        owners.push(r.owner);
        match r.event.action.as_str() {
            "aim" => assert!(f.aiming),
            "bag" => {
                f.push(InputLayer::new(LayerKind::Modal, "bag"));
                f.update(&Event::Focus {
                    control: "slot".into(),
                });
            }
            "fire" => {
                f.push(InputLayer::new(LayerKind::Text, "name"));
            }
            "back" if f.cursor() => assert_eq!(f.target(), Some("slot")),
            _ => {}
        }
    });
    assert_eq!(owners, ["gameplay", "gameplay", "bag", "name", "bag"]);
    assert!(focus.playing() && !focus.aiming);
    use ux::{
        grid::Frame as GridFrame,
        workflows::{ContainerId, ContainerPair, TakeReason},
    };
    let grid_data: serde_json::Value =
        serde_json::from_str(include_str!("../src/ux/grid/traces.json")).unwrap();
    let mut frame = grid_data["frame"].clone();
    let slots = &grid_data["slots"];
    frame["snapshot"] = serde_json::json!([slots["a-start"], slots["b-start"]]);
    let id = |r: &str| ContainerId {
        resource: r.into(),
        generation: 1,
    };
    let chest = id("chest");
    let harbor: serde_json::Value =
        serde_json::from_str(include_str!("../examples/harbor.json")).unwrap();
    let mut stores = ContainerPair::new("quay", id("bag"), chest.clone());
    for (tick, control, action) in [(1, "stock", "secondary"), (2, "bag", "primary")] {
        let mut f: GridFrame = serde_json::from_value(harbor["grid"].clone()).unwrap();
        f.tick = tick;
        f.viewport.scale = tick as f64;
        f.events = serde_json::from_value(serde_json::json!([
            {"kind":"focus","control":control},
            {"kind":"action","device":"local","edge":tick,"action":action,"phase":"activate"}
        ]))
        .unwrap();
        let step = stores.step(&mut f, Some(&chest), None);
        assert_eq!(step.consumed, [action]);
        assert_eq!(step.focus.as_deref(), Some(control));
        if tick == 1 {
            assert_eq!(step.ghost.unwrap().quantity, 4);
        } else {
            let order = serde_json::json!(step.requests);
            assert_eq!(order[0]["requestId"], 1);
            assert_eq!(order[0]["command"]["legs"][0]["quantity"], 4);
            assert_eq!(order[0]["command"]["legs"][0]["endpoint"]["slot"], "bag");
        }
    }
    let mut pair = ContainerPair::new("pair", id("bag"), chest.clone());
    for tick in 0..3 {
        frame["tick"] = serde_json::json!(tick);
        frame["events"] = serde_json::json!([]);
        if tick == 1 {
            frame["snapshot"][0]["quantity"] = serde_json::json!(8);
            frame["snapshot"][1]["quantity"] = serde_json::json!(3);
            frame["events"] = serde_json::json!([{"kind":"result","view":"pair","resource":"chest","generation":1,"requestId":1,"status":"accepted"}]);
        }
        let mut f: GridFrame = serde_json::from_value(frame.clone()).unwrap();
        let step = pair.step(
            &mut f,
            (tick != 2).then_some(&chest),
            (tick == 0).then_some(&["b".into()]),
        );
        assert_eq!(step.requests.len(), usize::from(tick == 0));
    }
    assert!(pair.closed());
    let outcome = &pair.outcomes[0];
    assert_eq!(
        (outcome.moved, outcome.remaining, outcome.reason),
        (3, 3, Some(TakeReason::Capacity))
    );
    use ux::feedback::*;
    let mut hud = Feedback::new(50);
    for id in [2, 1, 2] {
        hud.pickup(id, 0, "ore", 1)
    }
    let mut frame: FeedbackFrame = serde_json::from_value(serde_json::json!({
        "tick":1,"yaw":0,"health":1,"threshold":0.2,
        "viewport":{"width":320,"height":480,"scale":1,"insets":[8,12,8,16]},
        "status":[{"id":"air","stack":1,"priority":2,"expires":2}]
    }))
    .unwrap();
    hud.hit(3, 0, [-1., 1.], 1.);
    let first = hud.present(&frame);
    assert_eq!((first.pickups[0].stack, first.status.len()), (2, 1));
    frame.tick = 2;
    frame.yaw = std::f64::consts::PI;
    let turned = hud.present(&frame);
    assert!(turned.status.is_empty() && first.hits[0].x < 160. && turned.hits[0].x > 160.);
    let mut entry = TextEntry::new("chat");
    input.inject("walk", 1.);
    focus.drain(&mut input, "player", |_, _| {});
    entry.open(&mut focus, TextMode::Chat, "항");
    #[cfg(feature = "client")]
    {
        let window = Entity::PLACEHOLDER;
        entry.ime(
            &mut focus,
            &bevy::window::Ime::Commit {
                window,
                value: "구".into(),
            },
        );
        input.inject("send", 1.);
        input.inject("send", 0.);
        focus.drain(&mut input, "player", |f, r| {
            assert!(entry.route(f, &r, Some(Edit::Submit)).is_none());
        });
        entry.finish_frame(&mut focus);
    }
    #[cfg(not(feature = "client"))]
    entry.insert(&focus, "구");
    entry.insert(&focus, "👩‍🚀");
    for (key, edit) in [
        ("erase", Edit::Backspace),
        ("send", Edit::Submit),
        ("recall", Edit::Previous),
    ] {
        input.inject(key, 1.);
        input.inject(key, 0.);
        let mut command = Some(edit);
        focus.drain(&mut input, "player", |f, r| {
            if let Some(intent) = entry.route(f, &r, command.take()) {
                assert_eq!(intent.text, "항구");
                entry.open(f, TextMode::Chat, "");
            }
        });
    }
    assert_eq!(entry.line().0, "항구");
    entry.dispose(&mut focus);
    assert_eq!(focus.axis(&input, "walk"), 0.);
    let mut view = GameplayView::new(
        "scout".into(),
        ViewLimits {
            min_pitch: -1.5,
            max_pitch: 1.5,
            min_distance: 1.,
            max_distance: 8.,
            head_radius: 0.5,
        },
    );
    let mut frame = ViewFrame {
        mode: GameplayMode::Shoulder,
        pivot: DVec3::new(1., 1., 0.5),
        eye: None,
        yaw: std::f64::consts::FRAC_PI_2,
        pitch: 0.,
        distance: 4.,
        shoulder: 0.,
        aim: 0.,
        fov: 60.,
        aim_fov: 40.,
        cursor: None,
        target: None,
        cut: false,
    };
    for cut in [true, false] {
        let pose = view.update(&mut reader, frame, 0.02, 0.1, 2.).unwrap();
        assert_eq!(pose.camera_cut, cut);
        assert!((2.8..2.84).contains(&pose.position.x));
    }
    frame.mode = GameplayMode::Overhead;
    let pose = view.update(&mut reader, frame, 0.02, 0.1, 2.).unwrap();
    assert!(pose.occluded && (pose.position.x - 5.).abs() < 1e-9);
    let epoch = reader.world.epoch();
    let mut motion = CapsuleMotion::new(DVec3::new(0.5, 30., 0.5));
    let mut control = CapsuleControl::new(profile, None);
    for v in [DVec3::X * 0.6, DVec3::NEG_Y * 6000.] {
        control.step(
            &mut reader,
            epoch,
            &mut motion,
            Default::default(),
            CapsuleTravel::Host(v),
            1. / 60.,
        );
        assert_eq!(motion.status, "ok");
    }
    assert_eq!(reader.world.epoch(), epoch);
    assert!(motion.position.distance(DVec3::new(0.51, 0., 0.5)) < 1e-9);
    assert!(motion.rejected.y < 0. && motion.ground_id.is_some());
    let mut interactions = Interactions::default();
    let target = AshfoxInstance {
        key: AssetKey::new("token").unwrap(),
        owner: 1,
    };
    let cmd = InteractionCommand {
        actor: scout.clone(),
        target: target.clone(),
        sequence: 1,
        expected_revision: 0,
        action: InteractionAction::Use,
    };
    let mut scratch = w.scratch();
    let events = interactions
        .step(
            &mut w,
            &mut scratch,
            &mut allowance,
            InteractionStep {
                tick: 1,
                views: &[InteractionView {
                    actor: scout.clone(),
                    eye: frame.pivot,
                    forward: DVec3::X,
                    reach: 2.,
                    min_cosine: 0.9,
                }],
                targets: &[Interactable {
                    target,
                    point: frame.pivot + DVec3::X,
                    prompt: "Take".into(),
                    occupied: false,
                    exclusive: true,
                    leaf: None,
                    passage: None,
                }],
                bodies: &[],
                commands: &[cmd.clone(), cmd],
                permit: &|_| true,
            },
        )
        .unwrap();
    assert_eq!(events.results[0].status, InteractionStatus::Accepted);
    assert_eq!(events.results[1].status, InteractionStatus::Stale);
    let mut app = build_server_app(AssetPlugin::default());
    app.insert_resource(w).update();
    let w = app.world_mut();
    let root = w.spawn(Transform::from_xyz(0.5, 0., 0.5)).id();
    let mut map = w.resource_mut::<IM>();
    let scout = map.adopt(AssetKey::new("scout").unwrap(), root);
    map.command(&scout, Ready);
    let motor = CapsuleMotor::new(profile, &scout);
    w.entity_mut(root).insert(motor);
    w.run_schedule(FixedUpdate);
    let trace: Vec<[f64; 4]> = from_value(data["control"]["trace"].clone()).unwrap();
    for [dx, x, y, id] in trace {
        w.get_mut::<EntityPose>(root).unwrap().travel = Some(LocalTravel {
            translation: DVec3::X * dx,
            radians: 0.,
        });
        w.run_schedule(FixedUpdate);
        let r = w.get::<CapsuleMotor>(root).unwrap().motion().unwrap();
        assert!(w.get::<EntityPose>(root).unwrap().travel.is_none());
        assert_eq!(
            w.get::<Transform>(root).unwrap().translation,
            r.position.as_vec3()
        );
        assert!(r.position.distance(DVec3::new(x, y, 0.5)) < 1e-9);
        assert!((r.actual.x + r.rejected.x - dx).abs() < 1e-9);
        assert_eq!(r.ground_id.as_deref().unwrap(), format!(r#"["e",{id}]"#));
        assert_eq!(r.status, if dx == 100. { "unknown" } else { "ok" });
    }
}
