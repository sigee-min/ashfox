//! Integration conformance tests for `ashfox-bevy` (`AshfoxPlugins`, ordering, lifecycle).
use ashfox_bevy::{animation::*, foundation::*, *};
use bevy::{math::DVec3, prelude::*, state::state_scoped::DespawnOnExit};
use gameplay::entities::{EntityCommand::*, *};
use std::time::Duration;
use {AnimationPlayer as Ap, AshfoxAnimationActor as Act, AshfoxGraphCache as Gc};
use {AshfoxChangeQueue as CQ, AshfoxInstanceMap as IM, AshfoxSet as S, AshfoxWorldPhase::*};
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
fn step_pack() -> AshfoxGameManifest {
    foundation::assets::game::parse_game_manifest(br#"{"format":"ashfox-game-assets","version":1,"assets":[
      {"kind":"sound","id":"step","codec":"wav","files":[{"path":"step.wav","byteLength":4844,"sha256":"0000000000000000000000000000000000000000000000000000000000000000"}],
      "variants":[{"id":"left","file":"step.wav","frames":2400,"channels":1,"sampleRate":48000,"durationSeconds":0.05,"stream":true,"playback":{"kind":"loop","startFrame":0,"endFrame":2400}}]}]}"#, &"manifest.json".into()).unwrap()
}
#[test]
fn plugin_group_schedule_lifecycle_actors_origin() {
    use S::*;
    use {AshfoxAnimationPlugin as An, AshfoxAssetsPlugin as As};
    use {AshfoxLookPlugin as Lk, AshfoxOriginPlugin as Or, AshfoxRuntimePlugin as Rt};
    use {AshfoxRegionalPlugin as St, AshfoxSocketAttachment as Att, JointDef as J};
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
    use foundation::assets::game::GameSoundPlayback;
    let pack = step_pack();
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
    #[cfg(feature = "audio")]
    let sample = pack.clone();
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
    use bevy::animation::{AnimatedBy, AnimationTargetId};
    let target = AnimationTargetId::from_iter(["p"]);
    let j = J::new;
    let mut jts = vec![j("r"), j("p"), j("l")];
    jts[1].rest.translation = Vec3::new(2., 3., 4.);
    let mut c = ClipSpec {
        travel: None,
        id: "track".into(),
        actions: vec!["w".into()],
        duration: 1.,
        mode: ClipMode::Once,
        purpose: Some(MotionPurpose::Stride),
        target_joints: vec!["p".into(), "l".into()],
        cues: vec![serde_json::from_str(r#"{"kind":"sound","phase":0.25,"eventId":"step","name":"step","edge":"point","semantic":"footstep","anchor":"h","foot":"left"}"#).unwrap()],
        tracks:[evaluation::Track::linear(1,evaluation::Path::Translation,[(0.,Vec4::ZERO),(1.,Vec4::X)]).unwrap()].into(),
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
        w.insert_resource(AshfoxEffects(default()));
        let owner = w.spawn_empty().id();
        let mut pending = Feedback::at(default());
        pending.owner = Some(owner);
        pending.request.effect = Some("embers".into());
        let handle = w.spawn(pending).id();
        w.flush();
        let visual = w
            .query_filtered::<Entity, With<AshfoxEffect>>()
            .single(w)
            .unwrap();
        w.entity_mut(visual).insert(AnimationPlayer::default());
        w.despawn(owner);
        w.flush();
        assert!(!w.entities().contains(handle) && !w.entities().contains(visual));
        w.remove_resource::<AshfoxEffects>();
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
    use impact::{Contact, ImpactDrop, ImpactPlayback, Impacts, PlayImpact, play_impact};
    let matrix: ImpactMatrix = serde_json::from_str(r#"{"budgets":{"Impact":1},"bindings":[{"weapon":"blade","surface":"stone","bands":[{"speed":4,"sounds":[{"sound":"step","gain":1,"cents":0,"category":"Impact","priority":1,"cooldownTicks":0,"concurrency":1}],"effect":null,"flash":null,"hitstopTicks":2,"shake":{"amplitude":0.02,"ticks":3}}]}]}"#).unwrap();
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
    let mut retries = Vec::new();
    for mode in ["extend", "rewind", "intervening"] {
        let emitter = w.spawn_empty().id();
        let event = |tick| PlayImpact {
            emitter,
            tick,
            ..strike()
        };
        let first = play_impact(w, event(tick)).unwrap();
        w.run_schedule(Update);
        assert!(w.get::<ImpactPlayback>(first).is_some());
        w.despawn(first);
        w.resource_mut::<EntityTick>().0 = tick + 3;
        if mode == "intervening" {
            let other = play_impact(w, event(tick + 3)).unwrap();
            w.run_schedule(Update);
            assert!(w.get::<ImpactPlayback>(other).is_some());
            w.despawn(other);
        }
        let mut retry = event(tick);
        if mode == "extend" {
            retry.contact.slack = 5;
        } else {
            w.resource_mut::<EntityTick>().0 = tick;
        }
        retries.push(play_impact(w, retry).err());
        w.resource_mut::<EntityTick>().0 = tick;
        w.despawn(emitter);
    }
    assert_eq!(retries, [Some(ImpactDrop::Duplicate); 3]);
    let emitter = w.spawn_empty().id();
    let burst = |occurrence| PlayImpact {
        emitter,
        occurrence,
        ..strike()
    };
    let live = play_impact(w, burst(0)).unwrap();
    w.run_schedule(Update);
    assert!(w.get::<ImpactPlayback>(live).is_some());
    for occurrence in 1..1024 {
        let handle = play_impact(w, burst(occurrence)).unwrap();
        w.despawn(handle);
    }
    assert_eq!(play_impact(w, burst(1024)), Err(ImpactDrop::Unavailable));
    assert_eq!(play_impact(w, burst(0)), Err(ImpactDrop::Duplicate));
    for now in tick + 1..=tick + 1025 {
        w.resource_mut::<EntityTick>().0 = now + 2;
        let mut next = burst(0);
        next.tick = now;
        let handle = play_impact(w, next).unwrap();
        w.despawn(handle);
    }
    w.resource_mut::<Time<Virtual>>().pause();
    let mut delayed = burst(1);
    delayed.tick = tick + 1025;
    let queued = play_impact(w, delayed).unwrap();
    w.run_schedule(Update);
    assert!(w.get::<PlayImpact>(queued).is_some());
    w.resource_mut::<EntityTick>().0 = tick;
    assert_eq!(play_impact(w, burst(0)), Err(ImpactDrop::Duplicate));
    assert_eq!(play_impact(w, burst(1)), Err(ImpactDrop::Unavailable));
    w.run_schedule(Update);
    assert!(w.get_entity(live).is_err() && w.get_entity(queued).is_err());
    w.resource_mut::<Time<Virtual>>().unpause();
    w.despawn(emitter);
    #[cfg(feature = "audio")]
    {
        use audio::{Admission, AshfoxSounds, SoundDecision};
        let observer = w
            .add_observer(|e: On<SoundDecision>, mut log: ResMut<Log>| {
                let name = match e.admission {
                    Admission::Play {
                        variant: 0,
                        steal: None,
                    }
                    | Admission::Missing => &e.sound.layer.sound,
                    Admission::Cooldown => "cooldown",
                    outcome => panic!("{outcome:?}"),
                };
                log.1.push(name.to_owned());
            })
            .id();
        type Manifests = Assets<AshfoxGameManifest>;
        let expiry = w
            .add_observer(|_: On<impact::ImpactExpired>, mut log: ResMut<Log>| {
                log.1.push("expired".into());
            })
            .id();
        for (before, ready, reuse) in [
            (10, 10, false),
            (100, 10, false),
            (100, 12, true),
            (100, 13, true),
        ] {
            let handle = w.resource_mut::<Manifests>().add(sample.clone());
            w.insert_resource(AshfoxSounds::new(handle.clone()));
            let past = w.spawn_empty().id();
            let emitter = if reuse { past } else { w.spawn_empty().id() };
            w.resource_mut::<EntityTick>().0 = before;
            let event = |emitter, tick| PlayImpact {
                emitter,
                tick,
                ..strike()
            };
            let old = (before == 100).then(|| play_impact(w, event(past, before)).unwrap());
            w.run_schedule(Update);
            w.run_schedule(PostUpdate);
            if old.is_some() {
                assert_eq!(w.resource_mut::<Log>().1.pop().as_deref(), Some("step"));
            }
            w.resource_mut::<EntityTick>().0 = 10;
            let hit = play_impact(w, event(emitter, 10)).unwrap();
            w.run_schedule(Update);
            if let Some(old) = old {
                assert!(w.get_entity(old).is_err());
                assert_eq!(
                    play_impact(w, event(past, before)),
                    Err(ImpactDrop::Duplicate)
                );
            }
            let start = w.resource::<Log>().1.len();
            if reuse {
                w.resource_mut::<Time<Virtual>>().pause();
                w.run_schedule(PostUpdate);
                assert_eq!(w.resource::<Log>().1.len(), start);
                w.resource_mut::<Time<Virtual>>().unpause();
                let pack = w.resource_mut::<Manifests>().remove(handle.id()).unwrap();
                w.run_schedule(PostUpdate);
                w.resource_mut::<EntityTick>().0 = ready;
                w.resource_mut::<Manifests>()
                    .insert(handle.id(), pack)
                    .unwrap();
            }
            w.run_schedule(Update);
            w.run_schedule(PostUpdate);
            w.run_schedule(PostUpdate);
            assert_eq!(
                &w.resource::<Log>().1[start..],
                [if ready > 12 { "expired" } else { "step" }]
            );
            w.resource_mut::<Log>().1.truncate(start);
            assert_eq!(
                w.resource::<AshfoxSounds>().pool.voices().len(),
                usize::from(ready <= 12)
            );
            w.despawn(hit);
            w.despawn(past);
            if !reuse {
                w.despawn(emitter);
            }
        }
        w.despawn(expiry);
        w.resource_mut::<EntityTick>().0 = tick;
        for (ids, cue, expected) in [
            ("sound.step step", "step", "step"),
            ("step sound.step", "step", "step"),
            ("sfx.step", "step", "sfx.step"),
            ("sound.step", "step", "sound.step"),
            ("sound.step sfx.step", "step", ""),
            ("step sfx.step", "sfx.step", "sfx.step"),
            ("sfx.sfx.step", "sfx.step", ""),
            ("step", "missing", ""),
        ] {
            let mut pack = sample.clone();
            pack.assets.clear();
            for name in ids.split_whitespace() {
                let mut entry = sample.assets[0].clone();
                if let GameAssetEntry::Sound { id, variants, .. } = &mut entry {
                    *id = k(name);
                    variants[0]["id"] = name.replace('.', "_").into();
                }
                pack.assets.push(entry);
            }
            let handle = w
                .resource_mut::<Assets<AshfoxGameManifest>>()
                .add(pack.clone());
            w.insert_resource(AshfoxSounds::new(handle.clone()));
            let mut request = Feedback::at(default());
            request.request.sound = Some(cue.into());
            let emitter = w.spawn(request).id();
            let exact = expected == "step";
            if exact {
                let mut event = strike();
                event.emitter = emitter;
                play_impact(w, event).unwrap();
                w.run_schedule(Update);
            }
            w.run_schedule(PostUpdate);
            for _ in 0..=usize::from(exact) {
                assert_eq!(w.resource_mut::<Log>().1.pop().unwrap(), cue);
            }
            let voices = w.resource::<AshfoxSounds>().pool.voices();
            assert_eq!(
                voices.len(),
                usize::from(!expected.is_empty()) + usize::from(exact)
            );
            for v in voices {
                assert_eq!(v.layer.sound, expected);
                let entry = pack
                    .assets
                    .iter()
                    .find(|a| a.id().as_str() == v.layer.sound)
                    .unwrap();
                assert_eq!(
                    entry.sound_variant(0).unwrap().id,
                    expected.replace('.', "_")
                );
            }
            if ids == "step sfx.step" {
                let other = voices[0].id;
                for (tick, expected) in [(0, "step"), (1, "cooldown"), (2, "step")] {
                    let GameAssetEntry::Sound { variants, .. } = &mut pack.assets[0] else {
                        unreachable!()
                    };
                    if tick == 0 {
                        variants.push(variants[0].clone());
                        variants[1]["id"] = "right".into();
                    } else {
                        variants.truncate(1);
                    }
                    let mut assets = w.resource_mut::<Assets<AshfoxGameManifest>>();
                    *assets.get_mut(&handle).unwrap() = pack.clone();
                    let mut scene = w.resource_mut::<AshfoxSounds>();
                    scene.tick = tick;
                    let mut layer = audio::Layer::new("step");
                    layer.cooldown_ticks = 2;
                    scene.play(audio::Sound {
                        emitter,
                        target: None,
                        point: Vec3::ZERO,
                        layer,
                        intensity: 1.,
                        seed: 0,
                        tick,
                        deadline: tick,
                    });
                    w.resource_mut::<EntityTick>().0 = if tick == 0 { 100 } else { 10 };
                    w.run_schedule(Update);
                    w.run_schedule(PostUpdate);
                    assert_eq!(w.resource_mut::<Log>().1.pop().unwrap(), expected);
                    let active = w.resource::<AshfoxSounds>().pool.voices();
                    assert_eq!(active[0].id, other);
                    assert_eq!(active.len(), if tick == 1 { 1 } else { 2 });
                    if tick == 0 {
                        w.despawn(active[1].id);
                    }
                }
            }
            w.despawn(emitter);
            w.remove_resource::<AshfoxSounds>();
        }
        w.resource_mut::<EntityTick>().0 = tick;
        w.despawn(observer);
    }
    let mut refused = strike();
    refused.contact.surface = "unbound".into();
    assert_eq!(play_impact(w, refused), Err(ImpactDrop::Unavailable));
    w.resource_mut::<Time<Virtual>>().pause();
    let impact = play_impact(w, strike()).unwrap();
    w.run_schedule(Update);
    assert!(w.get::<ImpactPlayback>(impact).is_none());
    w.resource_mut::<EntityTick>().0 += 2;
    w.resource_mut::<Time<Virtual>>().unpause();
    assert_eq!(play_impact(w, strike()), Err(ImpactDrop::Duplicate));
    w.run_schedule(Update);
    let controls = w.get::<ImpactPlayback>(impact).unwrap();
    assert_eq!((controls.tick, controls.seed), (tick, 7));
    assert!(controls.shake.is_some() && controls.stop > 0.);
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
    let (mut lane, mut credit) = SpatialWorld::new(
        serde_json::from_value(v["spatial"]["revision"].clone()).unwrap(),
        1.,
        64,
        Default::default(),
        default(),
    )
    .unwrap();
    let seat = serde_json::json!({"bone":"shell","capacity":[1,1,1],"entry":[1,0,0],"exit":[0,1,0],"id":"s","lift":0,"load":[1,1,1],"mirror":false,"origin":[1,0,0],"role":"seat","rotation":[0,90,0],"time":0});
    let mut body = v["spatial"]["body"].clone();
    let decode = |body: &serde_json::Value| read_spatial(body.to_string().as_bytes());
    let mut cargo = seat.clone();
    cargo["id"] = "c".into();
    cargo["role"] = "cargo".into();
    cargo["clip"] = "open".into();
    cargo["time"] = 1.into();
    body["sockets"] = serde_json::json!([seat, cargo]);
    let active = decode(&body).unwrap();
    for (key, value) in [
        ("load", serde_json::json!([2, 1, 1])),
        ("bone", "missing".into()),
        ("entry", serde_json::json!([1, 1, 0])),
        ("time", 1.into()),
        ("role", "other".into()),
        ("clip", serde_json::Value::Null),
    ] {
        body["sockets"][0] = seat.clone();
        body["sockets"][0][key] = value;
        assert!(decode(&body).is_err(), "{key}");
    }
    body["sockets"] = serde_json::json!([{"bone":"shell","origin":[0,0,0]}]);
    assert!(decode(&body).is_err());
    let placed = Instance::new("test".into(), &active, Frame::IDENTITY);
    let points = placed.sockets().collect::<Vec<_>>();
    assert_eq!(points[0].1, DVec3::new(4., 0., -1.));
    assert_eq!(points[1].0.clip.as_deref(), Some("open"));
    assert_eq!(points[1].0.time, 1.);
    let floor=read_spatial(br#"{"boxes":[["structure","oak",0,-16,-16,16,0,16]],"frames":{},"solids":[],"sockets":[],"ports":[]}"#).unwrap();
    for z in [-1, 0] {
        let tile = lane.request(TileKey::new(0, 0, z));
        assert!(lane.publish(tile.prepare(&[Instance::new(
            "floor".into(),
            &floor,
            Frame::IDENTITY
        )])));
    }
    let mut scratch = lane.scratch();
    w.insert_resource(lane);
    let body = std::sync::Arc::new(active);
    let mut q: SpatialQuery =
        serde_json::from_value(v["spatial"]["cases"][3]["query"].clone()).unwrap();
    q.layers = Some(vec![Layer::Model]);
    let parent = w.spawn(Transform::default()).id();
    let offset = Transform::from_xyz(-0.5, 0., -0.0625);
    for spins in [&[0., 2., -2.][..], &[0., f64::NAN]] {
        let root = w.spawn((ChildOf(parent), Transform::IDENTITY)).id();
        let shell = w.spawn((ChildOf(root), offset)).id();
        let mut sockets = AshfoxSocketMap::new();
        sockets.insert(SocketId::new("shell").unwrap(), shell);
        w.entity_mut(root).insert(sockets);
        let platform = w.resource_mut::<IM>().adopt(k("platform"), root);
        w.resource_mut::<IM>().command(&platform, Ready);
        for &spin in spins {
            let cell = i32::from(spin < 0.);
            w.resource_mut::<OriginAnchor>().cell = GridCell(IVec3::X * cell);
            w.get_mut::<Transform>(parent).unwrap().translation.x = 4. - 1024. * cell as f32;
            let velocity = if cell == 0 { DVec3::X } else { DVec3::ZERO };
            w.entity_mut(root).insert(EntityCollider {
                body: body.clone(),
                velocity,
            });
            if spin != 0. {
                w.entity_mut(root).insert(ColliderSpin(DVec3::Y * spin));
            }
            step(w);
            let world = w.resource::<SpatialWorld>();
            for dx in [-0.25, 0., 0.25, 2f64.powi(-30)] {
                q.origin = [4. + dx, 2., 0.];
                let hits = world.query(&q, &mut scratch, &mut credit).hits;
                if spin.is_nan() {
                    assert!(hits.is_empty());
                    continue;
                }
                let h = &hits[0];
                assert_eq!((h.distance, h.fraction, h.normal), (1., 0.5, DVec3::Y));
                assert_eq!(h.velocity, velocity - DVec3::Z * (dx * spin));
            }
        }
        w.resource_mut::<IM>().command(&platform, Remove);
        step(w);
    }
    w.despawn(parent);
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
        assert!(w.get::<ImpactPlayback>(id).unwrap().silent);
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
    let w = a.world_mut();
    let seat = SocketId::new("harness.saddle_mount").unwrap();
    let bind = |entity, id: &str, min: &str, max: &str, size: f64| {
        let props =
            serde_json::json!({"contract":"Mount","capacity":"one",(min):[0,0,0],(max):[size,1,1]});
        let hook = serde_json::json!({"kind":"anchor","schema":"rig.socket","bone":"renamed","id":id,"props":props});
        let doc = serde_json::json!({"nodes":[{"children":[1],"extras":{"ashfox":{"id":"renamed"}}},{"extras":{"ashfox":{"hook":hook}}}]});
        let rig = evaluation::read_document(&doc, &[], vec![]).unwrap();
        AshfoxSocketMap::from_rig(rig.into(), |_| Some(entity)).unwrap()
    };
    let anchor = w.spawn(Transform::from_scale(Vec3::splat(1.6))).id();
    let carrier = bind(anchor, seat.as_str(), "clearanceMin", "clearanceMax", 1.);
    w.entity_mut(id).insert(carrier);
    let attach = |w: &mut World, size| {
        let plug = w.spawn(Transform::IDENTITY).id();
        let socket = bind(plug, "mount", "boundsMin", "boundsMax", size);
        let child = w.spawn((Transform::IDENTITY, socket)).id();
        equip(w, child, tool.clone(), seat.clone());
        assert_eq!(w.get::<ChildOf>(child).is_some(), size <= 1.);
        child
    };
    let first = attach(w, 1.);
    attach(w, 2.);
    assert_eq!(w.get::<ChildOf>(first).unwrap().parent(), anchor);
    let child = attach(w, 0.5);
    assert!(w.get::<ChildOf>(first).is_none());
    w.entity_mut(child).remove::<Att>();
    let map = w.get::<AshfoxSocketMap>(id).unwrap();
    assert_eq!(map.resolve(&seat).unwrap(), anchor);
    equip(w, child, tool.clone(), seat);
    assert_eq!(w.get::<ChildOf>(child).unwrap().parent(), anchor);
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
        a.register_asset_source("raw", AssetSourceBuilder::platform_default(d, None));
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
    let load = |path: String| -> Handle<WorldAsset> {
        srv.load_builder()
            .with_settings(|s: &mut bevy::gltf::GltfLoaderSettings| s.load_animations = false)
            .load(format!("{path}#Scene0"))
    };
    for hands in [1, 2] {
        let h = load(format!("items://{hands}.gltf"));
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
    if Path::new(&r).join("motions/ears.glb").exists() {
        use animation::gltf::{ActorScene, MotionSet, set_motions};
        go(a, Active, 1);
        let sets = [srv.load::<MotionSet>("raw://motions/ears.glb")];
        let host = a.world_mut().spawn(ActorScene).id();
        for (path, listed) in [
            ("courser/courser", true),
            ("courser_damaged/courser_damaged", false),
            ("pony/courser", true),
        ] {
            let scene = load(format!("models/{path}.glb"));
            a.world_mut().entity_mut(host).insert(War(scene));
            let end = std::time::Instant::now() + Duration::from_secs(10);
            while !srv.is_loaded(&sets[0]) || a.world().get::<Act>(host).is_none() {
                assert!(std::time::Instant::now() < end, "{path}");
                tk(a, 1);
            }
            let w = a.world_mut();
            let key = w.get::<Act>(host).unwrap().graph_key().clone();
            assert_eq!(set_motions(w, host, &sets).is_ok(), listed, "{path}");
            if !listed {
                assert_eq!(w.get::<Act>(host).unwrap().graph_key(), &key);
            }
            w.resource_scope(|w, cache: Mut<Gc>| {
                let (mut actor, mut player) =
                    w.query::<(&mut Act, &mut Ap)>().get_mut(w, host).unwrap();
                let play = actor.play("idle", default(), &cache, &mut player);
                assert_eq!(play.is_ok(), listed);
                if listed {
                    for (t, word) in [(0.5, 9), (1., 18), (1.5, 0), (2., 0), (0.5, 9)] {
                        actor.seek_layer(ActorLayer::FULL, t, &mut player).unwrap();
                        assert_eq!(actor.paint_word(), Some(word));
                    }
                }
            });
            if listed {
                let graph = w.get::<Act>(host).unwrap().graph_key().clone();
                assert!(set_motions(w, host, &[sets[0].clone(), sets[0].clone()]).is_err());
                let actor = w.get::<Act>(host).unwrap();
                assert_eq!(actor.graph_key(), &graph);
                assert_eq!(actor.paint_word(), Some(9));
                assert_eq!(actor.layer_state(ActorLayer::FULL).time, 0.5);
            }
        }
        let id = sets[0].id();
        drop(sets);
        a.world_mut().despawn(host);
        tk(a, 3);
        assert!(!rs::<Assets<MotionSet>>(a).contains(id));
        return;
    }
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
    if rels.is_empty() {
        use serde_json::{Value, from_str, json};
        let h = srv.load::<UiProduct>("manifest.json");
        let end = std::time::Instant::now() + Duration::from_secs(5);
        while !srv.is_loaded_with_dependencies(&h) {
            assert!(std::time::Instant::now() < end);
            tk(a, 1);
        }
        let ui = rs::<Assets<UiProduct>>(a)
            .get(&h)
            .unwrap()
            .0
            .as_ref()
            .unwrap();
        let vectors: Vec<Value> = from_str(include_str!("../../spec/bitmapVectors.json")).unwrap();
        for row in vectors {
            let run = ui.tokens.fonts["body"]
                .measure(row["text"].as_str().unwrap())
                .unwrap();
            assert_eq!(json!([run.width, run.height]), row["size"]);
            let draws = ui.draw(&run, Vec2::ZERO, 1, Color::WHITE, None).unwrap();
            assert_eq!(
                json!(
                    draws
                        .iter()
                        .map(|(_, p)| [p.x as i64, p.y as i64])
                        .collect::<Vec<_>>()
                ),
                row["origins"]
            );
        }
        return;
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
    let archer = find("longbow_archer.glb");
    let ranger = find("ranger.glb");
    if let (Some(host), Some(tool)) = (ranger, find("osprey.glb")) {
        equipped_grip(a.world_mut(), host, tool);
    }
    if let Some(host) = ranger {
        let w = a.world_mut();
        let bytes = std::fs::read(Path::new(&r).join("ranger.glb")).unwrap();
        let data = evaluation::read_rig(&bytes, vec![]).unwrap();
        let batch = evaluation::Samples {
            clips: &[data.clip_index("walk").unwrap(); 3],
            seconds: &[0.35, 0.1, 0.35],
            instances: None,
        };
        let cancelled = std::sync::atomic::AtomicBool::new(false);
        let mut rows = [(); 3].map(|_| vec![0.; data.joints.len() * 26]);
        let mut lanes = [(); 2].map(|_| evaluation::PoseScratch::default());
        let run = |i, lane: &mut evaluation::PoseScratch, row: &mut Vec<f32>| {
            batch.at(&data, i, lane, row).unwrap()
        };
        streaming::batch::run_batch(&mut rows, &mut lanes, &cancelled, run).unwrap();
        for (row, &time) in rows.iter().zip(batch.seconds) {
            let pose = evaluation::evaluate_pose(&data, "walk", time).unwrap();
            assert_eq!(
                row[data.joints.len() * 10..],
                pose.world
                    .iter()
                    .flat_map(|m| m.to_cols_array())
                    .collect::<Vec<_>>()
            );
        }
        assert_eq!(rows[0], rows[2]);
        assert_ne!(rows[0], rows[1]);
        cancelled.store(true, std::sync::atomic::Ordering::Release);
        assert!(streaming::batch::run_batch(&mut rows, &mut lanes, &cancelled, run).is_err());
        let names = ["left_arm", "right_arm"];
        let sockets = w.get::<AshfoxSocketMap>(host).unwrap();
        let arms = names.map(|n| sockets.cue_target(n).unwrap());
        let rest = arms.map(|arm| w.get::<Transform>(arm).unwrap().translation);
        let graph = w.get::<Act>(host).unwrap().graph_key();
        let schema = &w.resource::<Gc>().get(graph).unwrap().schema;
        let mut joints = schema.joints().to_vec();
        let mut add = PoseMask::new("offset", &names);
        add.mode = PoseBlend::Additive;
        add.priority = 3;
        let mut over = PoseMask::new("reach", &names);
        over.priority = 2;
        joints[0].binding.masks.extend([over, add]);
        let schema = SkeletonSchema::new(joints).unwrap();
        let layers = ["reach", "offset"].map(|n| schema.layer(n).unwrap());
        let mut clips = vec![];
        for (i, _) in arms.into_iter().enumerate() {
            let name = names[i];
            let joint = schema
                .joints()
                .iter()
                .position(|j| j.binding.id == name)
                .unwrap();
            let pos = rest[i] + Vec3::Z;
            let q = Quat::from_rotation_x(1.);
            clips.push(ClipSpec {
                id: name.into(),
                actions: vec![name.into()],
                target_joints: vec![name.into()],
                duration: 1.,
                mode: ClipMode::Loop,
                purpose: None,
                travel: None,
                cues: vec![],
                tracks: [
                    evaluation::Track::linear(
                        joint,
                        evaluation::Path::Translation,
                        [(0., pos.extend(0.))],
                    )
                    .unwrap(),
                    evaluation::Track::linear(joint, evaluation::Path::Rotation, [(0., q.into())])
                        .unwrap(),
                ]
                .into(),
            });
        }
        let key = w.resource_scope(|w, mut gc: Mut<Gc>| {
            gc.register_archetype(k("arms"), schema, clips, &mut w.resource_mut())
                .unwrap()
        });
        let gh = shared_actor_graph_handle(&mut w.resource_mut(), &key).unwrap();
        w.entity_mut(host)
            .insert((Act::new(key), Ap::default(), gh));
        w.insert_resource(Time::<Fixed>::from_seconds(0.125));
        for (layer, weight) in [(layers[0], 1.), (layers[0], 0.5), (layers[1], 1.)] {
            for (name, fade, mid) in [(0, 0., 1.), (1, 0.25, 0.5), (0, 0.25, 0.5), (0, 0.25, 1.)] {
                w.resource_scope(|w, cache: Mut<Gc>| {
                    let (mut actor, mut player) =
                        w.query::<(&mut Act, &mut Ap)>().get_mut(w, host).unwrap();
                    if fade == 0. {
                        actor.stop(&mut player);
                    }
                    let opts = PlayOptions {
                        layer,
                        weight,
                        transition_duration: fade,
                        ..default()
                    };
                    actor.play(names[name], opts, &cache, &mut player).unwrap();
                });
                let end = [1., 0.][name];
                for left in [mid, end, end] {
                    w.run_schedule(FixedUpdate);
                    for (j, arm) in arms.into_iter().enumerate() {
                        let t = w.get::<Transform>(arm).unwrap();
                        let f = weight * [left, 1. - left][j];
                        let expected = rest[j] + Vec3::Z * f;
                        assert!(
                            t.translation.abs_diff_eq(expected, 1e-5),
                            "{t:?} != {expected}"
                        );
                        assert!(t.rotation.abs_diff_eq(Quat::from_rotation_x(f), 1e-5));
                    }
                }
            }
        }
    }
    if let Some(host) = archer {
        let w = a.world_mut();
        let key = w.get::<Act>(host).unwrap().graph_key();
        let schema = &w.resource::<Gc>().get(key).unwrap().schema;
        let [base, upper] = ["base", "upper"].map(|id| schema.layer(id).unwrap());
        w.insert_resource(Time::<Fixed>::from_seconds(0.02));
        for (layer, mask, word) in [
            (ActorLayer::FULL, None, 1),
            (upper, None, 1),
            (upper, Some(vec!["spine".into()]), 0),
        ] {
            for (name, ticks) in [
                ("walk", None),
                ("draw", Some([(12, 0), (1, word)])),
                ("release", Some([(13, word), (2, 0)])),
            ] {
                w.resource_scope(|w, cache: Mut<Gc>| {
                    let (mut actor, mut player) =
                        w.query::<(&mut Act, &mut Ap)>().get_mut(w, host).unwrap();
                    let mut opts = PlayOptions::default();
                    if ticks.is_none() {
                        actor.stop(&mut player);
                        opts.layer = base;
                    } else {
                        opts.layer = layer;
                        opts.mask = mask.clone();
                    }
                    actor.play(name, opts, &cache, &mut player).unwrap();
                });
                for (count, expected) in ticks.into_iter().flatten() {
                    (0..count).for_each(|_| w.run_schedule(FixedUpdate));
                    let (mut actor, mut player) =
                        w.query::<(&mut Act, &mut Ap)>().get_mut(w, host).unwrap();
                    let word = actor.paint_word();
                    if mask.is_some() {
                        // A spine-only action leaves the independently phased blink untouched.
                        actor.set_layer_weight(layer, 0., 0., &mut player).unwrap();
                        assert_eq!(word, actor.paint_word());
                        actor.set_layer_weight(layer, 1., 0., &mut player).unwrap();
                    } else {
                        assert_eq!(word, Some(expected));
                    }
                    assert!(actor.layer_state(base).time > 0.23);
                }
            }
        }
    }
    if let Some(host) = rs::<IM>(a).entity(&k("vanguard.glb")) {
        let w = a.world_mut();
        let scenes = w.resource::<Assets<WorldAsset>>();
        let scene = scenes.get(&w.get::<War>(host).unwrap().0).unwrap();
        let rig = animation::gltf::CrowdRig::from_world(&scene.world).unwrap();
        let action = "death_front";
        let (clip, layer) = rig.clip(action).unwrap();
        let mut cursor = None;
        let mut cues = vec![];
        rig.start(&mut cursor, action, 0., &default(), host, &mut cues)
            .unwrap();
        assert_eq!(cursor.as_ref().unwrap().paint_word(), 5);
        assert_eq!(layer, ActorLayer::FULL);
        let sockets = w.get::<AshfoxSocketMap>(host).unwrap();
        let bones = ["pelvis", "head"].map(|id| sockets.cue_target(id).unwrap());
        w.insert_resource(Time::<Fixed>::from_seconds(0.25));
        let [reference, promoted] = [false, true].map(|automatic| {
            w.resource_scope(|w, cache: Mut<Gc>| {
                let (mut actor, mut player) =
                    w.query::<(&mut Act, &mut Ap)>().get_mut(w, host).unwrap();
                actor.stop(&mut player);
                if automatic {
                    actor
                        .follow(None, (action, &clip.id), (0., None), &cache, &mut player)
                        .unwrap();
                    actor.resume_action(action, cursor.take().unwrap(), &mut player);
                } else {
                    actor.play(action, default(), &cache, &mut player).unwrap();
                }
            });
            w.run_schedule(FixedUpdate);
            assert_eq!(w.get::<Act>(host).unwrap().paint_word(), Some(5));
            bones.map(|bone| *w.get::<Transform>(bone).unwrap())
        });
        assert_eq!(promoted, reference);
        let mut actor = w.get_mut::<Act>(host).unwrap();
        let mut returned = actor.crowd_cursor(action).unwrap();
        assert_eq!(returned.seconds(), 0.25);
        returned.advance(host, 0.45, &mut cues);
        assert_eq!(returned.paint_word(), 2);
    }
    go(a, Idle, 2);
    assert!(rs::<AshfoxGraphCache>(a).is_empty());
    println!("REAL_CLIENT_READY count={}", rels.len());
}
#[test]
fn physical_material_response_angles_and_iod_parity() {
    let p = env!("CARGO_MANIFEST_DIR");
    let js = format!(
        "const root='{p}/../../../../';require(root+'scripts/tests/tsRegister');const D=require(root+'packages/engine-core/tests/support/look').testArtDirection;process.stdout.write(require(root+'packages/library/sdk/spec/artDirection').serializeArtDirectionContract(D));"
    );
    let o = std::process::Command::new("node")
        .args(["--no-experimental-strip-types", "-e", &js])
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

/// Bevy opens sinks after `TransformSystems::Propagate`, so a probe there sees what it sees.
#[cfg(feature = "audio")]
#[test]
fn sound_starts_in_its_request_frame() {
    use audio::{AshfoxSounds, SoundSource as Source};
    use bevy::audio::{AudioPlayer, AudioPlugin, AudioSource, SpatialAudioSink};
    use bevy::transform::{TransformPlugin, TransformSystems::Propagate};
    #[derive(Resource)]
    struct Row(u8, Entity, Vec<f32>);
    fn ask<const WHO: u8>(row: Res<Row>, mut at: Query<&mut Transform>, mut c: Commands) {
        if row.0 != WHO {
            return;
        }
        at.get_mut(row.1).unwrap().translation.x = if WHO == 1 { 1. } else { 3. };
        let mut sound = gameplay::feedback::Feedback::at(default());
        (sound.target, sound.request.follow) = (Some(row.1), true);
        sound.request.sound = Some("step".into());
        c.spawn(sound);
    }
    let mut a = App::new();
    a.add_plugins((MinimalPlugins, TransformPlugin, AssetPlugin::default()));
    a.add_plugins((AudioPlugin::default(), AshfoxPlugins));
    a.add_systems(Update, ask::<1>)
        .add_systems(PostUpdate, ask::<2>.before(Propagate));
    a.add_systems(PostUpdate, ask::<3>.in_set(AshfoxSoundSet::Request));
    type Fresh<'w, 's> = Query<'w, 's, &'static GlobalTransform, Added<AudioPlayer<Source>>>;
    let probe = |mut r: ResMut<Row>, p: Fresh| r.2 = p.iter().map(|t| t.translation().x).collect();
    a.add_systems(PostUpdate, probe.after(Propagate));
    let mut packs = a.world_mut().resource_mut::<Assets<AshfoxGameManifest>>();
    let pack = packs.add(step_pack());
    a.insert_resource(AshfoxSounds::new(pack));
    let emitter = a.world_mut().spawn(Transform::default()).id();
    a.insert_resource(Row(0, emitter, vec![]));
    let held: Handle<AudioSource> = a.world().resource::<AssetServer>().load("step.wav");
    let mut wav =
        b"RIFF\xe4\x12\0\0WAVEfmt \x10\0\0\0\x01\0\x01\0\x80\xbb\0\0\0w\x01\0\x02\0\x10\0data"
            .to_vec();
    wav.extend(4800u32.to_le_bytes().into_iter().chain([0; 4800]));
    let mut sources = a.world_mut().resource_mut::<Assets<AudioSource>>();
    let bytes = wav.into();
    sources.insert(held.id(), AudioSource { bytes }).unwrap();
    let mut sinks = a.world_mut().query::<&SpatialAudioSink>();
    for (who, x) in [(1, 1.), (2, 3.), (3, 3.)] {
        a.world_mut().resource_mut::<Row>().0 = who;
        a.update();
        let opened = sinks.iter(a.world()).count();
        assert_eq!(rs::<Row>(&a).2, [x], "producer {who} missed its frame");
        a.world_mut().resource_mut::<Row>().0 = 0;
        a.update();
        assert!(rs::<Row>(&a).2.is_empty());
        let late = "a sink opened a frame late";
        assert_eq!(sinks.iter(a.world()).count(), opened, "{late}");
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
    for (names, pick, expected) in [
        ("a b", None, "a"),
        ("a", None, "a"),
        ("a b", None, "a"),
        ("c d", None, "c"),
        ("d c", None, "d"),
        ("d c", None, "c"),
        ("d c", None, "d"),
        ("c d", Some("d"), "d"),
        ("c d", None, "c"),
    ] {
        let names = names.split_whitespace().collect::<Vec<_>>();
        voice.layer.variant = pick.map(String::from);
        let Play {
            variant,
            steal: None,
        } = pool.admit(voice.clone(), &names, 0)
        else {
            panic!()
        };
        assert_eq!(names.get(variant), Some(&expected));
        pool.release(voice.id);
        voice.tick += 2;
    }
    pool.cancel(emitter);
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
