//! Headless contract tests for `ashfox-bevy-foundation` (no window, renderer, or GPU).

use AshfoxWorldPhase::{Active, Idle};
use WorldChunkFileKind::{Glb, Height, Meta, Nav};
use ashfox_bevy_foundation::{AshfoxAssetState as St, AshfoxAssetStatusEvent as Ev, *};
use ashfox_bevy_foundation::{AshfoxAssetTracker as Tr, AshfoxChunkMeta as Cm};
use ashfox_bevy_foundation::{AshfoxGameManifest as Gm, AshfoxWorldManifest as Wm};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{Asset, AssetApp, AssetPlugin, AssetServer, Assets, LoadState};
use bevy::ecs::{hierarchy::ChildOf, observer::On, resource::Resource, system::*};
use bevy::state::{state::NextState, state_scoped::DespawnOnExit};
use bevy::{MinimalPlugins, app::*, math::*, transform::components::Transform};
use serde_json::{Value, from_str, from_value, json};
use std::{path::Path, time::*};

const M: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"fantasy_harbor","kind":"world","meta":"worlds/fantasy_harbor.world.json","coordinateSystem":"gltf2","size":128,"chunkSize":64,"chunkCount":2,"files":[{"path":"worlds/fantasy_harbor.world.json","sha256":"abc","byteLength":200}]}]}"#;
const W: &str = r#"{"schemaVersion":1,"id":"fantasy_harbor","size":128,"chunkSize":64,"chunksPerAxis":2,"seaLevel":0,"heightMin":-4,"heightMax":32,"heightBin":{"layout":"column_top_u16","samplesPerAxis":64,"spacing":1,"decodeMin":-4,"decodeMax":32},"horizonFile":"world_horizon.glb","chunks":[{"cx":0,"cz":0},{"cx":1,"cz":0}]}"#;
const C: &str = r#"{"cx":0,"cz":0,"boundsMin":[-64,-4,-64],"boundsMax":[0,32,0],"heightMin":0,"heightMax":12,"worldHeightMin":-4,"worldHeightMax":32,"lodErrors":[0.0,0.5,1.0],"lodDistances":[64,128,256],"drawCallsLod0":4,"scatterCount":10,"poiCount":1,"settlements":["harbor_town"],"bridgeCount":0,"caveCount":0,"navRes":32,"zoneIds":["quay"],"landmarkCount":1,"giBinPath":"chunks/c_0_0.gi.bin","giBrickCount":2,"boxColliderCount":0,"voxelGi":{"schemaVersion":1,"cx":0,"cz":0}}"#;
const M2: &str = r#"{"format":"ashfox-game-assets","version":1,"assets":[{"id":"a","kind":"world","meta":"w.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"w.world.json","sha256":"0","byteLength":1}]},{"id":"a","kind":"world","meta":"w.world.json","coordinateSystem":"gltf2","size":64,"chunkSize":64,"chunkCount":1,"files":[{"path":"w.world.json","sha256":"0","byteLength":1}]}]}"#;
const SP: &str = r#","worldState":{"defaultStage":"noon"},"cameraSpawn":{"position":[0,10,20],"target":[0,0,0],"fovDeg":60,"minDistance":6,"maxDistance":180,"camera":{"viewKind":"world_spawn","preset":"default","fov":60,"focus":"auto_center","distance":20,"exposure":{"exposureEv":0,"evCompensation":0,"targetEv":0}}}"#;
#[derive(Resource)]
struct Log<T>(Vec<T>);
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
    let (dir, wp) = (Dir::default(), "worlds/fantasy_harbor.world.json");
    let cm = "worlds/chunks/c_0_0.meta.json";
    let put = |p: &str, s: &str| dir.insert_asset_text(Path::new(p), s);
    let _ = [("manifest.json", M), (wp, W), (cm, C), ("u.json", "{}")].map(|(p, s)| put(p, s));
    let ws = W.replace(",\"chunks\"", &format!("{SP},\"chunks\""));
    let bad = [
        ("0/manifest.json", 0, ":1,", ":1,\"x\":1,", "unknown"),
        ("1/manifest.json", 0, ":1,", ":2,", "version"),
        ("2/manifest.json", 3, "", "", "duplicate"),
        ("3/manifest.json", 0, wp, "../e.world.json", "path"),
        ("4/manifest.json", 0, wp, "miss.world.json", "fail"),
        ("0.world.json", 1, "128", "99", "size"),
        ("1.world.json", 1, "\"cx\":1", "\"cx\":0", "duplicate"),
        ("2.world.json", 1, "\"cx\":1", "\"cx\":2", "outside"),
        ("3.world.json", 1, "eMin\":-4", "eMin\":32", "decode"),
        (
            "4.world.json",
            1,
            ",\"chunks\"",
            r#","worldState":{"defaultStage":42},"chunks""#,
            "defaultstage",
        ),
        (
            "5.world.json",
            1,
            ",\"chunks\"",
            r#","cameraSpawn":{"fovDeg":"wide"},"chunks""#,
            "fovdeg",
        ),
        (
            "6.world.json",
            4,
            "world_spawn",
            "world_preview",
            "viewkind",
        ),
        ("7.world.json", 4, "fovDeg\":60", "fovDeg\":45", "fov"),
        (
            "8.world.json",
            1,
            ",\"chunks\"",
            r#","worldState":null,"chunks""#,
            "worldstate",
        ),
        (
            "9.world.json",
            1,
            ",\"chunks\"",
            r#","cameraSpawn":null,"chunks""#,
            "cameraspawn",
        ),
        ("c_0_0.meta.json", 2, "\"cx\":0", "\"cx\":1", "disagree"),
        ("m1.meta.json", 2, "[0,32", "[-99,32", "bound"),
        ("m2.meta.json", 2, ",\"giBrickCount\":2", "", "gibin"),
    ];
    let mut a = mk(Some(dir.clone()), AssetPlugin::default());
    let srv = a.world().resource::<AssetServer>().clone();
    let un = srv.load_builder().load_untyped("u.json");
    let k = |s: &str| AssetKey::new(s).unwrap();
    let (k0, k1, kc, kr, ks, ko, kx) = (k("p"), k("c"), k("ca"), k("r"), k("s"), k("o"), k("x"));
    let k0h = rq::<Gm>(&mut a, &k0, "manifest.json").handle;
    rq::<Cm>(&mut a, &k1, cm);
    let uf = |_: &App| matches!(srv.get_load_state(&un), Some(LoadState::Failed(_)));
    wt(&mut a, uf);
    wt(&mut a, |x| dn(x, &k0) && dn(x, &k1));
    assert!(matches!(st(&a, &k0), Some(St::Ready { .. })));
    assert!(matches!(st(&a, &k1), Some(St::Ready { .. })));
    let wh = a
        .world()
        .resource::<Assets<Gm>>()
        .get(&k0h)
        .unwrap()
        .world_handles[&k("fantasy_harbor")]
        .clone();
    let w0 = a.world().resource::<Assets<Wm>>().get(&wh).unwrap();
    assert!(w0.default_stage.is_none() && w0.camera_spawn.is_none());
    // Verdicts verified via Node running readWorldManifest (spec/worldManifest.ts).
    let ts = |s: &str| format!(r#""timeStages":[{s}]"#);
    let col = |k, v| ts(&format!(r#"{{"stage":"dawn","{k}":{v}}}"#));
    let sb = [
        (
            r#""urbanStageLighting":"false""#.into(),
            "urbanstagelighting",
        ),
        (r#""timeStages":{}"#.into(), "timestages must be a list"),
        (ts(r#"{"stage":"bogus"}"#), "timestages[0].stage"),
        (ts(r#"{"stage":"noon"},{}"#), "timestages[1].stage"),
        (ts("null"), "timestages[0].stage"),
        (ts(r#""noon""#), "timestages[0].stage"),
        (col("skyColor", r##""#fff""##), "[0].skycolor"),
        (col("horizonColor", r#""123456""#), "[0].horizoncolor"),
        (col("fogColor", r##""#12345g""##), "[0].fogcolor"),
        (col("skyColor", r##""#12345678""##), "[0].skycolor"),
        (col("fogColor", "null"), "[0].fogcolor"),
    ];
    let ex = r##","urbanStageLighting":true,"extra":"ok","timeStages":[{"stage":"dawn","skyColor":"#1a2B3c","horizonColor":"#000000","fogColor":"#FFFFFF"}]"##;
    let (kw, kw2) = (k("w"), k("w2"));
    put(
        "ok.world.json",
        &ws.replace(r#""noon"}"#, &format!(r#""noon"{ex}}}"#)),
    );
    put(
        "ok2.world.json",
        &W.replace(
            ",\"chunks\"",
            &format!(r#","worldState":{{"extra":"ok"{ex}}},"chunks""#),
        ),
    );
    let okh = rq::<Wm>(&mut a, &kw, "ok.world.json").handle;
    let ok2h = rq::<Wm>(&mut a, &kw2, "ok2.world.json").handle;
    wt(&mut a, |x| dn(x, &kw) && dn(x, &kw2));
    let wms = a.world().resource::<Assets<Wm>>();
    let (wok, wok2) = (wms.get(&okh).unwrap(), wms.get(&ok2h).unwrap());
    let sp = wok.camera_spawn.as_ref().unwrap();
    assert!(
        wok.default_stage == Some("noon")
            && wok2.default_stage.is_none()
            && sp.fov_deg == 60.0
            && sp.camera.fov == 60.0
            && sp.camera.view_kind == "world_spawn"
    );
    let ds = [r#""defaultStage":"noon","#, ""];
    let sb_it = ds.iter().enumerate().flat_map(|(di, pre)| {
        sb.iter().enumerate().map(move |(si, (b, e))| {
            let t = format!(r#","worldState":{{{pre}{b}}},"chunks""#);
            (format!("s{di}_{si}.world.json"), 1, ",\"chunks\"", t, *e)
        })
    });
    let base_it = bad
        .iter()
        .map(|&(p, kd, f, t, e)| (p.into(), kd, f, t.into(), e));
    for (i, (p, kd, f, t, err)) in base_it.chain(sb_it).enumerate() {
        put(&p, &[M, W, C, M2, &ws][kd].replace(f, &t));
        let bk = k(&format!("b{i}"));
        match kd {
            1 | 4 => drop(rq::<Wm>(&mut a, &bk, &p)),
            2 => drop(rq::<Cm>(&mut a, &bk, &p)),
            _ => drop(rq::<Gm>(&mut a, &bk, &p)),
        }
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
    rq::<Cm>(&mut a, &kc, cm); // Cached load settles immediately and emits Ready.
    assert!(matches!(st(&a, &kc), Some(St::Ready { .. })));
    a.update();
    let ec = |e: &Ev| e.key == kc && matches!(e.state, St::Ready { .. });
    assert!(a.world().resource::<Log<Ev>>().0.iter().any(ec));
    put("r/c_0_0.meta.json", C); // Concurrent reloads coalesce; newest wins.
    let rid = rq::<Cm>(&mut a, &kr, "r/c_0_0.meta.json").handle.id();
    wt(&mut a, |x| dn(x, &kr));
    put("r/c_0_0.meta.json", &C.replace("ax\":12", "ax\":20"));
    let g2 = rl(&mut a, &kr);
    put("r/c_0_0.meta.json", &C.replace("ax\":12", "ax\":30"));
    let g3 = rl(&mut a, &kr);
    let r3 = |x: &App| matches!(st(x, &kr), Some(St::Ready { generation: g }) if *g == g3);
    wt(&mut a, r3);
    let cms = a.world().resource::<Assets<Cm>>();
    let hm = cms.get(rid).unwrap().height_max;
    let evs = &a.world().resource::<Log<Ev>>().0;
    let mut ev = vec![];
    for e in evs {
        if let (true, St::Ready { generation: g }) = (e.key == kr, &e.state) {
            ev.push(*g);
        }
    }
    assert!(g3 > g2 && hm == 30.0 && ev.len() == 2 && ev[1] == g3 && ev[0] < ev[1]);
    put("s/c_0_0.meta.json", C); // Reload+exit releases handle; no Pending(0).
    a.world_mut().resource_mut::<NextState<_>>().set(Active);
    a.update();
    let r = rq::<Cm>(&mut a, &ks, "s/c_0_0.meta.json");
    let sid = r.handle.id();
    let ent = a.world_mut().spawn((r, DespawnOnExit(Active))).id();
    assert!(a.world().get::<St>(ent).is_none());
    wt(&mut a, |x| dn(x, &ks));
    rl(&mut a, &ks);
    a.world_mut().resource_mut::<NextState<_>>().set(Idle);
    a.update();
    a.update();
    let h = a.world().resource::<Tr>().handle::<Cm>(&ks);
    let got = a.world().resource::<Assets<Cm>>().get(sid);
    assert!(a.world().get_entity(ent).is_err() && h.is_none() && got.is_none());
    assert!(matches!(st(&a, &ks), Some(St::Cancelled { .. })));
    let r1 = rq::<Cm>(&mut a, &ko, cm); // Stale owner cannot cancel replacement.
    let e1 = a.world_mut().spawn(r1).id();
    let r2 = rq::<Cm>(&mut a, &ko, cm);
    let e2 = a.world_mut().spawn(r2).id();
    a.world_mut().despawn(e1);
    a.update();
    assert!(matches!(st(&a, &ko), Some(St::Ready { .. })));
    a.world_mut().despawn(e2);
    a.update();
    assert!(matches!(st(&a, &ko), Some(St::Cancelled { .. })));
    rq::<Cm>(&mut a, &kx, cm); // Explicit cancel ignores late events.
    let sys = move |mut t: ResMut<Tr>, mut c: Commands| {
        let _ = t.cancel(&kx, &mut c);
    };
    a.add_systems(Update, sys);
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
    for (wid, wh) in &m.world_handles {
        let w = a.world().resource::<Assets<Wm>>().get(wh).unwrap().clone();
        let wr = rj(&dir.join(w.owner_path.path()));
        let n = wr["chunks"].as_array().unwrap().len();
        assert_eq!((w.chunks.len(), w.size), (n, wr["size"].as_f64().unwrap()));
        assert_eq!(w.default_stage, wr["worldState"]["defaultStage"].as_str());
        assert_eq!(
            w.camera_spawn.as_ref().map(|s| s.fov_deg),
            wr["cameraSpawn"]["fovDeg"].as_f64()
        );
        assert_eq!(
            w.camera_spawn.as_ref().map(|s| s.camera.fov),
            wr["cameraSpawn"]["camera"]["fov"].as_f64()
        );
        assert_eq!(
            w.camera_spawn.as_ref().map(|s| s.camera.view_kind.as_str()),
            wr["cameraSpawn"]["camera"]["viewKind"].as_str()
        );
        if let Some(ref hp) = w.horizon_path {
            assert!(dir.join(hp.path()).is_file());
        }
        for &c in &w.chunks {
            for fk in [Glb, Height, Nav, Meta] {
                assert!(dir.join(w.chunk_file_path(c, fk).unwrap().path()).is_file());
            }
            let mp = w.chunk_file_path(c, Meta).unwrap();
            let kc = AssetKey::new(format!("{wid}_{}_{}", c.cx, c.cz)).unwrap();
            let ch = rq::<Cm>(&mut a, &kc, &mp.to_string()).handle;
            wt(&mut a, |x| dn(x, &kc));
            assert!(matches!(st(&a, &kc), Some(St::Ready { .. })));
            let cm = a.world().resource::<Assets<Cm>>().get(&ch).unwrap();
            let j = rj(&dir.join(mp.path()));
            assert_eq!((cm.cx, cm.cz), (c.cx, c.cz));
            assert_eq!(cm.bounds_min[0], j["boundsMin"][0].as_f64().unwrap());
            assert_eq!(cm.bounds_max[2], j["boundsMax"][2].as_f64().unwrap());
        }
        println!("REAL_EXPORT {wid} {} {}", w.size, w.chunks.len());
    }
}

#[test]
fn regional_vectors_select_and_walk_alike() {
    use ashfox_bevy_foundation::regional::*;
    let vectors: Value = from_str(include_str!("../../../spec/regionalVectors.json")).unwrap();
    let list = |v: &Value| v.as_array().unwrap().clone();
    let pair = |v: &Value| from_value::<[i64; 2]>(v.clone()).unwrap();
    let number = |v: &Value| v.as_f64().unwrap();
    let (set, header) = (&vectors["selection"], &vectors["selection"]["header"]);
    let roots: Vec<[i32; 2]> = from_value(header["roots"].clone()).unwrap();
    let [tile_blocks, root_level] = ["tileBlocks", "rootLevel"].map(|k| number(&header[k]) as u32);
    let start = RegionalRoots {
        tile_blocks,
        root_level,
        roots: &roots,
    };
    let node = |key: TileKey| {
        let named = |t: &Value| t["key"] == key.to_string();
        let tile = list(&set["tiles"]).into_iter().find(named)?;
        let [children, error] = ["children", "errorTicks"].map(|k| number(&tile[k]));
        Some((children as u8, error as u32))
    };
    for case in list(&set["cases"]) {
        let reach = number(&case["reach"]) as u32;
        let found = select_regional_tiles(start, node, pair(&case["eye"]), reach);
        let found: Vec<_> = found.iter().map(ToString::to_string).collect();
        assert_eq!(json!(found), case["shown"], "{}", case["name"]);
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
            let row = rows.get((z - oz) as usize).map(String::as_bytes);
            let mark = row.and_then(|row| row.get((x - ox) as usize));
            let tick = |&m: &u8| char::from(m).to_digit(10).map(|d| d as i32);
            (mark != Some(&b' ')).then(|| mark.and_then(tick))
        };
        let answer = if case.get("home").is_none() {
            let [from, to] = ["from", "to"].map(|k| pair(&case[k]));
            json!(find_regional_way(ground, from, to))
        } else {
            let home = pair(&case["home"]).map(|v| v as f64 + 0.5);
            let [speed, dwell] = ["blocksPerSecond", "dwellSeconds"].map(|k| number(&actor[k]));
            let legs = plan_regional_walk(ground, actor["id"].as_str().unwrap(), home);
            let seconds = number(&case["milliseconds"]) / 1000.0;
            let pose = legs.and_then(|legs| regional_pose_at(&legs, speed, dwell, seconds));
            pose.map_or(Value::Null, |p| {
                let [x, z, tick] = [p.x, p.z, p.tick].map(|v| (v * 1000.0).round() as i64);
                json!({ "x": x, "z": z, "tick": tick, "turn": p.turn, "walking": p.walking })
            })
        };
        assert_eq!(answer, case["expect"], "{}", case["name"]);
    }
}

#[test]
fn regional_header_arrays_hold_what_they_say() {
    use ashfox_bevy_foundation::regional::*;
    let file = json!({ "path": "textures/a.ktx2", "bytes": 1, "sha256": "sha256:0" });
    let layer = json!({ "wet": true, "snow": true, "triplanar": false, "variation": "none",
        "surfaceClass": "stone", "borderLayer": -1, "connectClass": 0, "porosity": 0,
        "puddleAffinity": 0, "reliefDepthM": 0 });
    let array = json!({ "tilePx": 4, "uvScale": 1, "base": file, "mr": file, "normal": file,
        "layers": [layer] });
    let header = json!({ "format": REGIONAL_INDEX_FORMAT, "revision": "r", "seed": 1,
        "blockMeters": 1, "floorTick": 0, "tileBlocks": 16, "rootLevel": 0, "roots": [],
        "bounds": { "minTx": 0, "minTz": 0, "maxTx": 1, "maxTz": 1 }, "scene": file,
        "arrays": { "terrain": array }, "archetypes": [], "flights": [] });
    let read = |header: &Value| read_regional_index(&format!("{header}\n{{\"tiles\":0}}"));
    let terrain = read(&header).unwrap().header.arrays.terrain;
    for (at, wrong) in [
        ("tilePx", json!(3)),
        ("layers/0/borderLayer", json!(1)),
        ("glowFrom", json!(0)),
        ("base/path", json!("../a")),
    ] {
        let mut broken = header.clone();
        let (under, field) = at.rsplit_once('/').map_or(("", at), |(u, f)| (u, f));
        let under = format!("/arrays/terrain/{under}");
        broken.pointer_mut(under.trim_end_matches('/')).unwrap()[field] = wrong;
        assert!(read(&broken).is_err(), "{at}");
    }
    let mut bytes = b"\xabKTX 20\xbb\r\n\x1a\n".to_vec();
    bytes.extend([0, 1, 4, 4, 0, 1, 1, 3, 0].map(u32::to_le_bytes).concat());
    assert!(terrain.check_file(&bytes).is_ok());
    bytes[40] = 2;
    assert!(terrain.check_file(&bytes).is_err(), "a mip chain cut short");
}
