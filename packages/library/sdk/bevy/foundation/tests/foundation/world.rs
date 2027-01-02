//! Headless contract tests for `ashfox-bevy-foundation` (no window, renderer, or GPU).

use super::{Log, glb};
use AshfoxWorldPhase::{Active, Idle};
use ashfox_bevy_foundation::assets::motion::MotionSet;
use ashfox_bevy_foundation::{AshfoxAssetState as St, AshfoxAssetStatusEvent as Ev, *};
use ashfox_bevy_foundation::{AshfoxAssetTracker as Tr, AshfoxGameManifest as Gm};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{Asset, AssetApp, AssetPlugin, AssetServer, Assets, Handle, LoadState};
use bevy::ecs::message::{Message, Messages};
use bevy::ecs::{hierarchy::ChildOf, observer::On, resource::Resource, system::*};
use bevy::state::{state::NextState, state_scoped::DespawnOnExit};
use bevy::{MinimalPlugins, app::*, math::*, transform::components::Transform};
use serde_json::{Value, from_str, from_value, json};
use std::{path::Path, time::*};

const M: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"fantasy_harbor","kind":"world","meta":"w/current.json","coordinateSystem":"gltf2","files":[{"path":"w/current.json","sha256":"abc","byteLength":82}]}]}"#;
const M2: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"a","kind":"world","meta":"current.json","coordinateSystem":"gltf2","files":[{"path":"current.json","sha256":"0","byteLength":1}]},{"id":"a","kind":"world","meta":"current.json","coordinateSystem":"gltf2","files":[{"path":"current.json","sha256":"0","byteLength":1}]}]}"#;
fn mk(mem: Option<Dir>, ap: AssetPlugin) -> App {
    let mut a = App::new();
    if let Some(d) = mem {
        let s = AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
        a.register_asset_source(AssetSourceId::Default, s);
    }
    let ps = (MinimalPlugins, ap, AshfoxAssetsPlugin, AshfoxOriginPlugin);
    a.add_plugins(ps).insert_resource(Log::<Ev>(vec![]));
    a.add_observer(|e: On<Ev>, mut l: ResMut<Log<Ev>>| l.0.push(e.clone()));
    a
}
fn rq<A: Asset>(a: &mut App, k: &AssetKey, p: &str) -> AshfoxAssetRequest<A> {
    let s = a.world().resource::<AssetServer>().clone();
    let mut t = a.world_mut().resource_mut::<Tr>();
    t.request::<A>(&s, k.clone(), p.to_owned())
}
fn rl(a: &mut App, k: &AssetKey) -> u64 {
    let s = a.world().resource::<AssetServer>().clone();
    let mut t = a.world_mut().resource_mut::<Tr>();
    t.reload(&s, k).unwrap()
}
fn st<'a>(a: &'a App, k: &AssetKey) -> Option<&'a St> {
    a.world().resource::<Tr>().state(k)
}
fn wt(a: &mut App, done: impl Fn(&App) -> bool) {
    let end = Instant::now() + Duration::from_secs(5);
    while !done(a) {
        assert!(Instant::now() < end, "timeout");
        a.update();
    }
}
fn dn(a: &App, k: &AssetKey) -> bool {
    !matches!(st(a, k), None | Some(St::Pending { .. }))
}
#[test]
fn async_manifests_malformed_reload_cancel_and_cleanup() {
    let dir = Dir::default();
    let put = |p: &str, s: &str| dir.insert_asset_text(Path::new(p), s);
    let _ = [("manifest.json", M), ("u.json", "{}")].map(|(p, s)| put(p, s));
    let bad = [
        ("0/manifest.json", M, ":1,", ":1,\"x\":1,", "unknown"),
        ("1/manifest.json", M, ":1,", ":2,", "version"),
        ("2/manifest.json", M2, "", "", "duplicate"),
        ("3/manifest.json", M, "w/current", "../current", "path"),
        ("4/manifest.json", M, "h\":\"w/", "h\":\"v/", "recorded"),
    ];
    let mut a = mk(Some(dir.clone()), AssetPlugin::default());
    let srv = a.world().resource::<AssetServer>().clone();
    let un = srv.load_builder().load_untyped("u.json");
    let k = |s: &str| AssetKey::new(s).unwrap();
    let (k0, kc, kr, ks, ko, kx) = (k("p"), k("ca"), k("r"), k("s"), k("o"), k("x"));
    let k0h = rq::<Gm>(&mut a, &k0, "manifest.json").handle;
    let band =
        json!({"speed":0,"sounds":null,"effect":null,"flash":null,"shake":null,"hitstopTicks":2});
    let rows =
        ["stone", "wood"].map(|surface| json!({"weapon":"blade","surface":surface,"bands":[band]}));
    let payload = json!({"bindings":rows,"budgets":{}}).to_string();
    let mut game: Value = from_str(M).unwrap();
    game["impacts"] = json!({"path":"impacts.json","sha256":sha256_hex(payload.as_bytes()),"byteLength":payload.len()});
    put("hits/manifest.json", &game.to_string());
    let key = k("hits");
    let manifest = rq::<Gm>(&mut a, &key, "hits/manifest.json");
    wt(&mut a, |x| dn(x, &key));
    assert!(matches!(st(&a, &key), Some(St::Ready { .. })));
    let packs = a.world().resource::<Assets<Gm>>();
    let pack = packs.get(&manifest.handle).unwrap();
    for corrupt in [payload.replace("wood", "iron"), format!("{payload} ")] {
        let error = pack.read_impacts(corrupt.as_bytes()).unwrap_err();
        assert!(error.to_string().contains("impact integrity mismatch"));
    }
    put("hits/impacts.json", &payload);
    let table = rq::<ImpactMatrix>(&mut a, &k("matrix"), "hits/manifest.json");
    wt(&mut a, |x| dn(x, &k("matrix")));
    let matrix = a
        .world()
        .resource::<Assets<ImpactMatrix>>()
        .get(&table.handle)
        .unwrap();
    assert_eq!(matrix.bindings[1].surface, "wood");
    assert!(matrix.bindings[0].bands[0].sounds.is_none());
    let uf = |_: &App| matches!(srv.get_load_state(&un), Some(LoadState::Failed(_)));
    wt(&mut a, uf);
    wt(&mut a, |x| dn(x, &k0));
    assert!(matches!(st(&a, &k0), Some(St::Ready { .. })));
    let worlds = &a.world().resource::<Assets<Gm>>().get(&k0h).unwrap().worlds;
    let entry = &worlds[&k("fantasy_harbor")];
    assert_eq!(
        (entry.current.to_string().as_str(), entry.sha256.as_str()),
        ("w/current.json", "abc")
    );
    for (i, (p, source, f, t, err)) in bad.into_iter().enumerate() {
        put(p, &source.replace(f, t));
        let bk = k(&format!("b{i}"));
        rq::<Gm>(&mut a, &bk, p);
        wt(&mut a, |x| dn(x, &bk));
        let msg = format!("{:?}", st(&a, &bk)).to_lowercase();
        let evs = &a.world().resource::<Log<Ev>>().0;
        let ready = evs
            .iter()
            .any(|e| e.key == bk && matches!(e.state, St::Ready { .. }));
        assert!(
            !ready && matches!(st(&a, &bk), Some(St::Failed { .. })) && msg.contains(err),
            "{p}: ready={ready} {msg}"
        );
    }
    let mut packed = Value::Null;
    let bin = b"\x04\0\0\0BIN\0\0\0\0\0";
    for (i, (initial, owners, tail, ready)) in [
        (1, vec![true], &bin[..], true),
        (0, vec![false], &bin[..], true),
        (1, vec![false], &bin[..], false),
        (1, vec![true, true], &bin[..], false),
        (1, vec![true], &bin[..4], false),
        (1, vec![true], &bin[..8], false),
        (1, vec![true], &bin[..0], false),
    ]
    .into_iter()
    .enumerate()
    {
        let anchors: Vec<_> = owners
            .iter()
            .map(|on| json!({"capability":{"kind":"ownership","initial":on}}))
            .collect();
        let mut doc =
            json!({"asset":{"version":"2.0"},"extras":{"ashfox":{"hooks":{"anchors":anchors}}}})
                .to_string()
                .into_bytes();
        doc.resize(doc.len().next_multiple_of(4), b' ');
        if tail.is_empty() {
            doc.push(b' ');
        }
        let mut bytes = b"glTF\x02\0\0\0\0\0\0\0".to_vec();
        bytes.extend((doc.len() as u32).to_le_bytes());
        bytes.extend(b"JSON");
        bytes.extend(doc);
        bytes.extend(tail);
        let len = bytes.len() as u32;
        bytes[8..12].copy_from_slice(&len.to_le_bytes());
        let key = k(&format!("fire{i}"));
        let model = json!({"kind":"model","id":"fire","model":"fire.glb","coordinateSystem":"gltf2",
            "unitsPerMeter":1,"clips":[],"requiredExtensions":[],"colliders":{"profile":"prop",
            "colliders":[],"aabb":{"min":[0,0,0],"max":[1,1,1]}},
            "states":{"initial":initial,"parts":[],"transitions":[],"poses":[{"name":"off","code":0,"values":[]},{"name":"on","code":1,"values":[]}]},
            "block":{"mask":3,"frames":[],"meshes":[Mat4::IDENTITY.to_cols_array()],"boxes":[[0,0,0,1,1,1],[0,0,0,1,1,1]],"runs":[[0,0,0,3,0]],"cues":[]},
            "files":[{"path":"extra.bin","sha256":"other","byteLength":1},
                     {"path":"fire.glb","sha256":sha256_hex(&bytes),"byteLength":len}]});
        let mut game: Value = from_str(M).unwrap();
        let mut second = model.clone();
        second["id"] = json!("torch");
        let assets = game["assets"].as_array_mut().unwrap();
        assets.extend([model, second]);
        let path = format!("fire{i}/manifest.json");
        put(&path, &game.to_string());
        packed = game;
        dir.insert_asset(Path::new(&format!("fire{i}/fire.glb")), bytes);
        let handle = rq::<Gm>(&mut a, &key, &path).handle;
        wt(&mut a, |x| dn(x, &key));
        let pack = a.world().resource::<Assets<Gm>>().get(&handle);
        assert_eq!(pack.is_some(), ready, "{tail:?}: {:?}", st(&a, &key));
        if let Some(pack) = pack {
            let blocks = &*pack.worlds[&k("fantasy_harbor")].blocks;
            assert!(matches!(blocks, [a, b] if a.ready() && b.ready()));
        }
    }
    // Kept motion sets are bounded by their bytes, not by the six loads admitted at once.
    let motion = |keys: u32| {
        let mut bin: Vec<u8> = (0..keys).flat_map(|k| (k as f32).to_le_bytes()).collect();
        bin.resize(keys as usize * 16, 0);
        let doc = json!({"asset":{"version":"2.0"},"buffers":[{"byteLength":keys*16}],
            "nodes":[{"extras":{"ashfox":{"id":"root"}}}],
            "bufferViews":[{"buffer":0,"byteLength":keys*4},
                {"buffer":0,"byteOffset":keys*4,"byteLength":keys*12}],
            "accessors":[{"bufferView":0,"componentType":5126,"count":keys,"type":"SCALAR"},
                {"bufferView":1,"componentType":5126,"count":keys,"type":"VEC3"}],
            "animations":[{"name":"c","samplers":[{"input":0,"output":1}],
                "channels":[{"sampler":0,"target":{"node":0,"path":"translation"}},
                    {"sampler":0,"target":{"node":0,"path":"scale"}}],
                "extras":{"ashfoxActions":["c"],"ashfoxLoop":"once","ashfoxDurationSeconds":1}}]});
        glb(&doc.to_string(), &bin)
    };
    let files = [motion(2), motion(26_000)];
    let at = |i| format!("m/motions/s{i}.glb");
    packed["motions"] = (0..20)
        .map(|i| {
            let bytes = &files[usize::from(i > 8)];
            dir.insert_asset(Path::new(&at(i)), bytes.clone());
            json!({"id":format!("s{i}"),"models":["fire"],"sounds":[],"effects":[],
                "clips":[{"name":"c","clipId":"c","durationSeconds":1}],
                "file":{"path":format!("motions/s{i}.glb"),"sha256":sha256_hex(bytes),
                    "byteLength":bytes.len()}})
        })
        .collect();
    put("m/manifest.json", &packed.to_string());
    let load = |i| srv.load::<MotionSet>(at(i));
    let failed = |h: &Handle<_>| matches!(srv.get_load_state(h), Some(LoadState::Failed(_)));
    let settle = |a: &mut App, held: &[Handle<MotionSet>]| {
        wt(a, |_| held.iter().all(|h| failed(h) || srv.is_loaded(h)));
        held.iter().filter(|h| !failed(h)).count()
    };
    let mut kept: Vec<_> = (0..6).map(load).collect();
    assert_eq!(settle(&mut a, &kept), 6);
    kept.extend((6..9).map(load));
    assert_eq!(settle(&mut a, &kept), 9);
    drop((kept, load(9))); // Released sets and a cancelled load leave nothing charged.
    a.update();
    let mut big: Vec<_> = (9..20).map(load).collect();
    settle(&mut a, &big);
    let refused = big.swap_remove(big.iter().position(failed).expect("over budget"));
    let error = format!("{:?}", srv.get_load_state(&refused));
    assert!(error.contains("resident motion budget"), "{error}");
    let (good, again) = (big.pop().unwrap(), refused.path().unwrap().clone());
    srv.reload(good.path().unwrap().clone()); // No room to stage: the last good set stays.
    wt(&mut a, |_| failed(&good));
    assert!(a.world().resource::<Assets<MotionSet>>().contains(&good));
    drop((good, refused));
    (0..2).for_each(|_| a.update());
    assert_eq!(settle(&mut a, &[srv.load(again)]), 1);
    rq::<Gm>(&mut a, &kc, "manifest.json"); // Cached load settles immediately and emits Ready.
    assert!(matches!(st(&a, &kc), Some(St::Ready { .. })));
    a.update();
    let ec = |e: &Ev| e.key == kc && matches!(e.state, St::Ready { .. });
    assert!(a.world().resource::<Log<Ev>>().0.iter().any(ec));
    put("r/manifest.json", M); // Concurrent reloads coalesce; newest wins.
    let rid = rq::<Gm>(&mut a, &kr, "r/manifest.json").handle.id();
    wt(&mut a, |x| dn(x, &kr));
    put("r/manifest.json", &M.replace("abc", "def"));
    let g2 = rl(&mut a, &kr);
    put("r/manifest.json", &M.replace("abc", "ghi"));
    let g3 = rl(&mut a, &kr);
    let r3 = |x: &App| matches!(st(x, &kr), Some(St::Ready { generation: g }) if *g == g3);
    wt(&mut a, r3);
    let manifests = a.world().resource::<Assets<Gm>>();
    let digest = &manifests.get(rid).unwrap().worlds[&k("fantasy_harbor")].sha256;
    let evs = &a.world().resource::<Log<Ev>>().0;
    let mut ready = evs.iter().filter(|e| e.key == kr);
    assert!(g3 > g2 && digest == "ghi");
    assert!(matches!(ready.next().unwrap().state, St::Ready { generation } if generation < g3));
    assert_eq!(ready.next().unwrap().state, St::Ready { generation: g3 });
    assert!(ready.next().is_none());
    // Deliver the two notifications for a failed read on either side of AssetSync.
    fn delay<T: Message>(a: &mut App) {
        let w = a.world_mut();
        let event = w.resource_mut::<Messages<T>>().drain().last().unwrap();
        w.run_schedule(Update);
        w.write_message(event);
    }
    for (name, valid) in [("typed", true), ("untyped", true), ("broken", false)] {
        let p = format!("{name}/manifest.json");
        put(&p, "{}");
        let (key, peer) = (k(name), k(&format!("{name}_peer")));
        let h = rq::<Gm>(&mut a, &key, &p).handle;
        rq::<Gm>(&mut a, &peer, &p);
        let generation = rl(&mut a, &key);
        let end = Instant::now() + Duration::from_secs(5);
        while !matches!(srv.get_load_state(&h), Some(LoadState::Failed(_))) {
            assert!(Instant::now() < end);
            a.world_mut().run_schedule(PreUpdate);
        }
        put(&p, if valid { M } else { "{}" });
        if name == "typed" {
            delay::<bevy::asset::UntypedAssetLoadFailedEvent>(&mut a);
        } else {
            delay::<bevy::asset::AssetLoadFailedEvent<Gm>>(&mut a);
        }
        wt(&mut a, |x| dn(x, &key) && dn(x, &peer));
        assert!(matches!(st(&a, &peer), Some(St::Failed { .. })));
        let events = &a.world().resource::<Log<Ev>>().0;
        for id in [&key, &peer] {
            assert_eq!(events.iter().filter(|e| &e.key == id).count(), 1);
        }
        if valid {
            assert_eq!(st(&a, &key), Some(&St::Ready { generation }));
            let m = a.world().resource::<Assets<Gm>>().get(&h).unwrap();
            assert_eq!(m.worlds[&k("fantasy_harbor")].sha256, "abc");
        } else {
            assert!(
                matches!(st(&a, &key), Some(St::Failed { generation: g, .. }) if *g == generation)
            );
        }
    }
    put("s/manifest.json", M); // Reload+exit releases handle; no Pending(0).
    a.world_mut().resource_mut::<NextState<_>>().set(Active);
    a.update();
    let r = rq::<Gm>(&mut a, &ks, "s/manifest.json");
    let sid = r.handle.id();
    let ent = a.world_mut().spawn((r, DespawnOnExit(Active))).id();
    assert!(a.world().get::<St>(ent).is_none());
    wt(&mut a, |x| dn(x, &ks));
    rl(&mut a, &ks);
    a.world_mut().resource_mut::<NextState<_>>().set(Idle);
    a.update();
    a.update();
    let h = a.world().resource::<Tr>().handle::<Gm>(&ks);
    let got = a.world().resource::<Assets<Gm>>().get(sid);
    assert!(a.world().get_entity(ent).is_err() && h.is_none() && got.is_none());
    assert!(matches!(st(&a, &ks), Some(St::Cancelled { .. })));
    let r1 = rq::<Gm>(&mut a, &ko, "manifest.json"); // Stale owner cannot cancel replacement.
    let e1 = a.world_mut().spawn(r1).id();
    let r2 = rq::<Gm>(&mut a, &ko, "manifest.json");
    let e2 = a.world_mut().spawn(r2).id();
    a.world_mut().despawn(e1);
    a.update();
    assert!(matches!(st(&a, &ko), Some(St::Ready { .. })));
    a.world_mut().despawn(e2);
    a.update();
    assert!(matches!(st(&a, &ko), Some(St::Cancelled { .. })));
    rq::<Gm>(&mut a, &kx, "missing/manifest.json"); // Cancel before the failure reaches AssetSync.
    let sys = move |mut t: ResMut<Tr>, mut c: Commands| {
        let _ = t.cancel(&kx, &mut c);
    };
    a.add_systems(PreUpdate, sys);
    a.update();
    a.update();
    assert!(matches!(st(&a, &k("x")), Some(St::Cancelled { .. })));
}
#[test]
fn floating_origin_oracle_jitter_and_hierarchy() {
    type Sh = OriginShiftEvent;
    let mut a = App::new();
    let ps = (MinimalPlugins, AshfoxOriginPlugin);
    a.add_plugins(ps).insert_resource(Log::<Sh>(vec![]));
    a.add_observer(|e: On<Sh>, mut l: ResMut<Log<Sh>>| l.0.push(*e.event()));
    let obs = a.world_mut().spawn(FloatingOriginObserver).id();
    let w = a.world();
    assert!(w.get::<FloatingOriginRoot>(obs).is_some() && w.get::<GridCell>(obs).is_some());
    assert!(w.get::<Transform>(obs).is_some() && w.get::<CellLocalOffset>(obs).is_some());
    let (co, rel) = (Vec3::new(1.5, 2.0, -3.25), DVec3::new(42.3, -1.7, 19.1));
    let (cs, mut h0) = (DEFAULT_CELL_SIZE_M, InterpolationHistory::default());
    h0.prev_translation = DVec3::X * 10.0;
    h0.curr_translation = DVec3::new(12.5, 0.5, -1.0);
    let root = a.world_mut().spawn((FloatingOriginRoot, h0)).id();
    let ch = (Transform::from_translation(co), ChildOf(root));
    let child = a.world_mut().spawn(ch).id();
    let vel0 = h0.curr_translation - h0.prev_translation;
    let bound = local_quantization_bound(cs);
    let (mut jit, mut o) = (0.0_f64, DVec3::ZERO);
    let pos = |x: &App, e| x.world().get::<Transform>(e).unwrap().translation;
    let gc = |x: &App, e| *x.world().get::<GridCell>(e).unwrap();
    let gl = |x: &App, e| x.world().get::<CellLocalOffset>(e).unwrap().0;
    let set = |x: &mut App, e, c, l| {
        *x.world_mut().get_mut::<GridCell>(e).unwrap() = c;
        x.world_mut().get_mut::<CellLocalOffset>(e).unwrap().0 = l;
    };
    for b in [0.0, 1e4, -1e4, 1e5, -1e5, 1e6, -1e7] {
        o = DVec3::new(b - 511.7, -b * 0.125, b * 0.5 + 511.3);
        let (tc, tl) = normalize_cell_local(GridCell::default(), o, cs).unwrap();
        let (rc, rl) = normalize_cell_local(GridCell::default(), o + rel, cs).unwrap();
        set(&mut a, obs, tc, tl);
        set(&mut a, root, rc, rl);
        a.update();
        let (op, rp) = (pos(&a, obs), pos(&a, root));
        let res = (op.as_dvec3() - tl).abs().max_element();
        let j = ((rp - op).as_dvec3() - rel).abs().max_element();
        assert!(res <= bound);
        jit = jit.max(j);
        println!("REGIME {b:.0} {} {res:.6e} {j:.6e}", tc.0);
    }
    let (step, sc, sl) = (DVec3::new(1037.3, -19.7, -1111.1), gc(&a, obs), gl(&a, obs));
    for dir in [1.0_f64, -1.0] {
        for _ in 0..1_200 {
            let d = step * dir;
            o += d;
            a.world_mut().get_mut::<CellLocalOffset>(obs).unwrap().0 += d;
            a.world_mut().get_mut::<CellLocalOffset>(root).unwrap().0 += d;
            a.update();
            let (oc, ol, ot, rt) = (gc(&a, obs), gl(&a, obs), pos(&a, obs), pos(&a, root));
            let err = (to_world_f64(oc, ol, cs).unwrap() - o).abs().max_element();
            assert!(err < 1e-6 && (ot.as_dvec3() - ol).abs().max_element() <= bound);
            jit = jit.max(((rt - ot).as_dvec3() - rel).abs().max_element());
        }
    }
    let h = a.world().get::<InterpolationHistory>(root).unwrap();
    let v = h.curr_translation - h.prev_translation - vel0;
    let dv = v.abs().max_element();
    let shifts = a.world().resource::<OriginAnchor>().shift_count;
    assert!(gc(&a, obs) == sc && (gl(&a, obs) - sl).abs().max_element() < 1e-9);
    assert!(pos(&a, child) == co && dv < 1e-6 && shifts >= 2_400);
    assert!(!a.world().resource::<Log<Sh>>().0.is_empty());
    let ov = normalize_cell_local(GridCell(IVec3::MAX), DVec3::splat(cs), cs);
    assert!(matches!(ov, Err(OriginError::CellOverflow { .. })));
    println!("ORACLE shifts={shifts} max_jit={jit:.6e} bound={bound:.6e}");
}
#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    let env = std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR must be set");
    let dir = Path::new(&env);
    let rj = |p: &Path| serde_json::from_slice::<Value>(&std::fs::read(p).unwrap()).unwrap();
    let mr = rj(&dir.join("manifest.json"));
    let ap = AssetPlugin {
        file_path: env.clone(),
        ..Default::default()
    };
    let (mut a, kp) = (mk(None, ap), AssetKey::new("real_pack").unwrap());
    let mh = rq::<Gm>(&mut a, &kp, "manifest.json").handle;
    wt(&mut a, |x| dn(x, &kp));
    assert!(matches!(st(&a, &kp), Some(St::Ready { .. })));
    let m = a.world().resource::<Assets<Gm>>().get(&mh).unwrap().clone();
    assert_eq!(m.format, mr["format"].as_str().unwrap());
    assert_eq!(m.assets.len(), mr["assets"].as_array().unwrap().len());
    for p in &m.shared_texture_paths {
        assert!(dir.join(p.path()).is_file());
    }
    for (wid, world) in &m.worlds {
        let kw = AssetKey::new(format!("{wid}_generation")).unwrap();
        let at = world.current.to_string();
        let gh = rq::<AshfoxRegionalGeneration>(&mut a, &kw, &at).handle;
        wt(&mut a, |x| dn(x, &kw));
        let generations = a.world().resource::<Assets<AshfoxRegionalGeneration>>();
        let found = generations.get(&gh).unwrap();
        assert_eq!(found.current_sha256, world.sha256);
        for t in found.index.tiles.values() {
            let Some(r) = t.sections.get("ray") else {
                continue;
            };
            let path = regional_file_path(&world.current, &found.name, &t.pack.path).unwrap();
            let pack = std::fs::read(dir.join(path.path())).unwrap();
            let bytes = &pack[r.offset as usize..(r.offset + r.length) as usize];
            verify_regional_bytes(bytes, &r.sha256, "ray").unwrap();
            regional::read_ray_section(bytes, [t.x, t.z]).unwrap();
        }
        println!("REAL_EXPORT {wid} {}", found.index.tiles.len());
    }
}

#[test]
fn regional_vectors_select_and_walk_alike() {
    use ashfox_bevy_foundation::regional::*;
    let vectors: Value = from_str(include_str!("../../../../spec/regionalVectors.json")).unwrap();
    let list = |v: &Value| v.as_array().unwrap().clone();
    let ray: Vec<u8> = from_value(vectors["ray"].clone()).unwrap();
    let section = read_ray_section(&ray, [0, 0]).unwrap();
    let cells: Vec<_> = section.bricks().map(|b| b.cell(511).unwrap()[3]).collect();
    assert_eq!(cells, [255, 255, 0]);
    assert!(read_ray_section(&ray[..ray.len() - 1], [0, 0]).is_err());
    for [at, value] in from_value::<Vec<[usize; 2]>>(vectors["badRay"].clone()).unwrap() {
        let mut bad = ray.clone();
        bad[at] = value as u8;
        assert!(read_ray_section(&bad, [0, 0]).is_err());
    }
    let pair = |v: &Value| from_value::<[i64; 2]>(v.clone()).unwrap();
    let number = |v: &Value| v.as_f64().unwrap();
    use bevy::tasks::ComputeTaskPool;
    use spatial::{
        Frame, Instance, SpatialAllowance, SpatialPlugin, SpatialQuery, SpatialWorld, read_spatial,
    };
    let s = &vectors["spatial"];
    for (surface, normal, valid) in [
        (json!(0), "north", true),
        (json!(u32::MAX), "south", true),
        (json!("oak"), "east", true),
        (json!(1.0), "west", true),
        (json!(-1), "north", false),
        (json!(4294967296_u64), "south", false),
        (json!(1.5), "west", false),
        (json!(""), "east", false),
        (json!(0), "", false),
        (json!(0), "up", false),
    ] {
        let mut sample = s["body"].clone();
        sample["boxes"] = json!([["terrain", surface, 0, 0, 0, 16, 16, 16]]);
        sample["ports"] = json!([{"id":"a","schema":"b","position":[0,0,0],"normal":normal}]);
        assert_eq!(read_spatial(sample.to_string().as_bytes()).is_ok(), valid);
        sample["ports"][0].as_object_mut().unwrap().remove("normal");
        assert!(read_spatial(sample.to_string().as_bytes()).is_err());
    }
    let body = read_spatial(s["body"].to_string().as_bytes()).unwrap();
    let revision: RegionalRevision = from_value(s["revision"].clone()).unwrap();
    let e = [Instance::new("e".into(), &body, Frame::IDENTITY)];
    let mut app = App::new();
    app.add_plugins((MinimalPlugins, SpatialPlugin));
    let budget = spatial::SpatialBudget::default();
    let layers: spatial::SpatialLayers = from_value(s["authoredLayers"].clone()).unwrap();
    let (mut world, mut credit) =
        SpatialWorld::new(revision.clone(), 1., 64, budget, layers.clone()).unwrap();
    let mut scratch = world.scratch();
    let a = spatial::SupportSample {
        revision: &revision,
        id: "e",
        frame: Frame::IDENTITY,
    };
    let mut b = a;
    b.frame.pos = [2., 0., 0.];
    b.frame.basis = [[0., 0., -1.], [0., 1., 0.], [1., 0., 0.]];
    let carry =
        |end| world.support_points(DVec3::X, spatial::SupportMotion::Sampled([Some(a), end]));
    assert_eq!(carry(Some(b)).unwrap(), [DVec3::X, DVec3::new(2., 0., -1.)]);
    assert!(matches!(carry(None), Err(RegionalError::Unavailable(_))));
    let stale = RegionalRevision {
        revision: revision.revision + 1,
        ..revision.clone()
    };
    assert!(matches!(
        carry(Some(spatial::SupportSample {
            revision: &stale,
            ..b
        })),
        Err(RegionalError::Stale(_))
    ));
    b.frame.basis[0] = [0.; 3];
    assert!(matches!(carry(Some(b)), Err(RegionalError::Invalid(_))));
    let mut readers = [world.scratch(), world.scratch()];
    let mut prop = s["body"].clone();
    prop["boxes"] = json!([]);
    let vertices: Vec<_> = (0..16)
        .map(|i| {
            let (z, x) = (f64::from(i % 8) * std::f64::consts::FRAC_PI_4).sin_cos();
            [x, f64::from(i / 8), z]
        })
        .collect();
    prop["solids"] = json!([{"shape":"convex","bone":"shell","vertices":vertices}]);
    let prop = read_spatial(prop.to_string().as_bytes()).unwrap();
    let props = [Instance::new("e".into(), &prop, Frame::IDENTITY)];
    let casts = [(0., 4., "hit"), (0.95, 1.1, "miss")].map(|(z, travel, status)| {
        json!({"name":"octagon","status":status,"query":{"origin":[2,0.5,z],"limit":1,
            "probe":{"kind":"box","half":[0.05,0.05,0.05]},
            "path":{"kind":"cast","direction":[1,0,0],"travel":travel}}})
    });
    for row in casts.into_iter().chain(list(&s["cases"])) {
        let octagon = row["name"] == "octagon";
        let e = if octagon { &props } else { &e };
        let q: SpatialQuery = from_value(row["query"].clone()).unwrap();
        let chunk = |k: &str| {
            let empty = k == "v/0/-1/0" || row["missing"] == "v/0/0/0";
            (row["missing"] != k).then_some(if empty { &[] } else { e.as_slice() })
        };
        if row["name"] == "unloaded" {
            world.pose(e, 0., |_, _| DVec3::ZERO);
            world.pose([], 0., |_, _| DVec3::ZERO);
        }
        let result = q.query(&revision, 1., 64, &layers, chunk, |_| DVec3::ZERO);
        for tile in [-1, 0]
            .into_iter()
            .flat_map(|x| [-1, 0].map(|z| TileKey::new(0, x, z)))
        {
            world.evict(tile);
            if let Some(items) = chunk(&tile.chunk_key("v")) {
                let ticket = world.request(tile);
                assert!(world.publish(ticket.prepare(items)));
            }
        }
        if row["name"] == "water" {
            let west = TileKey::new(0, -1, 0);
            let ticket = world.request(west);
            let mut other = s["body"].clone();
            other["media"].as_array_mut().unwrap().reverse();
            other["boxes"] = json!([["water", 1, -16, 16, 0, 0, 24, 16]]);
            let neighbour = read_spatial(other.to_string().as_bytes()).unwrap();
            assert!(world.publish(ticket.prepare(&[Instance::new(
                "west".into(),
                &neighbour,
                Frame::IDENTITY
            )])));
            let mut previous = None;
            for (x, y, state, event) in [
                (-0.5, 1.25, "submerged", "enter"),
                (0.5, 1.25, "submerged", "stay"),
                (0.5, 1.5, "surface", "stay"),
                (0.5, 2., "dry", "exit"),
                (0.5, 5., "submerged", "enter"),
                (0.5, 1.25, "submerged", "exit"),
            ] {
                let hit = world
                    .medium_at(
                        DVec3::new(x, y, 0.5),
                        0.,
                        previous.as_ref(),
                        &mut scratch,
                        &mut credit,
                    )
                    .unwrap();
                assert_eq!((hit.state, hit.events[0].0), (state, event));
                previous = hit.medium;
            }
            world.evict(west);
            assert!(
                world
                    .medium_at(
                        DVec3::new(-0.5, 1.25, 0.5),
                        0.,
                        None,
                        &mut scratch,
                        &mut credit
                    )
                    .is_none()
            );
            assert_eq!(
                world
                    .medium_at(DVec3::splat(0.5), 2., None, &mut scratch, &mut credit)
                    .unwrap()
                    .weight,
                0.25
            );
        }
        if row["name"] == "ray" || row["name"] == "seam" {
            let mut probe = acoustics::RoomProbe::new(&world);
            let ear = q.origin.into();
            let state = probe.measure(&world, &mut credit, ear, &Default::default(), None);
            let known = row["name"] == "ray";
            assert_eq!(state.measured_at.is_some(), known);
            if !known {
                assert_eq!((state.openness, state.send), (1., 0.));
            } else {
                assert_eq!(state.reflections[0], 2. / 343.);
                // The eye's own air is dark; exposure reads the light at the surface it sees.
                let program = Default::default();
                let mut read = |at, sky: Option<f64>, last: Option<&acoustics::Observation>| {
                    let light = |p: DVec3| {
                        sky.map(|value| acoustics::LocalField {
                            sky: if p.x > ear.x + 0.5 { value } else { 0. },
                            ..Default::default()
                        })
                    };
                    let mut eye =
                        probe.observe_light(&world, &mut credit, at, &program, None, light);
                    eye.blend(last, 0.);
                    eye
                };
                let lit = read(ear, Some(0.5), None);
                assert!(!lit.field.rain && lit.lit[0] > 0.);
                let held = read(ear, None, Some(&lit));
                assert_eq!((held.field, held.lit), (lit.field, lit.lit));
                assert_eq!(read(ear, Some(0.), Some(&held)).lit, [0.; 2]);
                for eye in [
                    read(ear, None, None),
                    read(ear + DVec3::X * 9., None, Some(&held)),
                ] {
                    assert!(eye.reset && eye.field.rain && eye.field.sky == 1.);
                    assert_eq!((eye.room.openness, eye.room.send), (1., 0.));
                }
            }
            assert_eq!(
                probe.obstructed(&world, &mut credit, ear, DVec3::new(1.5, 0.5, 0.5)),
                known.then_some(true)
            );
        }
        if octagon {
            let small = world.query(&q, &mut scratch, &mut credit.split(64));
            assert_eq!(small.status, "truncated");
        }
        let before = credit.remaining();
        let answer = world.query(&q, &mut scratch, &mut credit);
        let cost = before - credit.remaining();
        let snapshot = &world;
        let query = &q;
        let shares = ComputeTaskPool::get().scope(|pool| {
            for reader in &mut readers {
                let mut share = credit.split(cost + 1);
                let expected = &answer;
                pool.spawn(async move {
                    let got = snapshot.query(query, reader, &mut share);
                    assert_eq!(got.candidates, expected.candidates);
                    assert_eq!(got.status, expected.status);
                    assert_eq!(format!("{:?}", got.hits), format!("{:?}", expected.hits));
                    assert_eq!(share.remaining(), 1);
                    share
                });
            }
        });
        for share in shares {
            assert!(credit.join(share));
        }
        assert_eq!(before - credit.remaining(), 3 * cost);
        assert_eq!(answer.status, result.status);
        assert_eq!(answer.revision, &revision);
        assert_eq!(answer.hits.len(), result.hits.len());
        for (hit, expected) in answer.hits.iter().zip(&result.hits) {
            assert_eq!(&*hit.id, expected.id);
            if octagon {
                assert_eq!(hit.normal, expected.normal);
            }
            assert!((hit.distance - expected.distance).abs() < 1e-10);
        }
        assert_eq!(result.status, row["status"], "{}", row["name"]);
        if let Some(d) = row["distance"].as_f64() {
            assert!((result.hits[0].distance - d).abs() < 1e-10);
        }
    }
    let mut seed = 4177_u32;
    let mut sample = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        f64::from(seed) / f64::from(u32::MAX) * 2. - 1.
    };
    let mut q: SpatialQuery = from_value(s["cases"][0]["query"].clone()).unwrap();
    for i in 0..500 {
        let dx = if i % 2 == 0 { 1. } else { -1. };
        q.origin = [0.5 - 1.5 * dx, 0.5 + sample(), 0.5 + sample()];
        q.path = spatial::Path::Cast {
            direction: DVec3::new(dx, sample(), sample()).normalize().into(),
            travel: 3.,
        };
        q.probe = match i % 3 {
            0 => spatial::Probe::Point,
            1 => spatial::Probe::Box {
                half: [0.125, 0.25, 0.25],
            },
            _ => spatial::Probe::Capsule {
                axis: [0., 0.25, 0.],
                radius: 0.2,
            },
        };
        let expected = q.query(&revision, 1., 64, &layers, |_| Some(&e), |_| DVec3::ZERO);
        let got = world.query(&q, &mut scratch, &mut credit);
        assert_eq!(got.status, expected.status, "cast {i}");
        if let Some(h) = expected.hits.first() {
            assert!((got.hits[0].distance - h.distance).abs() < 1e-9, "cast {i}");
        }
    }
    let tile = TileKey::new(0, 0, 0);
    let stale = world.request(tile);
    let held = world.pin().unwrap();
    world.evict(tile);
    let ray: SpatialQuery = from_value(s["cases"][0]["query"].clone()).unwrap();
    assert_eq!(held.query(&ray, &mut scratch, &mut credit).status, "hit");
    assert_eq!(
        world.query(&ray, &mut scratch, &mut credit).status,
        "unknown"
    );
    let current = world.request(tile);
    assert!(!world.publish(stale.prepare(&e)));
    assert!(world.publish(current.prepare(&e)));
    world.pose(&e, 1., |_, _| -DVec3::X * 2.);
    let q = from_value(s["cases"][5]["query"].clone()).unwrap();
    for (x, status) in [(-1., "miss"), (0.25, "hit"), (0.3, "hit")] {
        let mut now = s["cases"][5]["query"].clone();
        now["origin"][0] = json!(x);
        now["path"]["travel"] = json!(0.);
        for path in [now["path"].clone(), json!({"kind":"overlap"})] {
            now["path"] = path;
            let query = from_value(now.clone()).unwrap();
            let answer = world.query(&query, &mut scratch, &mut credit);
            assert_eq!(answer.status, status, "door at {x}");
            assert!(answer.hits.iter().all(|h| h.start_overlap));
        }
    }
    let initial = credit.remaining();
    let hit = &world.query(&q, &mut scratch, &mut credit).hits[0];
    assert!((hit.distance - 0.625).abs() < 1e-10);
    assert_eq!(hit.velocity, -DVec3::X * 2.);
    #[derive(bevy::prelude::Component)]
    struct Lane<const N: usize>(
        ashfox_spatial::spatial::SpatialAllowance,
        spatial::SpatialScratch,
    );
    #[derive(Resource)]
    struct Probe(SpatialQuery);
    fn read<const N: usize>(
        world: Res<SpatialWorld>,
        probe: Res<Probe>,
        mut lanes: Query<&mut Lane<N>>,
    ) {
        lanes.par_iter_mut().for_each(|mut lane| {
            let Lane(share, scratch) = &mut *lane;
            let answer = world.query(&probe.0, scratch, share);
            assert_eq!(answer.status, "hit");
            assert!((answer.hits[0].distance - 0.625).abs() < 1e-10);
        });
    }
    app.add_systems(FixedUpdate, (read::<0>, read::<1>))
        .insert_resource(Probe(q))
        .insert_resource(world);
    let before = credit.remaining();
    let cost = initial - before;
    let entities: Vec<_> = (0..32)
        .map(|_| {
            app.world_mut()
                .spawn((
                    Lane::<0>(credit.split(cost), Default::default()),
                    Lane::<1>(credit.split(cost), Default::default()),
                ))
                .id()
        })
        .collect();
    app.world_mut().run_schedule(FixedUpdate);
    for id in entities {
        let mut entity = app.world_mut().entity_mut(id);
        let (a, b) = entity.take::<(Lane<0>, Lane<1>)>().unwrap();
        assert_eq!(a.0.remaining() + b.0.remaining(), 0);
        assert!(credit.join(a.0) && credit.join(b.0));
        entity.despawn();
    }
    assert_eq!(before - credit.remaining(), 64 * cost);
    let mut world = app.world_mut().remove_resource::<SpatialWorld>().unwrap();
    let q = from_value(s["cases"][5]["query"].clone()).unwrap();
    world.refit(1., |_, key| (e[0].frame(key), DVec3::ZERO));
    assert!((world.query(&q, &mut scratch, &mut credit).hits[0].distance - 1.25).abs() < 1e-10);
    let pivot = world.query(&q, &mut scratch, &mut credit).hits[0].point - 2. * DVec3::X;
    let other = Instance::new("a".into(), &body, Frame::IDENTITY);
    world.pose([&e[0], &other], 0., |_, _| DVec3::NAN);
    assert_eq!(world.query(&q, &mut scratch, &mut credit).status, "miss");
    let (x, y, z, zero) = (DVec3::X, DVec3::Y, DVec3::Z, DVec3::ZERO);
    for (linear, angular_velocity, pivot, expected) in [
        (zero, 2. * y, pivot, &[y, -4. * z][..]),
        (zero, DVec3::NAN, pivot, &[y]),
        (x, zero, pivot, &[y, x]),
        (x, zero, DVec3::INFINITY, &[y]),
        (x, zero, pivot, &[y, x]),
        (DVec3::NAN, zero, pivot, &[y]),
        (zero, y * f64::MAX, pivot, &[]),
    ] {
        let epoch = world.epoch();
        let motion = spatial::RigidVelocity {
            linear,
            angular_velocity,
            pivot,
        };
        world.refit(0., |id, key| {
            (e[0].frame(key), if id == "a" { y.into() } else { motion })
        });
        assert!(world.epoch() > epoch);
        let answer = world.query(&q, &mut scratch, &mut credit);
        let empty = expected.is_empty();
        assert_eq!(answer.status, if empty { "truncated" } else { "hit" });
        let velocities = answer.hits.iter().map(|h| h.velocity);
        assert!(velocities.eq(expected.iter().copied()));
    }
    let budget = spatial::SpatialBudget {
        frame: 3,
        ..Default::default()
    };
    let (world, mut old) = SpatialWorld::new(revision, 1., 64, budget, layers).unwrap();
    assert_eq!(world.query(&q, &mut scratch, &mut credit).status, "invalid");
    assert!(!old.join(credit.0));
    app.insert_resource(world);
    for _ in 0..3 {
        app.update();
        let mut frame = app
            .world_mut()
            .remove_resource::<SpatialAllowance>()
            .unwrap();
        let world = app.world().resource::<SpatialWorld>();
        assert_eq!(world.query(&q, &mut scratch, &mut old).status, "invalid");
        assert!(!frame.join(old.0));
        for status in ["unknown", "truncated"] {
            app.world_mut().run_schedule(FixedUpdate);
            let world = app.world().resource::<SpatialWorld>();
            assert_eq!(world.query(&q, &mut scratch, &mut frame).status, status);
        }
        assert_eq!(frame.remaining(), 0);
        old = frame;
    }
    let (set, header) = (&vectors["selection"], &vectors["selection"]["header"]);
    let start = RegionalRoots {
        tile_blocks: number(&header["tileBlocks"]) as u32,
        root_level: number(&header["rootLevel"]) as u32,
        roots: &from_value::<Vec<[i32; 2]>>(header["roots"].clone()).unwrap(),
    };
    let node = |key: TileKey| {
        let tiles = list(&set["tiles"]);
        let tile = tiles.iter().find(|t| t["key"] == key.to_string())?;
        let [children, error, way] =
            ["children", "errorTicks", "wayEdgeErrorBlocks"].map(|k| number(&tile[k]));
        Some((children as u8, error as u32, way as i32))
    };
    for case in list(&set["cases"]) {
        let reach = number(&case["reach"]) as u32;
        let found = select_regional_tiles(start, node, pair(&case["eye"]), reach, |_| {
            case["pixels"].as_f64().unwrap_or(1.0)
        });
        let found: Vec<_> = found.iter().map(ToString::to_string).collect();
        assert_eq!(json!(found), case["shown"], "{}", case["name"]);
        // Plants stand exactly while their finest tile is shown by the same rule.
        for tile in list(&set["tiles"]) {
            let key: Vec<i32> = tile["key"]
                .as_str()
                .unwrap()
                .split('/')
                .filter_map(|n| n.parse().ok())
                .collect();
            if let [0, x, z] = key[..] {
                let (key, eye) = (TileKey::new(0, x, z), pair(&case["eye"]).map(|v| v as f64));
                let pixels = case["pixels"].as_f64().unwrap_or(1.0);
                let slack = regional_fine_slack(start, node, key, eye, reach, |_| pixels);
                assert_eq!(
                    slack > 0.,
                    found.contains(&key.to_string()),
                    "{}",
                    case["name"]
                );
            }
        }
    }
    let (movement, actor) = (&vectors["movement"], &vectors["movement"]["actor"]);
    for case in [list(&movement["ways"]), list(&movement["poses"])].concat() {
        let rows: Vec<String> = from_value(case["rows"].clone()).unwrap();
        let [ox, oz] = pair(&case["origin"]);
        let world: Option<[i64; 4]> = case.get("world").map(|w| from_value(w.clone()).unwrap());
        let ground = |x: i64, z: i64| {
            if world.is_some_and(|[x0, z0, x1, z1]| x < x0 || z < z0 || x >= x1 || z >= z1) {
                return Some(None);
            }
            let row = rows.get((z - oz) as usize);
            match row.and_then(|row| row.chars().nth((x - ox) as usize)) {
                Some(' ') => None,
                mark => Some(mark.and_then(|m| m.to_digit(10)).map(|d| d as i32)),
            }
        };
        let answer = if case.get("home").is_none() {
            let [from, to] = ["from", "to"].map(|k| {
                let p = &case[k];
                (
                    [p[0].as_i64().unwrap(), p[1].as_i64().unwrap()],
                    p[2].as_i64().map(|n| n as i32),
                )
            });
            json!(find_regional_way(
                ground,
                from,
                to,
                |x, z| {
                    case["upper"]
                        .get((z - oz) as usize)
                        .and_then(Value::as_str)
                        .and_then(|row| row.chars().nth((x - ox) as usize))
                        .and_then(|m| m.to_digit(10))
                        .map(|d| d as i32)
                        .into_iter()
                        .collect()
                },
                |_, _| Some(true)
            ))
        } else {
            let home = pair(&case["home"]).map(|v| v as f64 + 0.5);
            let legs = plan_regional_walk(ground, actor["id"].as_str().unwrap(), home);
            let [speed, dwell] = ["blocksPerSecond", "dwellSeconds"].map(|k| number(&actor[k]));
            let seconds = number(&case["milliseconds"]) / 1000.0;
            let pose = legs.and_then(|legs| regional_pose_at(&legs, speed, dwell, seconds));
            pose.map_or(Value::Null, |p| {
                let [x, z, tick] = [p.x, p.z, p.tick].map(|v| (v * 1000.0).round() as i64);
                json!({ "x": x, "z": z, "tick": tick, "turn": p.turn, "walking": p.walking })
            })
        };
        assert_eq!(answer, case["expect"], "{}", case["name"]);
    }
    // Flocks have no shared case: these are poses of the TypeScript rule, in thousandths.
    let flock: RegionalFlight = from_value(json!({ "id": "w:1:w/populate:gulls:flock",
        "archetype": 4, "count": 6, "home": { "x": -40, "z": -20 }, "radius": 12, "reach": 1,
        "altitude": 69, "extent": { "down": 2, "up": 3 } }))
    .unwrap();
    for (member, seconds, at, flapping) in [
        (0, 0.0, [-22872, 16838, -14173, -968], false),
        (5, 17.5, [-20075, 17706, -4567, 1557], true),
    ] {
        let pose = regional_flight_at(&flock, member, 3.0, 0.5, seconds);
        let [x, y, z] = pose.at;
        let got = [x, y, z, pose.yaw].map(|v| (v * 1000.0).round() as i64);
        assert_eq!((got, pose.flapping), (at, flapping), "member {member}");
    }
}

#[test]
fn one_sweep_meets_cells_and_boxes_without_cells() {
    use ashfox_bevy_foundation::regional::{spatial::*, *};
    use ashfox_spatial::voxels::core::*;
    let cube = [&[1, 0, 0, 0, 63, 1, 0][..], &[0; 12], &[1, 0], &[0; 8]].concat();
    let cube = [&cube[..], &[1, 0, 0, 0, 64, 64, 64], &[0; 12]].concat();
    let (palette, air) = (
        Palette::decode(&cube).unwrap(),
        Light {
            emission: 0,
            loss: 255,
        },
    );
    let rows = [Block::link("wall", &palette, 1, &[1], &[air], [0; 2]).unwrap()];
    let mut base = [0; CELLS];
    base[address([4, 0, 8]).1] = 1;
    let (placement, lighting) = (Placement::decode(&[0; 21]).unwrap(), Lighting::Unlit);
    let (demand, key) = (Demand::Simulation, [0; 3]);
    let tile = [Tile {
        key,
        placement,
        demand,
        base: Some(&base),
        lighting,
    }];
    let (world, digest, generation, revision) = ("w", "d", 1, 0);
    let at = Revision {
        world,
        digest,
        generation,
        revision,
    };
    let budget = Budget {
        resident: 1,
        pages: 1,
        records: 64,
        edits: 2,
        steps: CELLS,
    };
    let cells = std::sync::Arc::new(World::open(at, &rows, &tile, budget).unwrap());
    let edit = [Edit {
        cell: Cell(0, [4, 0, 8]),
        before: 1,
        after: 0,
    }];
    let next = Command {
        expected: at,
        sequence: 1,
    };
    let opened = cells
        .commit(next, &edit, &[], &[], &mut || false)
        .unwrap()
        .snapshot;

    // Two blocks along X before its quarter turn. The neighbour has cells, so its boxes stay out.
    let part = json!({"boxes":[["structure","oak",0,0,0,32,16,16],["trigger",0,0,16,0,32,64,16]],
        "frames":{},"solids":[],"sockets":[],"ports":[]});
    let body = read_spatial(part.to_string().as_bytes()).unwrap();
    let turned = [[0., 0., -1.], [0., 1., 0.], [1., 0., 0.]];
    let put = |id: &str, pos| Instance::new(id.into(), &body, Frame { pos, basis: turned });
    let mut items = [put("box", [20., 0., 9.]), put("doorway", [8., 0., 9.])];
    items[0].solid = true;
    let tag = RegionalRevision {
        world: "w".into(),
        generation: 1,
        base_digest: "d".into(),
        revision: 0,
    };
    let (mut boxes, _) =
        SpatialWorld::new(tag, 1., 64, Default::default(), Default::default()).unwrap();
    let leaf = TileKey::new(0, 0, 0);
    let ticket = boxes.request(leaf);
    assert!(boxes.publish(ticket.prepare(&items)));
    let go = |cells: &World, [x, y, z]: [f64; 3], delta| {
        let bounds = Bounds {
            min: [x - 0.25, y, z - 0.25],
            max: [x + 0.25, y + 1.5, z + 0.25],
        };
        boxes
            .sweep(cells, bounds, delta, 1)
            .unwrap()
            .map(|hit| (hit.time, hit.normal))
    };
    // The turned box fills 20..21 by 7..9. From four sides, and in one long step.
    for (from, delta, time, normal) in [
        ([17.75, 0., 8.], [4., 0., 0.], 0.5, [-1, 0, 0]),
        ([23.25, 0., 8.], [-4., 0., 0.], 0.5, [1, 0, 0]),
        ([20.5, 0., 4.75], [0., 0., 4.], 0.5, [0, 0, -1]),
        ([20.5, 0., 11.25], [0., 0., -4.], 0.5, [0, 0, 1]),
        ([11.75, 0., 8.], [32., 0., 0.], 0.25, [-1, 0, 0]),
        ([3.75, 0., 8.5], [32., 0., 0.], 0., [-1, 0, 0]),
        ([23.25, 0., 8.5], [-20., 0., 0.], 0.1, [1, 0, 0]),
    ] {
        assert_eq!(go(&cells, from, delta), Some((time, normal)), "{from:?}");
    }
    // Along a face, over the step, through the doorway, above the cleared cell.
    assert_eq!(go(&cells, [19.75, 0., 8.], [0., 0., 4.]), None);
    assert_eq!(go(&cells, [19.75, 1., 8.], [1., 0., 0.]), None);
    assert_eq!(go(&cells, [6., 0., 8.5], [4., 0., 0.]), None);
    assert_eq!(
        go(&opened, [3.75, 0., 8.5], [32., 0., 0.]),
        Some((0.5, [-1, 0, 0]))
    );
    // A start inside leaves by the nearest face and along it, never deeper.
    let inside = [20., 0., 8.];
    assert_eq!(go(&cells, inside, [0.; 3]), Some((0., [0; 3])));
    assert_eq!(go(&cells, inside, [-4., 0., 1.]), None);
    assert_eq!(go(&cells, inside, [4., 0., 0.]), Some((0., [-1, 0, 0])));
    // The mask passes everything. Unloaded ground at the end of a step is an error.
    let bounds = Bounds {
        min: [19., 0., 8.],
        max: [19.5, 1., 8.5],
    };
    assert_eq!(boxes.sweep(&cells, bounds, [4., 0., 0.], 0).unwrap(), None);
    for far in [64., 1e5, f64::NAN, f64::INFINITY] {
        assert!(boxes.sweep(&cells, bounds, [far, 0., 0.], 1).is_err());
    }
    let ticket = boxes.request(leaf);
    assert!(boxes.publish(ticket.prepare(&items[1..])));
    assert_eq!(boxes.sweep(&cells, bounds, [4., 0., 0.], 1).unwrap(), None);
}
#[test]
fn sprite_atlas() {
    use ashfox_bevy_foundation::assets::game::parse_game_manifest;
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82";
    let file =
        |path: &str, b: &[u8]| json!({"path":path,"sha256":sha256_hex(b),"byteLength":b.len()});
    let load = |doc: &Value| {
        let bytes = serde_json::to_vec(doc).unwrap();
        let mut game = json!({"format":"ashfox-game-assets","version":1,
        "spriteAtlas":{"manifest":file("sprites/atlas.json",&bytes),"image":file("sprites/atlas.png",png)},
        "assets":[{"kind":"sprite","id":"s","width":7,"height":5,"pixelsPerUnit":4,"filter":"nearest",
        "image":"s.png","files":[file("s.png",png)]}]});
        for density in [8., 4.] {
            game["assets"][0]["pixelsPerUnit"] = json!(density);
            let manifest =
                parse_game_manifest(game.to_string().as_bytes(), &"manifest.json".into()).unwrap();
            assert_eq!(
                manifest.assets[0].sprite_world_size(),
                Some([7. / density, 5. / density])
            );
        }
        parse_game_manifest(game.to_string().as_bytes(), &"manifest.json".into())
            .unwrap()
            .read_sprite_atlas(&bytes, png.to_vec())
    };
    let blank = json!({"sprite":"s","width":7,"height":5,"pivot":{"x":2.5,"y":4},"sockets":{"tip":{"x":4,"y":1}},"hitboxes":[]});
    let mut panel = blank.clone();
    panel["nineSlice"] = json!({"left":1,"right":2,"top":1,"bottom":1});
    panel["layout"] = json!({"minimum":{"width":5,"height":3},"content":{"x":1,"y":1,"w":4,"h":3},"horizontal":"repeat"});
    let panel: ashfox_bevy_foundation::assets::game::sprite::SpriteFrame =
        serde_json::from_value(panel).unwrap();
    use bevy::math::UVec2;
    assert!(panel.layout(UVec2::new(4, 3), 1).is_err());
    for scale in 1..=4 {
        let layout = panel.layout(UVec2::new(12, 3), scale).unwrap();
        let (_, target, tile) = layout.patches().nth(4).unwrap();
        assert_eq!(target, layout.content);
        assert_eq!(target.size(), UVec2::new(9, 1) * scale);
        assert_eq!(tile, UVec2::new(4, 1) * scale);
        assert_eq!(
            layout.socket("tip").unwrap(),
            DVec2::new(8., 1.) * scale as f64
        );
    }
    let mut doc = json!({"format":"ashfox-sprite-atlas","version":1,"uvOrigin":"top-left","width":1,"height":1,
    "padding":0,"filter":"nearest","image":"sprites/atlas.png","sprites":{"a":blank,"b":blank},
    "clips":{"c":{"sprite":"s","ticksPerSecond":8,"loop":"once","events":[],"frames":[
    {"frame":"a","duration":1},{"frame":"b","duration":2},{"frame":"a","duration":1}]}}});
    doc["sprites"]["a"]["trim"] = json!({"x":4,"y":1,"w":1,"h":1});
    doc["sprites"]["a"]["packed"] = json!({"x":0,"y":0,"w":1,"h":1});
    doc["clips"]["c"]["events"] = json!([{"name":"a","offset":0},{"name":"b","offset":4}]);
    #[cfg(feature = "client")]
    {
        use ashfox_bevy_foundation::assets::game::sprite::{SpriteDraw, SpriteView};
        use bevy::mesh::{Mesh, VertexAttributeValues::Float32x3};
        // The centre has 11 and 4 cells for tiles of 4 and 3: the last ones are cut, not squeezed.
        let mut frame = blank.clone();
        frame["nineSlice"] = json!({"left":1,"right":2,"top":1,"bottom":1});
        frame["layout"] = json!({"minimum":{"width":5,"height":3},"content":{"x":1,"y":1,"w":4,"h":3},
            "horizontal":"repeat","vertical":"repeat"});
        frame["trim"] = json!({"x":0,"y":0,"w":7,"h":5});
        frame["packed"] = json!({"x":0,"y":0,"w":7,"h":5});
        let mut tiled = load(&doc).unwrap();
        tiled
            .sprites
            .insert("a".into(), serde_json::from_value(frame).unwrap());
        tiled.texture = Some(Default::default());
        let view = SpriteView {
            origin: Default::default(),
            size: UVec2::new(14, 6),
            scale: 1,
            clip: None,
            layer: 0,
        };
        let Some(SpriteDraw::Mesh(mesh, _)) = view.draw(&tiled, "a").unwrap() else {
            panic!("a repeating axis is tiled as a mesh");
        };
        let Some(Float32x3(at)) = mesh.attribute(Mesh::ATTRIBUTE_POSITION) else {
            panic!("positions");
        };
        // The centre patch starts its tiles at x 1, 5, 9 and y 1, 4.
        for tile in [[9., -4.], [12., -5.]] {
            assert!(at.iter().any(|v| v[..2] == tile), "{tile:?}");
        }
    }
    doc["clips"]["c"]["loop"] = json!("loop");
    let looping = load(&doc).unwrap();
    let mut player = SpritePlayer::default();
    player.play(&looping, "c").unwrap();
    for (delta, expected) in [(0.5, "ba"), (1., "baba")] {
        let sample = player.advance(&looping, delta, 1.).unwrap();
        assert_eq!(
            sample.events.map(|m| m.name.as_str()).collect::<String>(),
            expected
        );
    }
    doc["clips"]["c"]["loop"] = json!("once");
    doc["clips"]["enter"] = doc["clips"]["c"].clone();
    doc["clips"]["c"]["bind"] = json!({"state":"hover","enter":"enter"});
    doc["clips"]["c"]["frames"][2]["frame"] = json!("b");
    for state in ["disabled", "selected"] {
        doc["clips"][state] = doc["clips"]["c"].clone();
        doc["clips"][state]["bind"]["state"] = json!(state);
    }
    let atlas = load(&doc).unwrap();
    use ashfox_bevy_foundation::assets::game::sprite::{
        SpriteAction::*, SpriteEdge, SpriteInput, SpriteState::Warning,
    };
    let mut button = atlas.control("s").unwrap();
    let mut input = SpriteInput::default();
    use SpriteEdge::{Press, Release};
    for (event, enabled, reduced, action, changed, frame) in [
        (None, false, false, None, true, "b"),
        (None, true, false, None, true, "b"),
        (None, true, false, None, false, "b"),
        (Some(Press), true, false, None, true, ""),
        (None, false, false, Some(Cancel), true, "b"),
        (Some(Release), true, false, None, true, "b"),
        (Some(Press), true, false, None, true, ""),
        (Some(Release), true, false, Some(Activate), true, "a"),
        (None, true, true, None, true, "b"),
        (None, true, false, None, false, "b"),
    ] {
        input.hover = true;
        input.enabled = enabled;
        input.selected = !enabled;
        input.reduced_motion = reduced;
        let result = button.update(&atlas, input, event, 0.125, |_| assert_eq!(frame, "a"));
        assert_eq!(result.unwrap(), (action, changed));
        assert_eq!(button.layers().nth(1).is_some(), !enabled);
        assert!(button.layers().all(|(_, id)| id == frame));
        assert_eq!(button.animating(), frame == "a");
    }
    doc["clips"]["c"]["frames"][2]["frame"] = json!("a");
    doc["clips"]["c"]["bind"] = json!({"state":"value"});
    let mut gauge_doc = doc.clone();
    gauge_doc["sprites"]["a"]["sockets"] =
        json!({"bar:start":{"x":0,"y":1},"bar:end":{"x":5,"y":1},"bar:edge":{"x":6,"y":1}});
    gauge_doc["sprites"]["b"]["sockets"] = json!({"bar:edge":{"x":3,"y":1}});
    for state in ["trail", "loss", "gain"] {
        gauge_doc["clips"][state] = doc["clips"]["c"].clone();
        gauge_doc["clips"][state]["bind"]["state"] = json!(state);
    }
    let pack = load(&gauge_doc).unwrap();
    let mut gauge = pack.gauge("s").unwrap();
    let mut clean = pack.gauge("s").unwrap();
    for (value, max, live, trail) in [
        (104, 116, 5, 5),
        (66, 116, 3, 4),
        (21, 116, 1, 3),
        (49, 116, 3, 3),
        (19, 116, 1, 2),
        (88, 116, 5, 5),
        (88, 88, 6, 6),
        (0, 88, 0, 0),
    ] {
        for bar in [&mut gauge, &mut clean] {
            bar.update(&pack, value.into(), max.into(), false, value == 0, 0.125)
                .unwrap();
        }
        assert_eq!((gauge.live(), gauge.trail()), (live, trail));
        assert!(gauge.layers().eq(clean.layers()));
        if matches!(value, 104 | 66) {
            let error = gauge
                .update(&pack, 21., 116., true, false, 0.25)
                .unwrap_err();
            assert!(error.to_string().contains("missing or ambiguous warning"));
            assert_eq!((gauge.live(), gauge.trail()), (clean.live(), clean.trail()));
            assert!(gauge.layers().eq(clean.layers()));
        }
    }
    gauge_doc["clips"]["warning"] = gauge_doc["clips"]["gain"].clone();
    gauge_doc["clips"]["warning"]["loop"] = json!("loop");
    gauge_doc["clips"]["warning"]["bind"]["state"] = json!("warning");
    let pack = load(&gauge_doc).unwrap();
    let mut gauge = pack.gauge("s").unwrap();
    gauge.update(&pack, 66., 116., true, false, 0.125).unwrap();
    assert_eq!(gauge.layers().last(), Some((Warning, "b")));
    let meter = load(&doc).unwrap();
    let mut control = meter.control("s").unwrap();
    input.reduced_motion = true;
    for (value, frame) in [(0., "a"), (0.5, "b"), (1., "a")] {
        input.value = value;
        control
            .update(&meter, input, None, 0., |_| panic!())
            .unwrap();
        assert_eq!(control.layers().next().unwrap().1, frame);
    }
    let start = player.play(&atlas, "c").unwrap();
    assert_eq!(start.events.count(), 1);
    let end = player.advance(&atlas, 0.5, 1.).unwrap();
    assert!(end.stopped);
    assert_eq!(end.events.count(), 1);
    assert_eq!(player.advance(&atlas, 4., 1.).unwrap().events.count(), 0);
    assert_eq!(player.seek(&atlas, 4.).unwrap().events.count(), 0);
    let back = player.seek(&atlas, 1.).unwrap();
    assert_eq!(back.frame, "b");
    assert_eq!(back.events.count(), 0);
    let tip = &atlas.sprites["a"].sockets["tip"];
    assert_eq!(
        atlas.source_to_world("a", tip).unwrap(),
        DVec2::new(0.375, 0.75)
    );
    assert!(atlas.frame_uv("b").is_none());
    for (path, value) in [
        ("/clips/c/loop", json!("loop")),
        (
            "/sprites/b/hitboxes",
            json!([{"kind":"hit","x":0,"y":0,"w":1,"h":1}]),
        ),
        ("/sprites/a/packed/x", json!(1)),
        ("/clips/c/frames/0/frame", json!("bad")),
        ("/sprites/b/pivot/x", json!(f64::INFINITY)),
    ] {
        let mut bad = doc.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(load(&bad).is_err());
    }
}
