//! Bevy 0.20.1 masked layers, cue parity, sockets, and handle-sharing contract test.
use ashfox_bevy_animation::*;
use ashfox_bevy_foundation::{AssetKey, SocketId};
use bevy::animation::{AnimatedBy, AnimationPlayer, AnimationTargetId, graph::AnimationGraph};
use bevy::math::Vec3;
use bevy::transform::components::Transform;
use bevy::{app::App, asset::*, ecs::prelude::*, ecs::system::RunSystemOnce, time::Time};
use std::time::Duration;

#[derive(Resource, Default)]
struct Log(Vec<String>);
type AQ<'w, 's> = Query<'w, 's, (&'static mut A, &'static mut AnimationPlayer)>;
use ashfox_bevy_animation::AshfoxAnimationActor as A;

#[derive(serde::Deserialize)]
struct Trace {
    travel: TravelCurve,
    deltas: Vec<(f64, u64, f64, f64, f64, f64, f64)>,
    cues: Vec<CueRecord>,
    steps: Vec<(String, f32, String)>,
}
fn clip(row: &str) -> ClipSpec {
    let p: Vec<&str> = row.split('|').collect();
    let duration: f32 = p[1].parse().unwrap();
    let x = if p[0] == "full_a" {
        1.0
    } else if p[0] == "full_b" {
        2.0
    } else {
        0.0
    };
    let cues = p[5]
        .split(',')
        .filter(|s| !s.is_empty())
        .enumerate()
        .map(|(i, c)| {
            let (n, t) = c.split_once('@').unwrap();
            let phase = t.parse::<f64>().unwrap() / f64::from(duration);
            serde_json::from_value(serde_json::json!({
                "eventId": i.to_string(), "name": n, "semantic": "event",
                "kind": "event", "phase": phase, "edge": "point"
            }))
            .unwrap()
        });
    let purpose = Some(serde_json::from_value(serde_json::json!(p[3])).unwrap());
    use ClipMode::{Loop, Once};
    let mode = if p[2] == "1" { Loop } else { Once };
    ClipSpec {
        id: format!("track_{}", p[0]),
        actions: vec![p[0].into()],
        duration,
        mode,
        purpose,
        target_joints: p[4].split(',').map(Into::into).collect(),
        travel: None,
        cues: cues.collect(),
        tracks: [evaluation::Track::linear(
            1,
            evaluation::Path::Translation,
            [(0., (Vec3::X * x).extend(0.))],
        )
        .unwrap()]
        .into(),
    }
}

fn step(app: &mut App, dt: f32) -> String {
    let secs = Duration::from_secs_f32(dt);
    app.world_mut().resource_mut::<Time>().advance_by(secs);
    app.update();
    std::mem::take(&mut app.world_mut().resource_mut::<Log>().0).join(",")
}

#[test]
fn parity_layers_cues_rejection_sockets_and_1000_handles() {
    use bevy::prelude::{GlobalTransform, TransformPlugin};
    let mut scene = App::new();
    scene.add_plugins(TransformPlugin);
    let w = scene.world_mut();
    w.init_resource::<Log>();
    let root = w.spawn_empty().id();
    w.add_observer(
        move |e: On<AshfoxAnimationCue>,
              mut log: ResMut<Log>,
              mut transforms: Query<&mut Transform>| {
            assert_eq!((e.instance, e.target), (root, Some(root)));
            let expected = match log.0.len() / 2 {
                0 => None,
                1 => Some(Transform::from_xyz(1., 0., 0.)),
                _ => Some(Transform::from_xyz(5., 0., 0.).with_scale(Vec3::splat(2.))),
            };
            assert_eq!(e.world_position, expected.map(|t| t.translation));
            assert_eq!(e.world_transform, expected.map(GlobalTransform::from));
            if log.0.len() == 4 {
                transforms.get_mut(root).unwrap().translation = Vec3::ZERO;
            }
            log.0.push(e.name.clone());
        },
    );
    let part = w.spawn(Transform::default()).id();
    let states = r#"{"initial":2,"parts":[{"joint":"panel","motion":"slide_x"}],
    "poses":[{"name":"a","code":2,"values":[0]},{"name":"b","code":5,"values":[8]}],
    "transitions":[{"from":2,"to":5,"duration":0.25,"cues":[{"kind":"sound","name":"hit"},{"kind":"vfx","name":"spark"}]}]}"#;
    let table = std::sync::Arc::new(serde_json::from_str(states).unwrap());
    let bind = |w: &mut World| {
        AshfoxStateBinding::bind(w, root, std::sync::Arc::clone(&table), |_| Some(part)).unwrap()
    };
    let mut model = bind(w);
    assert!(model.change(w, 5));
    model.update(w, 0.125);
    let x = |w: &World| w.get::<Transform>(part).unwrap().translation.x;
    assert_eq!(x(w), 0.25);
    assert!(!model.change(w, 5) && !model.change(w, 7));
    assert!(model.change(w, 2));
    model.update(w, 2.);
    assert_eq!(x(w), 0.);
    model.seek(w, 5);
    assert_eq!(x(w), 0.5);
    let mut rebound = bind(w);
    assert_eq!(x(w), 0.);
    rebound.seek(w, 5);
    assert_eq!(x(w), 0.5);
    let parent = w.spawn(Transform::IDENTITY).id();
    w.entity_mut(root)
        .insert((Transform::from_xyz(1., 0., 0.), ChildOf(parent)));
    w.run_schedule(bevy::app::PostUpdate);
    let baseline = w.get::<GlobalTransform>(root).unwrap();
    assert_eq!(baseline.translation(), Vec3::X);
    assert!(rebound.seek(w, 2) && rebound.change(w, 5));
    w.entity_mut(parent)
        .insert(Transform::from_xyz(3., 0., 0.).with_scale(Vec3::splat(2.)));
    assert!(rebound.seek(w, 2) && rebound.change(w, 5));
    assert_eq!(w.resource::<Log>().0, ["hit", "spark"].repeat(3));
    let pack = serde_json::json!({"format":"ashfox-game-assets","version":1,"assets":[{
        "id":"gate","kind":"model","model":"gate.glb","coordinateSystem":"gltf2",
        "colliders":{"aabb":{"max":[0.25,0.3125,0.1875],"min":[-0.25,0,-0.1875]},"colliders":[],"profile":"prop"},
        "unitsPerMeter":1,"clips":[],"requiredExtensions":[],"states":serde_json::from_str::<serde_json::Value>(states).unwrap(),
        "files":[{"path":"gate.glb","sha256":"abc","byteLength":1}]
    }]});
    let error = ashfox_bevy_foundation::assets::game::parse_game_manifest(
        pack.to_string().as_bytes(),
        &"manifest.json".into(),
    )
    .unwrap_err()
    .to_string();
    assert!(
        error.contains("gate a -> b: unresolved one-shot sound hit"),
        "{error}"
    );
    use ashfox_bevy_foundation::assets::game::parse_game_manifest;
    use ashfox_pose::{Mat4, Pose, hitzones_at, match_zone, read_document};
    use serde_json::{from_value, json};
    let mut pack = pack;
    pack["assets"][0].as_object_mut().unwrap().remove("states");
    let rig = json!({"nodes":[{"extras":{"ashfox":{"id":"head"}}}]});
    let sphere = json!({"id":"head","bone":"head","tag":"crit","shape":"sphere","radius":1,
        "multiplier":2,"center":[0,0,0],"localCenter":[0,0,0]});
    let mut bare = sphere.clone();
    bare.as_object_mut().unwrap().remove("radius");
    let mut capsule = sphere.clone();
    capsule["shape"] = json!("capsule");
    let mut cube = bare.clone();
    cube["shape"] = json!("box");
    cube["size"] = json!([1, 0, 1]);
    for (zones, bad) in [
        (json!([sphere]), None),
        (json!([bare]), Some(0)),
        (json!([capsule]), Some(0)),
        (json!([cube]), Some(0)),
        (json!([sphere, sphere]), Some(1)),
    ] {
        pack["assets"][0]["colliders"]["hitzones"] = zones.clone();
        let manifest = parse_game_manifest(pack.to_string().as_bytes(), &"manifest.json".into());
        let pose = read_document(&rig, &[], from_value(zones).unwrap());
        for error in [manifest.err().map(|e| e.to_string()), pose.err()] {
            assert_eq!(error.is_some(), bad.is_some(), "{error:?}");
            if let Some(i) = bad {
                assert!(error.unwrap().contains(&format!("hitzones[{i}]")));
            }
        }
    }
    let mut body = sphere.clone();
    body["id"] = json!("body");
    body["multiplier"] = json!(1);
    for (x, scale, width) in [
        (0., 0.3, 0.002),
        (2346., 1., 0.002),
        (2346., 0.3, 0.002),
        (9234., 0.3, 0.01),
    ] {
        cube["size"] = json!([width, width, width]);
        let rig = read_document(&rig, &[], from_value(json!([body, cube])).unwrap()).unwrap();
        let pose = Pose::from_world(&rig, vec![Mat4::IDENTITY]).unwrap();
        let world = Mat4::from_translation(Vec3::X * x) * Mat4::from_scale(Vec3::splat(scale));
        let zones = hitzones_at(&pose, world).unwrap();
        let center = zones[1].transform.w_axis.truncate();
        let pick = |p| match_zone(&zones, None, None, Some(p));
        assert_eq!(pick(center), Some(1), "{x} {scale}");
        assert_eq!(pick(center + Vec3::X * 0.1), Some(0));
    }
    for (r, outside) in [(0.001, 0.003), (1., 1.000001), (2e19, 3e19)] {
        for (mut zone, cap) in [(sphere.clone(), false), (capsule.clone(), true)] {
            zone["radius"] = json!(r);
            if cap {
                zone["height"] = json!(4. * r);
            }
            let rig = read_document(&rig, &[], from_value(json!([body, zone])).unwrap()).unwrap();
            let pose = Pose::from_world(&rig, vec![Mat4::IDENTITY]).unwrap();
            let zones = hitzones_at(&pose, Mat4::IDENTITY).unwrap();
            let hit = |p| match_zone(&zones[1..], None, None, Some(p));
            for axis in [Vec3::X, Vec3::Y, -Vec3::Y] {
                let offset = if cap && axis.y != 0. { r as f32 } else { 0. };
                let hits = [r as f32 / 2., r as f32, outside].map(|d| hit(axis * (offset + d)));
                assert_eq!(hits, [Some(0), Some(0), None], "{zone} {axis}");
            }
            if r == 0.001 {
                for (x, scale) in [(10000., 1.), (0., 0.3), (10000., 0.3)] {
                    let world =
                        Mat4::from_translation(Vec3::X * x) * Mat4::from_scale(Vec3::splat(scale));
                    let zones = hitzones_at(&pose, world).unwrap();
                    let center = zones[1].transform.w_axis.truncate();
                    let pick = |p| match_zone(&zones, None, None, Some(p));
                    assert_eq!(pick(center), Some(1));
                    assert_eq!(pick(center + Vec3::X * 0.01), Some(0));
                }
            }
        }
    }
    let asset = &mut pack["assets"][0];
    asset["colliders"]["hitzones"] = json!([]);
    asset["crowd"] = json!({"schemaVersion":2,"boneCount":4,"texelsPerBone":3,
        "width":12,"height":8,"fps":30,"format":"rgba16f","texture":"hero.bin","meta":"hero.json",
        "clips":{"idle":{"id":0,"clipId":"i","durationSeconds":0.25,"loop":"loop"}}});
    for (start, frames, valid) in [
        (0, 8, true),
        (0, 9, false),
        (1, 8, false),
        (0, 0, false),
        (u64::MAX, 1, false),
        (7, 1, true),
    ] {
        let crowd = &mut pack["assets"][0]["crowd"];
        crowd["clips"]["idle"]["startRow"] = json!(start);
        crowd["clips"]["idle"]["frameCount"] = json!(frames);
        let mut sidecar = crowd.as_object().unwrap().clone();
        sidecar.remove("texture");
        sidecar.remove("meta");
        let bytes = serde_json::to_vec(&sidecar).unwrap();
        let bat = ashfox_bevy_foundation::assets::game::BatMetadata::read(&bytes);
        assert_eq!(bat.is_ok(), valid, "{bat:?}");
        let result = parse_game_manifest(pack.to_string().as_bytes(), &"manifest.json".into());
        assert_eq!(result.is_ok(), valid, "{start}+{frames}: {result:?}");
    }
    pack["assets"][0]["crowd"]["boneCount"] = json!(u64::MAX);
    let error =
        parse_game_manifest(pack.to_string().as_bytes(), &"manifest.json".into()).unwrap_err();
    assert!(error.to_string().contains(".crowd.width"));
    let mut app = App::new();
    app.init_resource::<Time>().init_resource::<Log>();
    app.add_plugins((AssetPlugin::default(), AshfoxAnimationPlugin));
    app.add_observer(
        |e: On<AshfoxAnimationCue>,
         mut l: ResMut<Log>,
         q: Query<&A>,
         graphs: Res<AshfoxGraphCache>| {
            if e.cue.clip.as_ref() == "track_timeline" {
                assert!(e.generation > 0 && e.instance != Entity::PLACEHOLDER);
                let reason = e.reason.map(|r| format!(":{r:?}")).unwrap_or_default();
                l.0.push(
                    format!("{}:{}:{:?}{reason}", e.cue.cycle, e.event_id, e.cue.edge)
                        .to_lowercase(),
                );
                return;
            }
            let s = graphs
                .get(q.get(e.instance).unwrap().graph_key())
                .unwrap()
                .schema
                .layer_name(e.layer)
                .unwrap();
            l.0.push(format!("{s}:{}:{}@{}", e.cue.cycle, e.name, e.time));
        },
    );
    let mut root = JointDef::new("root");
    root.binding.masks = vec![
        PoseMask::new("base", &["root", "pelvis", "left_leg"]),
        PoseMask::new("upper", &["chest", "right_arm", "weapon", "fin"]),
    ];
    let bi = SkeletonSchema::new(vec![
        root,
        JointDef::new("pelvis"),
        JointDef::new("left_leg"),
        JointDef::new("chest"),
        JointDef::new("right_arm"),
        JointDef::new("weapon"),
        JointDef::new("fin"),
        JointDef::new("tip"),
    ])
    .unwrap();
    let base = bi.layer("base").unwrap();
    let upper = bi.layer("upper").unwrap();
    let full = ActorLayer::FULL;
    // Shared rows (mirrored in packages/engine-core/tests/project/actorLayers.test.ts).
    let rows = "cut|1|0|action|pelvis|one@0.01,two@0.02;walk|1|1|stride|pelvis,left_leg|footstep_l@0.4,footstep_r@0.9;run|0.8|1|symmetric_stride|pelvis,left_leg|footstep_l@0.32,footstep_r@0.72;slash|0.7|0|action|chest,right_arm,weapon|hitstop@0.42,melee_slash@0.42;finish|0.6|0|collapse|pelvis,chest|collapse_end@0.5;bad_upper|0.5|0|action|left_leg|;timeline|1|1|stride|pelvis|;rep|0.7|0|action|chest|impact@0.42,impact@0.42;full_a|1|1|action|pelvis,chest|;full_b|1|1|action|pelvis,chest|";
    let fixture: Trace = serde_json::from_str(include_str!("../../../spec/timeline.json")).unwrap();
    for (from, wraps, to, x, y, z, yaw) in fixture.deltas {
        let step = fixture.travel.delta(from, wraps, to).unwrap();
        assert!(step.translation.distance(bevy::math::DVec3::new(x, y, z)) < 1e-12);
        assert!((step.radians - yaw).abs() < 1e-12);
    }
    let mut sp: Vec<_> = rows.split(';').map(clip).collect();
    let timeline = sp.iter_mut().find(|c| c.id == "track_timeline").unwrap();
    timeline.cues = fixture.cues;
    timeline.travel = Some(fixture.travel.into());
    let w = app.world_mut();
    let k = w.resource_scope(|wd, mut c: Mut<AshfoxGraphCache>| {
        c.register_archetype(AssetKey::new("b").unwrap(), bi, sp, &mut wd.resource_mut())
            .unwrap()
    });
    let id = w
        .resource::<AshfoxGraphCache>()
        .get(&k)
        .unwrap()
        .handle
        .id();
    let bone = w.spawn(Transform::from_xyz(1.0, 2.0, 3.0)).id();
    let (socket, mut map) = (SocketId::new("main_hand").unwrap(), AshfoxSocketMap::new());
    map.insert(socket.clone(), bone);
    let gh = shared_actor_graph_handle(&mut w.resource_mut(), &k).unwrap();
    let a = w
        .spawn((
            AshfoxAnimationActor::new(k.clone()),
            AnimationPlayer::default(),
            gh,
            map,
        ))
        .id();
    let pelvis = w
        .spawn((
            Transform::IDENTITY,
            AnimationTargetId::from_iter(["pelvis"]),
            AnimatedBy(a),
        ))
        .id();
    let att = (a, socket, Transform::IDENTITY);
    let bl = w
        .spawn(AshfoxSocketAttachment {
            host: att.0,
            socket: att.1,
            local_transform: att.2,
        })
        .id();
    let stop = |app: &mut App| {
        app.world_mut()
            .run_system_once(move |mut q: AQ| {
                let (mut x, mut p) = q.get_mut(a).unwrap();
                x.stop(&mut p);
            })
            .unwrap()
    };
    let st = |w: &App| w.world().get::<A>(a).unwrap().layer_state(base);
    let play_on = |a, w: &mut App, n: &str, l, td, pm, wt| {
        let (nm, lp) = (n.trim_end_matches('+').to_owned(), n.ends_with('+'));
        let o = PlayOptions {
            layer: l,
            looping: lp.then_some(true),
            transition_duration: td,
            extract_travel: nm == "timeline",
            phase_match: pm,
            weight: wt,
            ..Default::default()
        };
        let sys = move |mut q: AQ, c: Res<AshfoxGraphCache>| {
            let (mut x, mut p) = q.get_mut(a).unwrap();
            if nm == "seek" {
                return x.seek_layer(l, td, &mut p);
            }
            if td < -9.0 {
                return x.stop_layer(l, 0.0, &mut p);
            }
            if nm.is_empty() {
                let mut cues = Vec::new();
                x.advance(a, td, &mut p, &mut cues);
                assert!(cues.is_empty());
                return Ok(());
            }
            x.play(&nm, o.clone(), &c, &mut p)
        };
        w.world_mut().run_system_once(sys).unwrap()
    };
    let pl = |w: &mut App, n: &str, l, td, pm, wt| play_on(a, w, n, l, td, pm, wt);
    for (weight, winner, rate) in [(0., "full_b", 1.), (1., "full_a", 2.)] {
        for advance in [false, true] {
            stop(&mut app);
            app.world_mut()
                .run_system_once(move |mut q: AQ, cache: Res<AshfoxGraphCache>| {
                    let (mut actor, mut player) = q.get_mut(a).unwrap();
                    let opts = PlayOptions {
                        layer: full,
                        weight: 1. - weight,
                        priority: 10,
                        time_scale: 2.,
                        ..Default::default()
                    };
                    actor.play("full_a", opts, &cache, &mut player).unwrap();
                    actor.controls.aim.x = 7.;
                    actor
                        .set_layer_weight(full, weight, 0., &mut player)
                        .unwrap();
                })
                .unwrap();
            if advance {
                step(&mut app, 0.01);
            }
            pl(&mut app, "full_b", full, 0., false, 1.).unwrap();
            let actor = app.world().get::<A>(a).unwrap();
            assert_eq!(actor.controls.aim.x, 7. * weight);
            let live = actor.layer_state(full);
            assert_eq!(
                (live.clip.as_deref(), live.time_scale),
                (Some(winner), rate)
            );
        }
    }
    stop(&mut app);
    pl(&mut app, "cut", full, 0., false, 1.).unwrap();
    assert_eq!(step(&mut app, 0.01), "full:0:one@0.01");
    let cut = app.world().get::<A>(a).unwrap().action_position().unwrap();
    stop(&mut app);
    pl(&mut app, "cut", full, 0., false, 1.).unwrap();
    app.world_mut()
        .run_system_once(move |mut q: AQ| {
            let (mut actor, mut player) = q.get_mut(a).unwrap();
            actor.resume_position(cut, &mut player).unwrap();
        })
        .unwrap();
    assert_eq!(step(&mut app, 0.01), "full:0:two@0.02");
    stop(&mut app);
    pl(&mut app, "walk", base, 0.0, true, 1.0).unwrap();
    assert_eq!(step(&mut app, 0.5), "base:0:footstep_l@0.4");
    assert_eq!(
        app.world().get::<ChildOf>(bl).map(ChildOf::parent),
        Some(bone)
    );
    pl(&mut app, "slash", upper, 0.0, true, 1.0).unwrap();
    assert!(
        app.world_mut()
            .get_mut::<A>(a)
            .unwrap()
            .crowd_cursor("walk")
            .is_none()
    );
    assert_eq!(
        step(&mut app, 0.45),
        "base:0:footstep_r@0.9,upper:0:hitstop@0.42,upper:0:melee_slash@0.42"
    );
    assert!(
        step(&mut app, 0.1).is_empty()
            && st(&app).cycle == 1
            && (st(&app).time - 0.05).abs() < 1e-4
    );
    pl(&mut app, "run", base, 0.2, true, 1.0).unwrap();
    assert!((st(&app).time - 0.04).abs() < 1e-4 && step(&mut app, 0.1).is_empty());
    assert!(st(&app).outgoing_clip.as_deref() == Some("walk") && step(&mut app, 0.1).is_empty());
    let l7 = "base:0:footstep_l@0.32,base:0:footstep_r@0.72,base:1:footstep_l@0.32,base:1:footstep_r@0.72,base:2:footstep_l@0.32,base:2:footstep_r@0.72,base:3:footstep_l@0.32";
    assert!(st(&app).outgoing_clip.is_none() && step(&mut app, 2.5) == l7);
    pl(&mut app, "walk", base, 0.0, false, 1.0).unwrap();
    assert_eq!(st(&app).time, 0.0);
    stop(&mut app);
    pl(&mut app, "timeline", base, 0., false, 1.).unwrap();
    assert_eq!(step(&mut app, 0.25), "0:start:point,0:a:open");
    let mut motion = app
        .world_mut()
        .get_mut::<A>(a)
        .unwrap()
        .crowd_cursor("timeline")
        .unwrap();
    let mut edges = Vec::new();
    motion.advance(a, 2.25, &mut edges);
    assert_eq!(motion.cycle(), 2);
    assert_eq!(motion.take_travel().unwrap().translation.y, 2.5);
    assert!(motion.take_travel().is_none());
    assert_eq!(
        edges
            .iter()
            .map(|e| format!("{}:{}:{:?}", e.cue.cycle, e.event_id, e.cue.edge).to_lowercase())
            .collect::<Vec<_>>()
            .join(" "),
        fixture.steps[2].2
    );
    pl(&mut app, "timeline", base, 0., false, 1.).unwrap();
    app.world_mut()
        .run_system_once(move |mut q: AQ| {
            let (mut actor, mut player) = q.get_mut(a).unwrap();
            actor.resume_action("timeline", motion.clone(), &mut player);
        })
        .unwrap();
    stop(&mut app);
    assert_eq!(step(&mut app, 0.), "2:b:close:interrupt");
    pl(&mut app, "timeline", base, 0., false, 1.).unwrap();
    for (op, value, expected) in fixture.steps {
        match op.as_str() {
            "seek" => pl(&mut app, "seek", base, value, false, 1.).unwrap(),
            "stop" => stop(&mut app),
            _ => {}
        }
        let dt = if op == "advance" { value } else { 0. };
        assert_eq!(step(&mut app, dt).replace(',', " "), expected);
        let mut actor = app.world_mut().get_mut::<A>(a).unwrap();
        assert_eq!(
            actor.take_travel().map(|d| d.translation.y),
            (dt > 0.).then_some(dt as f64)
        );
        assert!(actor.take_travel().is_none());
    }
    stop(&mut app);
    pl(&mut app, "walk", base, 0.0, false, 1.0).unwrap();
    assert_eq!(
        step(&mut app, 1.0),
        "base:0:footstep_l@0.4,base:0:footstep_r@0.9"
    );
    let cursor = app
        .world_mut()
        .get_mut::<A>(a)
        .unwrap()
        .crowd_cursor("walk")
        .unwrap();
    stop(&mut app);
    pl(&mut app, "walk", base, 0., false, 1.).unwrap();
    app.world_mut()
        .run_system_once(move |mut q: AQ| {
            let (mut actor, mut player) = q.get_mut(a).unwrap();
            actor.resume_action("walk", cursor.clone(), &mut player);
        })
        .unwrap();
    assert_eq!(st(&app).cycle, 1);
    assert_eq!(step(&mut app, 0.5), "base:1:footstep_l@0.4");
    for (clip, point, first, second) in [
        (
            "walk",
            "footstep_l",
            "base:0:footstep_l@0.4,upper:0:hitstop@0.42,upper:0:melee_slash@0.42",
            "base:0:footstep_l@0.4,base:0:footstep_r@0.9",
        ),
        (
            "timeline",
            "bolt",
            "0:start:point,0:a:open,upper:0:hitstop@0.42,upper:0:melee_slash@0.42,0:a:close,0:b:open,0:p:point,0:b:close:seek",
            "0:a:open,0:a:close,0:b:open,0:p:point,0:b:close,0:end:point,1:start:point",
        ),
    ] {
        stop(&mut app);
        let obs = app
            .world_mut()
            .add_observer(move |e: On<AshfoxAnimationCue>, mut q: AQ| {
                if e.name.as_str() == point {
                    let (mut actor, mut player) = q.get_mut(e.instance).unwrap();
                    actor.seek_layer(base, 0.1, &mut player).unwrap();
                }
            })
            .id();
        pl(&mut app, clip, base, 0., false, 1.).unwrap();
        pl(&mut app, "slash", upper, 0., false, 1.).unwrap();
        assert_eq!(step(&mut app, 1.01), first);
        app.world_mut().despawn(obs);
        assert_eq!(step(&mut app, 0.91), second);
    }
    stop(&mut app);
    let graph = shared_actor_graph_handle(&mut app.world_mut().resource_mut(), &k).unwrap();
    let b = app
        .world_mut()
        .spawn((A::new(k.clone()), AnimationPlayer::default(), graph))
        .id();
    for (clip, dt, to, expected) in [
        (
            "walk",
            1.01,
            0.1,
            "base:0:footstep_l@0.4,upper:0:hitstop@0.42,upper:0:melee_slash@0.42,base:0:footstep_r@0.9,upper:0:hitstop@0.42,upper:0:melee_slash@0.42",
        ),
        (
            "timeline",
            0.16,
            0.6,
            "base:0:footstep_l@0.4,0:a:close:seek,0:b:open:seek",
        ),
    ] {
        for (id, name) in [(a, "walk"), (b, clip)] {
            play_on(id, &mut app, name, base, 0., false, 1.).unwrap();
            if clip == "walk" {
                play_on(id, &mut app, "slash", upper, 0., false, 1.).unwrap();
            }
        }
        if clip == "timeline" {
            assert_eq!(step(&mut app, 0.25), "0:start:point,0:a:open");
        }
        let mut first = true;
        let obs = app
            .world_mut()
            .add_observer(move |e: On<AshfoxAnimationCue>, mut q: AQ| {
                if e.name == "footstep_l" && std::mem::take(&mut first) {
                    let other = if e.instance == a { b } else { a };
                    let (mut actor, mut player) = q.get_mut(other).unwrap();
                    actor.seek_layer(base, to, &mut player).unwrap();
                }
            })
            .id();
        assert_eq!(step(&mut app, dt), expected);
        app.world_mut().despawn(obs);
        assert_eq!(
            step(&mut app, 0.31),
            if clip == "walk" {
                "base:0:footstep_l@0.4"
            } else {
                ""
            }
        );
    }
    app.world_mut().despawn(b);
    step(&mut app, 0.);
    stop(&mut app);
    let observer = app
        .world_mut()
        .add_observer(
            move |e: On<AshfoxAnimationCue>, mut q: AQ, cache: Res<AshfoxGraphCache>| {
                if e.cue.edge == CueEdge::Open {
                    let (mut actor, mut player) = q.get_mut(e.instance).unwrap();
                    let options = PlayOptions {
                        layer: base,
                        phase_match: false,
                        ..Default::default()
                    };
                    actor.play("walk", options, &cache, &mut player).unwrap();
                }
            },
        )
        .id();
    pl(&mut app, "timeline", base, 0., false, 1.).unwrap();
    assert_eq!(
        step(&mut app, 1.),
        "0:start:point,0:a:open,0:a:close:interrupt"
    );
    assert!(step(&mut app, 0.).is_empty());
    app.world_mut().despawn(observer);
    assert_eq!(st(&app).clip.as_deref(), Some("walk"));
    app.world_mut()
        .entity_mut(bl)
        .remove::<AshfoxSocketAttachment>();
    pl(&mut app, "slash", upper, 0., false, 1.).unwrap();
    assert_eq!(
        step(&mut app, 0.95),
        "base:0:footstep_l@0.4,upper:0:hitstop@0.42,upper:0:melee_slash@0.42,base:0:footstep_r@0.9"
    );
    assert!(app.world().get::<ChildOf>(bl).is_none());
    let pf = f32::from_bits(0.42_f32.to_bits() - 1);
    for row in "slash|0|h;slash|1|h;slash+|1|h;rep|1|e".split(';') {
        let f: Vec<&str> = row.split('|').collect();
        stop(&mut app);
        pl(&mut app, f[0], upper, 0.0, false, 1.0).unwrap();
        let (d1, d2) = [(0.43, 0.0), (pf, 0.43 - pf)][f[1].parse::<usize>().unwrap()];
        let exp = match f[2] {
            "e" => "upper:0:impact@0.42,upper:0:impact@0.42",
            _ => "upper:0:hitstop@0.42,upper:0:melee_slash@0.42",
        };
        assert_eq!(step(&mut app, d1) + &step(&mut app, d2), exp);
    }
    let keep = st(&app);
    for dt in [0.0, -0.1, f32::NAN, f32::INFINITY, f32::MAX] {
        pl(&mut app, "", upper, dt, true, 1.0).unwrap();
        assert_eq!(st(&app), keep);
    }
    let ew = |w: &App| {
        let wd = w.world();
        let g = wd.resource::<AshfoxGraphCache>().get(&k).unwrap();
        let (x, p) = (
            wd.get::<A>(a).unwrap(),
            wd.get::<AnimationPlayer>(a).unwrap(),
        );
        let b = |s| {
            p.animation(g.node_index(base, "walk", s).unwrap())
                .map_or(0.0, |v| v.weight())
        };
        x.layer_state(base).effective_weight + x.layer_state(upper).effective_weight + b(0) + b(1)
    };
    pl(&mut app, "walk", base, 0.0, true, 1.0).unwrap();
    pl(&mut app, "slash", upper, 0.0, true, 1.0).unwrap();
    pl(&mut app, "full_a", full, 0.0, true, 0.4).unwrap();
    assert!((ew(&app) - 1.8).abs() < 1e-6);
    pl(&mut app, "full_a", full, 0.0, true, 1.0).unwrap();
    let bt0 = st(&app).time;
    for n in ["full_b", "full_a", ""] {
        if !n.is_empty() {
            pl(&mut app, n, full, 0.4, true, 1.0).unwrap();
        }
        assert!(ew(&app) == 0.0 && (step(&mut app, 0.2), ew(&app) == 0.0).1);
    }
    assert!(
        st(&app).time > bt0
            && pl(&mut app, "", full, -9.5, true, 1.0).is_ok()
            && (ew(&app) - 3.0).abs() < 1e-6
    );
    let fw = |w: &App, n: &str, l: ActorLayer| -> f32 {
        let g = w.world().resource::<AshfoxGraphCache>().get(&k).unwrap();
        let p = w.world().get::<AnimationPlayer>(a).unwrap();
        (0..2)
            .filter_map(|s| p.animation(g.node_index(l, n, s)?).map(|v| v.weight()))
            .sum()
    };
    stop(&mut app);
    pl(&mut app, "walk", base, 0.0, true, 1.0).unwrap();
    pl(&mut app, "full_a", full, 0.0, true, 1.0).unwrap();
    step(&mut app, 0.01);
    for r in "full_b|0.2|1,0.6,0.2;full_a|1|0.2,0.6,1;full_a|1|1,1,1;full_b|0.2|1,0.6;full_a|0.8|0.6,0.7,0.8".split(';') {
        let f: Vec<&str> = r.split('|').collect();
        let pts: Vec<f32> = f[2].split(',').map(|s| s.parse().unwrap()).collect();
        pl(&mut app, f[0], full, 0.4, true, f[1].parse().unwrap()).unwrap();
        for (i, &tot) in pts.iter().enumerate() {
            if i > 0 { step(&mut app, 0.2); }
            let ft = fw(&app, "full_a", full) + fw(&app, "full_b", full);
            assert!((ft - tot).abs() < 1e-5 && (fw(&app, "walk", base) - (1.0 - tot)).abs() < 1e-5);
            if pts.len() == 3 && i == 2 {
                assert_eq!(app.world().get::<AnimationPlayer>(a).unwrap().playing_animations().count(), 2);
                assert!(app.world().get::<A>(a).unwrap().layer_state(full).outgoing_clip.is_none());
            }
            if r.starts_with("full_b|0.2|1,0.6,0.2") && i == 1 {
                assert!((app.world().get::<Transform>(pelvis).unwrap().translation.x - 0.7).abs() < 1e-4);
            }
        }
    }
    let fs = |w: &App| w.world().get::<A>(a).unwrap().layer_state(full);
    // p:play, s:stop_layer, w:set_layer_weight, t:step, c:check(a,b,eff,px)
    let ops = "p|full_a|0|1;t|0.01;p|full_b|0.4|1;s|0.1;c|1|0|0|;t|0.05;c|0.4375|0.0625|0.0625|0.5625;t|0.049;c|0.007525|0.002475|0.002475|0.012475;t|0.002;c|0|0|0|0;z|0;p|full_a|0|1;t|0.01;p|full_b|1|1;w|0|0;c|0|0|0|;o|full_a;w|1|0;c|1|0|0|;w|0|0.1;t|0.05;c|0.475|0.025|0.025|0.525;t|0.05;c|0|0|0|0;o|full_a;w|1|0;c|0.9|0.1|0.1|;s|0;c|0|0|0|;p|full_a|0|1;t|0.01;p|full_b|0.4|0.2;t|0.2;s|0.1;t|0.05;c|0.1875|0.0625|0.0625|0.3125;p|full_a|0.4|0.8;c|0|0.25|0|;t|0.4;c|0.8|0|0.8|0.8";
    for op in ops.split(';') {
        let f: Vec<&str> = op.split('|').collect();
        let n = |i: usize| f[i].parse::<f32>().unwrap();
        match f[0] {
            "p" => pl(&mut app, f[1], full, n(2), true, n(3)).unwrap(),
            "t" => {
                step(&mut app, n(1));
            }
            "z" => assert!(fs(&app).clip.is_none()),
            "o" => assert_eq!(fs(&app).outgoing_clip.as_deref(), Some(f[1])),
            "s" | "w" => {
                let (st, wt, td) = (
                    f[0] == "s",
                    if f[0] == "s" { 0.0 } else { n(1) },
                    n(if f[0] == "s" { 1 } else { 2 }),
                );
                app.world_mut()
                    .run_system_once(move |mut q: AQ| {
                        let (mut x, mut p) = q.get_mut(a).unwrap();
                        (if st {
                            x.stop_layer(full, td, &mut p)
                        } else {
                            x.set_layer_weight(full, wt, td, &mut p)
                        })
                        .unwrap();
                    })
                    .unwrap();
            }
            _ => {
                let (ea, eb, ei) = (n(1), n(2), n(3));
                assert!(
                    (fw(&app, "full_a", full) - ea).abs() < 1e-5
                        && (fw(&app, "full_b", full) - eb).abs() < 1e-5
                );
                assert!(
                    (fw(&app, "walk", base) - (1.0 - ea - eb)).abs() < 1e-5
                        && (fs(&app).effective_weight - ei).abs() < 1e-5
                );
                if !f[4].is_empty() {
                    assert!(
                        (app.world().get::<Transform>(pelvis).unwrap().translation.x - n(4)).abs()
                            < 1e-4
                    );
                }
            }
        }
    }
    stop(&mut app);
    pl(&mut app, "walk", base, 0.0, false, 1.0).unwrap();
    step(&mut app, 0.31);
    pl(&mut app, "full_a", full, 0.0, true, 1.0).unwrap();
    step(&mut app, 0.01);
    pl(&mut app, "full_b", full, 0.4, true, 0.0).unwrap();
    assert_eq!(step(&mut app, 0.1), "base:0:footstep_l@0.4");
    assert!((fw(&app, "full_a", full) - 0.75).abs() < 1e-5 && fw(&app, "full_b", full) == 0.0);
    let keep = st(&app);
    for r in "nope|0|0|1;bad_upper|1|0|1;walk|0|-0.1|1;walk|0|NaN|1;walk|0|0|1.5".split(';') {
        let f: Vec<&str> = r.split('|').collect();
        let (l, td, wt) = (
            if f[1] == "1" { upper } else { base },
            f[2].parse().unwrap(),
            f[3].parse().unwrap(),
        );
        assert!(pl(&mut app, f[0], l, td, true, wt).is_err());
    }
    assert_eq!(st(&app), keep);
    let die = move |mut q: AQ, c: Res<AshfoxGraphCache>| {
        let (mut x, mut p) = q.get_mut(a).unwrap();
        x.die(None, 0.0, &c, &mut p).unwrap();
    };
    app.world_mut().run_system_once(die).unwrap();
    assert_eq!(step(&mut app, 0.6), "full:0:collapse_end@0.5");
    assert_eq!(
        app.world().get::<A>(a).unwrap().lifecycle_state(),
        ActorLifecycleState::Dead
    );
    app.world_mut().despawn(a);
    let mut crowd = Vec::with_capacity(1000);
    for _ in 0..1000 {
        let h = shared_actor_graph_handle(&mut app.world_mut().resource_mut(), &k).unwrap();
        assert_eq!(h.0.id(), id);
        crowd.push(
            app.world_mut()
                .spawn((A::new(k.clone()), AnimationPlayer::default(), h))
                .id(),
        );
    }
    let rc = |w: &App| {
        w.world()
            .resource::<AshfoxGraphCache>()
            .get(&k)
            .unwrap()
            .ref_count()
    };
    assert_eq!(rc(&app), 1000);
    for e in crowd {
        app.world_mut().despawn(e);
    }
    assert_eq!(rc(&app), 0);
    app.world_mut()
        .resource_scope(|wd, mut c: Mut<AshfoxGraphCache>| {
            let mut g = wd.resource_mut::<Assets<AnimationGraph>>();
            assert_eq!(c.release_unused(&mut g), 1);
            assert!(g.get(id).is_none());
        });
}
