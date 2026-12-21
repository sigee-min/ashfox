//! Headless GLB normalization contract tests (no window, renderer, or GPU).
#![cfg(feature = "client")]

use ashfox_bevy_foundation::*;
use bevy::asset::io::{AssetSourceBuilder as Asb, AssetSourceId::Default as Def, memory::*};
use bevy::asset::{AssetApp, LoadState};
use bevy::mesh::{Indices, MeshPlugin, VertexAttributeValues as Vav};
use bevy::prelude::*;
use bevy::{gltf::*, world_serialization::*};
use meshoptimizer as mo;
use serde_json::{Value, json};
use std::{env, fs, path::Path, time::*};

#[derive(Resource, Default)]
struct Ready(usize);
fn glb(doc: &str, bin: &[u8]) -> Vec<u8> {
    let (mut j, mut b) = (doc.as_bytes().to_vec(), bin.to_vec());
    j.resize((j.len() + 3) & !3, b' ');
    if !b.is_empty() {
        b.resize((b.len() + 3) & !3, 0);
        let bh = [b.len() as u32, 0x004E_4942];
        b.splice(0..0, bh.into_iter().flat_map(u32::to_le_bytes));
    }
    let h = [0x4654_6C67, 2, 20 + j.len() + b.len(), j.len(), 0x4E4F_534A];
    j.splice(0..0, h.into_iter().flat_map(|n| (n as u32).to_le_bytes()));
    [j, b].concat()
}
fn tri(mat: &str) -> Vec<u8> {
    let b = b"\0\0\0\0\0\0\0@\0\0\0\0\0\0\0@\0\0\0\0\0\0\x7f\0\0\x7f\0\0\x7f\0\0\0\0\0\x02\0\0\0\0\0\x01\0\0\0\x01\0\x02\0\0\0\0\0\0\0\0\0\x80?\0\0\0\0\0\0\xff\x7f\0\0\x82Z\0\0\x82Z";
    let m = 16384. / 32767.;
    glb(
        &format!(
            r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"name":"s","nodes":[0]}}],"nodes":[{{"name":"r","children":[1]}},{{"name":"t","mesh":0,"extras":{{"tag":"ok"}}}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0,"NORMAL":1,"TEXCOORD_0":2}},"indices":3,"material":0}}]}}],"materials":[{mat}],"textures":[{{"source":0}}],"images":[{{"uri":"t.png"}}],"buffers":[{{"byteLength":74}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":18,"target":34962}},{{"buffer":0,"byteOffset":18,"byteLength":9,"target":34962}},{{"buffer":0,"byteOffset":30,"byteLength":12,"target":34962}},{{"buffer":0,"byteOffset":42,"byteLength":6,"target":34963}},{{"buffer":0,"byteOffset":50,"byteLength":8}},{{"buffer":0,"byteOffset":58,"byteLength":16}}],"accessors":[{{"bufferView":0,"componentType":5122,"normalized":true,"count":3,"type":"VEC3","min":[0,0,0],"max":[{m},{m},0]}},{{"bufferView":1,"componentType":5120,"normalized":true,"count":3,"type":"VEC3"}},{{"bufferView":2,"componentType":5123,"normalized":false,"count":3,"type":"VEC2"}},{{"bufferView":3,"componentType":5123,"count":3,"type":"SCALAR"}},{{"bufferView":4,"componentType":5126,"count":2,"type":"SCALAR","min":[0],"max":[1]}},{{"bufferView":5,"componentType":5122,"normalized":true,"count":2,"type":"VEC4"}}],"animations":[{{"name":"spin","samplers":[{{"input":4,"output":5,"interpolation":"LINEAR"}}],"channels":[{{"sampler":0,"target":{{"node":1,"path":"rotation"}}}}]}}],"extensionsUsed":["KHR_mesh_quantization","KHR_texture_transform"],"extensionsRequired":["KHR_mesh_quantization","KHR_texture_transform"]}}"#
        ),
        b,
    )
}
fn load(mem: Option<Dir>, fp: Option<String>, ps: &[String]) -> (App, Vec<Handle<Gltf>>) {
    let (mut a, lim) = (App::new(), GlbDecodeLimits::default());
    if let Some(d) = mem {
        let r = move || Box::new(MemoryAssetReader { root: d.clone() }) as _;
        a.register_asset_source(Def, ashfox_glb_source(Asb::new(r), lim));
    } else if let Some(p) = &fp {
        register_ashfox_glb_source(&mut a, Def, p, lim);
    }
    let ap = AssetPlugin {
        file_path: fp.unwrap_or_default(),
        ..default()
    };
    let (ip, ws) = (ImagePlugin::default(), WorldSerializationPlugin);
    let an = bevy::animation::AnimationPlugin;
    a.add_plugins((MinimalPlugins, ap, TransformPlugin, MeshPlugin, ip));
    a.add_plugins((an, GltfPlugin::default(), ws));
    a.init_resource::<Ready>();
    a.add_observer(|_: On<WorldInstanceReady>, mut r: ResMut<Ready>| r.0 += 1);
    a.finish();
    a.cleanup();
    let srv = a.world().resource::<AssetServer>().clone();
    let hs: Vec<_> = ps.iter().map(|p| srv.load::<Gltf>(p.clone())).collect();
    let end = Instant::now() + Duration::from_secs(10);
    let ok = |h: &Handle<Gltf>| matches!(srv.get_load_state(h), Some(LoadState::Loaded));
    while !hs.iter().all(ok) {
        assert!(Instant::now() < end);
        a.update();
    }
    let gs = res::<Gltf>(&a);
    let sc = |h: &Handle<Gltf>| gs.get(h).unwrap().scenes[0].clone();
    let scs: Vec<_> = hs.iter().map(sc).collect();
    for s in scs {
        a.world_mut().spawn(WorldAssetRoot(s));
    }
    while a.world().resource::<Ready>().0 < hs.len() {
        assert!(Instant::now() < end);
        a.update();
    }
    (a, hs)
}
fn ve(a: &[f32], v: Option<&Value>, t: f64) -> bool {
    let ok = |(y, &z): (&Value, &f32)| (z as f64 - y.as_f64().unwrap()).abs() < t;
    v.and_then(Value::as_array)
        .is_none_or(|x| x.iter().zip(a).all(ok))
}
fn col(m: &Mesh, k: bevy::mesh::MeshVertexAttribute) -> (&[[f32; 3]], &[[f32; 2]]) {
    match m.attribute(k) {
        Some(Vav::Float32x3(v)) => (v, &[]),
        Some(Vav::Float32x2(v)) => (&[], v),
        _ => (&[], &[]),
    }
}
fn res<T: bevy::asset::Asset>(a: &App) -> &Assets<T> {
    a.world().resource()
}
#[test]
fn glb_normalize_contract_matrix() {
    let lim = GlbDecodeLimits::default();
    let (mut o, mut t, mut s, mut vb) = ([0u8; 8], [0u8; 32], [0u8; 32], [0u8; 64]);
    mo::encode_filter_oct(&mut o, 1, 8, 12, &[0., 0., 1., 0.]).unwrap();
    let vn = mo::encode_vertex_buffer(&mut vb, 64, &o, 1, 8).unwrap();
    let tn = mo::encode_index_buffer(&mut t, 32, &[0u16, 1, 2], 3).unwrap();
    let sn = mo::encode_index_sequence(&mut s, 32, &[0u16, 2, 1], 3).unwrap();
    for (m, f, st, c, enc) in [
        ("ATTRIBUTES", "OCTAHEDRAL", 8, 1, &vb[..vn]),
        ("TRIANGLES", "NONE", 2, 3, &t[..tn]),
        ("INDICES", "NONE", 2, 3, &s[..sn]),
    ] {
        let (el, dl) = (enc.len(), c * st);
        let d = format!(
            r#"{{"asset":{{"version":"2.0"}},"extensionsUsed":["EXT_meshopt_compression"],"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{{"byteLength":{el}}},{{"byteLength":{dl}}}],"bufferViews":[{{"buffer":1,"byteOffset":0,"byteLength":{dl},"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":0,"byteLength":{el},"byteStride":{st},"count":{c},"mode":"{m}","filter":"{f}"}}}}}}]}}"#
        );
        let r = normalize_glb(&glb(&d, enc), "m.glb", &lim).unwrap();
        assert_eq!(r.decompressed_views, 1);
    }
    let u = r#"{"asset":{"version":"2.0"},"extensionsRequired":["ASHFOX_unknown"]}"#;
    let m = r#"{"asset":{"version":"2.0"},"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":48,"extensions":{"EXT_meshopt_compression":{"buffer":0,"byteOffset":0,"byteLength":8,"byteStride":4,"count":12,"mode":"ATTRIBUTES"}}}]}"#;
    let (uk, bm) = (glb(u, &[]), glb(m, &[0; 8]));
    for (n, b, e) in [
        ("h.glb", b"bad-glb-bytes-012345".as_slice(), "magic"),
        ("u.glb", &uk, "ASHFOX_unknown"),
        ("b.glb", &bm, "EXT_meshopt_compression"),
    ] {
        let err = normalize_glb(b, n, &lim).unwrap_err().to_string();
        assert!(err.contains(e));
    }
    let dir = Dir::default();
    dir.insert_asset(Path::new("t.png"), b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82".to_vec());
    dir.insert_asset(Path::new("s.glb"), tri(r#"{"pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0.1,0.2],"scale":[2,3]}}}}}"#));
    dir.insert_asset(Path::new("w.glb"), tri(r#"{"normalTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[1,2],"scale":[3,4]}}}}"#));
    let (mut a, hs) = load(Some(dir), None, &["s.glb".into(), "w.glb".into()]);
    let gm = |h: &Handle<Gltf>| {
        let g = res::<Gltf>(&a).get(h).unwrap();
        let m = &res::<GltfMesh>(&a).get(&g.meshes[0]).unwrap().primitives[0].mesh;
        (g, res::<Mesh>(&a).get(m).unwrap())
    };
    let ((g0, m0), (_, m1)) = (gm(&hs[0]), gm(&hs[1]));
    let p = col(m0, Mesh::ATTRIBUTE_POSITION).0;
    let uv = col(m1, Mesh::ATTRIBUTE_UV_0).1;
    let mat = res::<GltfMaterial>(&a).get(&g0.materials[0]).unwrap();
    let t = mat.uv_transform.translation;
    assert!(g0.named_animations.contains_key("spin") && (t.x - 0.1).abs() < 1e-5);
    assert!((t.y - 0.2).abs() < 1e-5 && (p[1][0] - 16384. / 32767.).abs() < 1e-5);
    assert!(matches!(m0.indices(), Some(Indices::U16(v)) if v == &[0, 1, 2]));
    assert!((uv[1][0] - 7.).abs() < 1e-4 && (uv[2][1] - 6.).abs() < 1e-4);
    let mut qe = a.world_mut().query::<&GltfExtras>();
    assert!(qe.iter(a.world()).any(|e| e.value.contains("ok")));
}
#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR"]
fn real_cli_export_glb() {
    let root = env::var("ASHFOX_REAL_EXPORT_DIR").unwrap();
    let (mut rels, mut st) = (vec![], vec![Path::new(&root).to_path_buf()]);
    while let Some(d) = st.pop() {
        for p in fs::read_dir(d).unwrap().flatten().map(|e| e.path()) {
            if p.is_dir() {
                st.push(p);
            } else if p.extension().is_some_and(|x| x == "glb") {
                let s = p.strip_prefix(&root).unwrap().to_str().unwrap();
                rels.push(s.replace('\\', "/"));
            }
        }
    }
    rels.sort();
    let (mut peak, mut ms) = (0, 0.);
    for r in &rels {
        let b = fs::read(Path::new(&root).join(r)).unwrap();
        let n = normalize_glb(&b, r, &GlbDecodeLimits::default()).unwrap();
        peak = peak.max(n.peak_bytes);
        ms += n.decode_time.as_secs_f64() * 1e3;
    }
    let (a, hs) = load(None, Some(root), &rels);
    if let Ok(rp) = env::var("ASHFOX_REAL_REF_JSON") {
        let refs: Value = serde_json::from_slice(&fs::read(rp).unwrap()).unwrap();
        let num = |v: &Value| v.as_u64().unwrap() as usize;
        for (rel, h) in rels.iter().zip(&hs) {
            let (g, r, mut pi) = (res::<Gltf>(&a).get(h).unwrap(), &refs[rel], 0);
            let mut an: Vec<_> = g.named_animations.keys().map(|s| &**s).collect();
            an.sort();
            assert!(g.nodes.len() == num(&r["nodes"]) && json!(an) == r["anims"]);
            for mh in &g.meshes {
                for gp in &res::<GltfMesh>(&a).get(mh).unwrap().primitives {
                    let (m, pr) = (res::<Mesh>(&a).get(&gp.mesh).unwrap(), &r["prims"][pi]);
                    pi += 1;
                    let p = col(m, Mesh::ATTRIBUTE_POSITION).0;
                    assert!(p.len() == num(&pr["vCount"]) && ve(&p[0], pr.get("p0"), 1e-4));
                    assert!(m.indices().map_or(0, Indices::len) == num(&pr["iCount"]));
                    let n = col(m, Mesh::ATTRIBUTE_NORMAL).0;
                    assert!(n.is_empty() || ve(&n[0], pr.get("n0"), 1e-2));
                    let u = col(m, Mesh::ATTRIBUTE_UV_0).1;
                    assert!(u.len() <= 1 || ve(&u[1], pr.get("uvSample"), 1e-3));
                }
            }
        }
        println!("REF_VERIFIED count={}", hs.len());
    }
    let c = hs.len();
    println!("REAL_GLB_SUMMARY count={c} total_ms={ms:.2} max_peak_bytes={peak}");
}
