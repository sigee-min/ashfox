//! Headless GLB normalization contract tests (no window, renderer, or GPU).
#![cfg(feature = "client")]

use ashfox_bevy_foundation::*;
use bevy::animation::{AnimatedBy, AnimationPlayer, AnimationPlugin, AnimationTargetId};
use bevy::asset::io::{AssetSourceBuilder, AssetSourceId, memory::*};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer, Assets, LoadState};
use bevy::camera::{primitives::Aabb, visibility::*};
use bevy::ecs::{hierarchy::*, name::Name, observer::On, resource::Resource, system::ResMut};
use bevy::gltf::*;
use bevy::image::ImagePlugin;
use bevy::mesh::{Indices, Mesh, Mesh3d, MeshPlugin, VertexAttributeValues as Vav, skinning::*};
use bevy::transform::{TransformPlugin, components::*};
use bevy::world_serialization::{WorldAsset, WorldAssetRoot, WorldInstanceReady};
use bevy::{MinimalPlugins, app::*, world_serialization::WorldSerializationPlugin};
use serde_json::Value;
use std::{path::Path, time::*};

#[derive(Resource, Default)]
struct Ready(usize);
fn loaded<A: bevy::asset::Asset>(s: &AssetServer, h: &bevy::asset::Handle<A>) -> bool {
    matches!(s.get_load_state(h), Some(LoadState::Loaded))
}
fn glb(doc: &str, bin: &[u8]) -> Vec<u8> {
    let mut j = doc.as_bytes().to_vec();
    j.resize((j.len() + 3) & !3, b' ');
    let bl = if bin.is_empty() {
        0
    } else {
        8 + ((bin.len() + 3) & !3)
    };
    let mut o = Vec::with_capacity(20 + j.len() + bl);
    for n in [0x4654_6C67, 2, 20 + j.len() + bl, j.len(), 0x4E4F_534A] {
        o.extend((n as u32).to_le_bytes());
    }
    o.extend(j);
    if bl > 0 {
        o.extend(((bl - 8) as u32).to_le_bytes());
        o.extend(0x004E_4942u32.to_le_bytes());
        o.extend(bin);
        o.resize(o.len() + (4 - bin.len() % 4) % 4, 0);
    }
    o
}
fn tri(q: bool, mat: &str, ext: &str, anim: bool) -> Vec<u8> {
    let mut b = Vec::new();
    let (p, n, u): (&[u8], &[u8], &[u8]) = if q {
        (
            &[0, 0, 0, 0, 0, 0, 0, 64, 0, 0, 0, 0, 0, 0, 0, 64, 0, 0],
            &[0, 0, 0, 0, 127, 0, 0, 127, 0, 0, 127, 0],
            &[0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 1, 0],
        )
    } else {
        (&[0; 36], &[0; 36], &[0; 24])
    };
    b.extend(p);
    b.extend(n);
    b.extend(u);
    b.extend([0u8, 0, 1, 0, 2, 0, 0, 0]);
    let (to, ro) = (b.len(), b.len() + 8);
    if anim {
        for v in [0f32, 1.] {
            b.extend(v.to_le_bytes());
        }
        for v in [0i16, 0, 0, 32767, 0, 23170, 0, 23170] {
            b.extend(v.to_le_bytes());
        }
    }
    let (pt, nt, ut, pm, nm, pl, nl, ul, n0, u0) = if q {
        (5122, 5120, 5123, 16384. / 32767., "true", 18, 9, 12, 18, 30)
    } else {
        (5126, 5126, 5126, 0.5, "false", 36, 36, 24, 36, 72)
    };
    let io = u0 + ul;
    let av = if anim {
        format!(
            r#",{{"buffer":0,"byteOffset":{to},"byteLength":8}},{{"buffer":0,"byteOffset":{ro},"byteLength":16}}"#
        )
    } else {
        String::new()
    };
    let aa = if anim {
        r#",{"bufferView":4,"componentType":5126,"count":2,"type":"SCALAR","min":[0],"max":[1]},{"bufferView":5,"componentType":5122,"normalized":true,"count":2,"type":"VEC4"}"#
    } else {
        ""
    };
    let an = if anim {
        r#","animations":[{"name":"spin","samplers":[{"input":4,"output":5,"interpolation":"LINEAR"}],"channels":[{"sampler":0,"target":{"node":1,"path":"rotation"}}]}]"#
    } else {
        ""
    };
    let d = format!(
        r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"name":"s","nodes":[0]}}],"nodes":[{{"name":"r","children":[1]}},{{"name":"t","mesh":0,"extras":{{"tag":"ok"}}}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0,"NORMAL":1,"TEXCOORD_0":2}},"indices":3,"material":0}}]}}],"materials":[{mat}],"textures":[{{"source":0}}],"images":[{{"uri":"t.png"}}],"buffers":[{{"byteLength":{}}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":{pl},"target":34962}},{{"buffer":0,"byteOffset":{n0},"byteLength":{nl},"target":34962}},{{"buffer":0,"byteOffset":{u0},"byteLength":{ul},"target":34962}},{{"buffer":0,"byteOffset":{io},"byteLength":6,"target":34963}}{av}],"accessors":[{{"bufferView":0,"componentType":{pt},"normalized":{nm},"count":3,"type":"VEC3","min":[0,0,0],"max":[{pm},{pm},0]}},{{"bufferView":1,"componentType":{nt},"normalized":{nm},"count":3,"type":"VEC3"}},{{"bufferView":2,"componentType":{ut},"normalized":false,"count":3,"type":"VEC2"}},{{"bufferView":3,"componentType":5123,"count":3,"type":"SCALAR"}}{aa}]{an}{ext}}}"#,
        b.len()
    );
    glb(&d, &b)
}
fn mk(mem: Option<Dir>, fp: Option<String>) -> App {
    let (mut a, lim) = (App::new(), GlbDecodeLimits::default());
    if let Some(d) = mem {
        let s = AssetSourceBuilder::new(move || Box::new(MemoryAssetReader { root: d.clone() }));
        a.register_asset_source(AssetSourceId::Default, ashfox_glb_source(s, lim));
    } else if let Some(p) = &fp {
        register_ashfox_glb_source(&mut a, AssetSourceId::Default, p, lim);
    }
    let ap = AssetPlugin {
        file_path: fp.unwrap_or_default(),
        ..Default::default()
    };
    a.add_plugins((
        MinimalPlugins,
        ap,
        TransformPlugin,
        ImagePlugin::default(),
        MeshPlugin,
    ));
    a.add_plugins((
        WorldSerializationPlugin,
        AnimationPlugin,
        GltfPlugin::default(),
    ));
    a.register_type::<Name>()
        .register_type::<Transform>()
        .register_type::<GlobalTransform>()
        .register_type::<TransformTreeChanged>()
        .register_type::<Visibility>()
        .register_type::<InheritedVisibility>()
        .register_type::<ViewVisibility>()
        .register_type::<VisibilityClass>()
        .register_type::<ChildOf>()
        .register_type::<Children>()
        .register_type::<Mesh3d>()
        .register_type::<Aabb>()
        .register_type::<SkinnedMesh>()
        .register_type::<DynamicSkinnedMeshBounds>()
        .register_type::<NoFrustumCulling>()
        .register_type::<AnimationPlayer>()
        .register_type::<AnimationTargetId>()
        .register_type::<AnimatedBy>()
        .register_type::<GltfExtras>()
        .register_type::<GltfSceneExtras>()
        .register_type::<GltfSceneName>()
        .register_type::<GltfMeshExtras>()
        .register_type::<GltfMaterialExtras>()
        .register_type::<GltfMeshName>()
        .register_type::<GltfMaterialName>();
    a.init_resource::<Ready>()
        .add_observer(|_: On<WorldInstanceReady>, mut r: ResMut<Ready>| r.0 += 1);
    a.finish();
    a.cleanup();
    a
}
fn wait(a: &mut App, f: impl Fn(&App) -> bool) {
    let end = Instant::now() + Duration::from_secs(10);
    while !f(a) {
        assert!(Instant::now() < end, "timeout");
        a.update();
    }
}
#[test]
fn glb_normalize_contract_matrix_reload_and_errors() {
    use meshoptimizer as mo;
    let lim = GlbDecodeLimits::default();
    let qe = r#","extensionsUsed":["KHR_mesh_quantization","KHR_texture_transform"],"extensionsRequired":["KHR_mesh_quantization","KHR_texture_transform"]"#;
    let tx = |o: &str, s: &str| {
        format!(
            r#"{{"index":0,"extensions":{{"KHR_texture_transform":{{"offset":{o},"scale":{s}}}}}}}"#
        )
    };
    let bc = |o, s| {
        format!(
            r#""pbrMetallicRoughness":{{"baseColorTexture":{}}}"#,
            tx(o, s)
        )
    };
    let plain = tri(
        false,
        r#"{"pbrMetallicRoughness":{"baseColorTexture":{"index":0}}}"#,
        "",
        false,
    );
    assert!(!normalize_glb(&plain, "p.glb", &lim).unwrap().modified);
    let sh = tri(true, &format!("{{{}}}", bc("[0.1,0.2]", "[2,3]")), qe, true);
    let wa = tri(
        true,
        &format!(r#"{{"normalTexture":{}}}"#, tx("[1,2]", "[3,4]")),
        qe,
        false,
    );
    let sp = tri(
        true,
        &format!(
            r#"{{{},"normalTexture":{}}}"#,
            bc("[0,0]", "[2,1]"),
            tx("[0.5,0.5]", "[1,3]")
        ),
        qe,
        false,
    );
    let tr = tri(
        true,
        &format!(
            r#"{{{},"normalTexture":{},"emissiveTexture":{}}}"#,
            bc("[0,0]", "[2,1]"),
            tx("[0.5,0.5]", "[1,3]"),
            tx("[0.2,0.1]", "[4,4]")
        ),
        qe,
        false,
    );
    let uk = tri(
        false,
        "{}",
        r#","extensionsRequired":["ASHFOX_unknown"]"#,
        false,
    );
    let bm = glb(
        r#"{"asset":{"version":"2.0"},"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":48,"extensions":{"EXT_meshopt_compression":{"buffer":0,"byteOffset":0,"byteLength":8,"byteStride":4,"count":12,"mode":"ATTRIBUTES"}}}]}"#,
        &[0; 8],
    );
    let oi = glb(
        r#"{"asset":{"version":"2.0"},"meshes":[{"primitives":[{"attributes":{"POSITION":0},"indices":1}]}],"buffers":[{"byteLength":40}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":4}],"accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"},{"bufferView":1,"componentType":5123,"count":2,"type":"SCALAR"}]}"#,
        &[vec![0u8; 36], vec![9, 0, 0, 0]].concat(),
    );
    let (mut oct, mut quat, mut exp) = (vec![0u8; 8], vec![0u8; 8], vec![0u8; 8]);
    mo::encode_filter_oct(&mut oct, 1, 8, 12, &[0., 0., 1., 0.]).unwrap();
    mo::encode_filter_quat(&mut quat, 1, 8, 12, &[0., 0., 0., 1.]).unwrap();
    mo::encode_filter_exp(&mut exp, 1, 8, 16, &[1., 2.], mo::EncodeExpMode::Separate).unwrap();
    let ve = |r: &[u8]| {
        let c = mo::encode_vertex_buffer_bound(1, 8).unwrap();
        let mut v = vec![0u8; c];
        let n = mo::encode_vertex_buffer(&mut v, c, r, 1, 8).unwrap();
        v.truncate(n);
        v
    };
    let (tc, sc) = (
        mo::encode_index_buffer_bound(3, 3).unwrap(),
        mo::encode_index_sequence_bound(3, 3),
    );
    let (mut te, mut se) = (vec![0u8; tc], vec![0u8; sc]);
    let (tn, sn) = (
        mo::encode_index_buffer(&mut te, tc, &[0u16, 1, 2], 3).unwrap(),
        mo::encode_index_sequence(&mut se, sc, &[0u16, 2, 1], 3).unwrap(),
    );
    for (m, f, st, cnt, enc) in [
        ("ATTRIBUTES", "OCTAHEDRAL", 8, 1, ve(&oct)),
        ("ATTRIBUTES", "QUATERNION", 8, 1, ve(&quat)),
        ("ATTRIBUTES", "EXPONENTIAL", 8, 1, ve(&exp)),
        ("TRIANGLES", "NONE", 2, 3, te[..tn].to_vec()),
        ("INDICES", "NONE", 2, 3, se[..sn].to_vec()),
    ] {
        let d = format!(
            r#"{{"asset":{{"version":"2.0"}},"extensionsUsed":["EXT_meshopt_compression"],"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{{"byteLength":{}}},{{"byteLength":{}}}],"bufferViews":[{{"buffer":1,"byteOffset":0,"byteLength":{},"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":0,"byteLength":{},"byteStride":{st},"count":{cnt},"mode":"{m}","filter":"{f}"}}}}}}]}}"#,
            enc.len(),
            cnt * st,
            cnt * st,
            enc.len()
        );
        assert_eq!(
            normalize_glb(&glb(&d, &enc), "m.glb", &lim)
                .unwrap()
                .decompressed_views,
            1
        );
    }
    for (n, b, ex) in [
        ("hdr.glb", b"bad-glb-bytes-012345".as_slice(), "magic"),
        ("uk.glb", &uk, "ASHFOX_unknown"),
        ("bm.glb", &bm, "EXT_meshopt_compression"),
        ("tr.glb", &tr, "KHR_texture_transform"),
        ("oi.glb", &oi, "vertex count"),
    ] {
        let e = normalize_glb(b, n, &lim).unwrap_err().to_string();
        assert!(e.contains(n) && e.contains(ex), "{n}: {e}");
    }
    let dir = Dir::default();
    dir.insert_asset(Path::new("t.png"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82".to_vec());
    for (p, b) in [
        ("p.glb", plain),
        ("s.glb", sh),
        ("w.glb", wa),
        ("x.glb", sp),
    ] {
        dir.insert_asset(Path::new(p), b);
    }
    let mut app = mk(Some(dir), None);
    let srv = app.world().resource::<AssetServer>().clone();
    let hs: Vec<_> = ["p.glb", "s.glb", "w.glb", "x.glb"]
        .map(|p| srv.load::<Gltf>(p))
        .into();
    wait(&mut app, |_| hs.iter().all(|h| loaded(&srv, h)));
    for h in &hs {
        let sc = app
            .world()
            .resource::<Assets<Gltf>>()
            .get(h)
            .unwrap()
            .scenes[0]
            .clone();
        app.world_mut().spawn(WorldAssetRoot(sc));
    }
    wait(&mut app, |a| a.world().resource::<Ready>().0 == 4);
    let (gs, gms, ms) = (
        app.world().resource::<Assets<Gltf>>(),
        app.world().resource::<Assets<GltfMesh>>(),
        app.world().resource::<Assets<Mesh>>(),
    );
    let ma = |i: usize| {
        ms.get(
            &gms.get(&gs.get(&hs[i]).unwrap().meshes[0])
                .unwrap()
                .primitives[0]
                .mesh,
        )
        .unwrap()
    };
    let (g1, rid) = (gs.get(&hs[1]).unwrap(), hs[0].id());
    let t1 = app
        .world()
        .resource::<Assets<GltfMaterial>>()
        .get(&g1.materials[0])
        .unwrap()
        .uv_transform
        .translation;
    assert!(
        g1.named_animations.contains_key("spin")
            && (t1.x - 0.1).abs() < 1e-5
            && (t1.y - 0.2).abs() < 1e-5
    );
    assert!(matches!(ma(1).indices(), Some(Indices::U16(v)) if v == &[0, 1, 2]));
    let Vav::Float32x3(p) = ma(1).attribute(Mesh::ATTRIBUTE_POSITION).unwrap() else {
        panic!()
    };
    let Vav::Float32x2(uw) = ma(2).attribute(Mesh::ATTRIBUTE_UV_0).unwrap() else {
        panic!()
    };
    let Vav::Float32x2(u0) = ma(3).attribute(Mesh::ATTRIBUTE_UV_0).unwrap() else {
        panic!()
    };
    let Vav::Float32x2(u1) = ma(3).attribute(Mesh::ATTRIBUTE_UV_1).unwrap() else {
        panic!()
    };
    assert!(
        (p[1][0] - 16384. / 32767.).abs() < 1e-5
            && (uw[1][0] - 7.).abs() < 1e-4
            && (uw[2][1] - 6.).abs() < 1e-4
    );
    assert!((u0[1][0] - 4.).abs() < 1e-4 && (u1[2][1] - 3.5).abs() < 1e-4);
    assert!(
        app.world_mut()
            .query::<&GltfExtras>()
            .iter(app.world())
            .any(|e| e.value.contains("ok"))
    );
    drop(hs);
    app.update();
    app.update();
    assert!(app.world().resource::<Assets<Gltf>>().get(rid).is_none());
    let hr = srv.load::<Gltf>("p.glb");
    wait(&mut app, |_| loaded(&srv, &hr));
    assert!(
        app.world_mut()
            .query::<&Children>()
            .iter(app.world())
            .next()
            .is_some()
    );
}
#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a freshly exported CLI game-assets pack"]
fn real_cli_export_glb() {
    let root = std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR");
    let rj: Option<Value> = std::env::var("ASHFOX_REAL_REF_JSON")
        .ok()
        .map(|p| serde_json::from_slice(&std::fs::read(p).unwrap()).unwrap());
    let (mut paths, mut st) = (Vec::new(), vec![Path::new(&root).to_path_buf()]);
    while let Some(d) = st.pop() {
        for e in std::fs::read_dir(d).unwrap().flatten() {
            let p = e.path();
            if p.is_dir() {
                st.push(p);
            } else if p.extension().is_some_and(|x| x == "glb") {
                paths.push(p);
            }
        }
    }
    paths.sort();
    let (mut app, mut sh, mut gh, mut peak, mut ms) =
        (mk(None, Some(root.clone())), Vec::new(), Vec::new(), 0, 0.);
    let srv = app.world().resource::<AssetServer>().clone();
    for p in &paths {
        let rel = p
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let n = normalize_glb(
            &std::fs::read(p).unwrap(),
            &rel,
            &GlbDecodeLimits::default(),
        )
        .unwrap();
        (peak, ms) = (
            peak.max(n.peak_bytes),
            ms + n.decode_time.as_secs_f64() * 1e3,
        );
        sh.push(srv.load::<WorldAsset>(GltfAssetLabel::Scene(0).from_asset(rel.clone())));
        gh.push((rel.clone(), srv.load::<Gltf>(rel)));
    }
    wait(&mut app, |_| {
        sh.iter().all(|h| loaded(&srv, h)) && gh.iter().all(|(_, h)| loaded(&srv, h))
    });
    for h in &sh {
        app.world_mut().spawn(WorldAssetRoot(h.clone()));
    }
    wait(&mut app, |a| a.world().resource::<Ready>().0 == sh.len());
    if let Some(refs) = rj {
        let (gs, gms, msh) = (
            app.world().resource::<Assets<Gltf>>(),
            app.world().resource::<Assets<GltfMesh>>(),
            app.world().resource::<Assets<Mesh>>(),
        );
        for (rel, h) in &gh {
            let (g, r) = (gs.get(h).unwrap(), &refs[rel]);
            assert_eq!(
                g.nodes.len(),
                r["nodes"].as_u64().unwrap() as usize,
                "{rel}"
            );
            let mut an: Vec<_> = g.named_animations.keys().map(ToString::to_string).collect();
            an.sort();
            assert_eq!(
                an,
                r["anims"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>(),
                "{rel}"
            );
            let mut pi = 0usize;
            for mh in &g.meshes {
                for gp in &gms.get(mh).unwrap().primitives {
                    let (m, pr) = (msh.get(&gp.mesh).unwrap(), &r["prims"][pi]);
                    pi += 1;
                    let Vav::Float32x3(pos) = m.attribute(Mesh::ATTRIBUTE_POSITION).unwrap() else {
                        panic!("{rel}")
                    };
                    assert_eq!(
                        (pos.len(), m.indices().map_or(0, Indices::len)),
                        (
                            pr["vCount"].as_u64().unwrap() as usize,
                            pr["iCount"].as_u64().unwrap() as usize
                        ),
                        "{rel}"
                    );
                    for c in 0..3 {
                        assert!(
                            (pos[0][c] as f64 - pr["p0"][c].as_f64().unwrap()).abs() < 1e-4,
                            "{rel}"
                        );
                    }
                    if let (Some(n0), Some(Vav::Float32x3(nm))) =
                        (pr["n0"].as_array(), m.attribute(Mesh::ATTRIBUTE_NORMAL))
                    {
                        for c in 0..3 {
                            assert!(
                                (nm[0][c] as f64 - n0[c].as_f64().unwrap()).abs() < 1e-2,
                                "{rel}"
                            );
                        }
                    }
                    if let (Some(ue), Some(Vav::Float32x2(uv))) =
                        (pr["uvSample"].as_array(), m.attribute(Mesh::ATTRIBUTE_UV_0))
                        && uv.len() > 1
                    {
                        for c in 0..2 {
                            assert!(
                                (uv[1][c] as f64 - ue[c].as_f64().unwrap()).abs() < 1e-3,
                                "{rel}"
                            );
                        }
                    }
                }
            }
        }
        println!("REF_VERIFIED count={}", gh.len());
    }
    println!(
        "REAL_GLB_SUMMARY count={} total_ms={ms:.2} max_peak_bytes={peak}",
        sh.len()
    );
}
