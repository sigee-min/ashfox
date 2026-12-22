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
    let q = std::f32::consts::FRAC_1_SQRT_2;
    let d: [f32; 29] = [
        0., 0., 0., 1., 0., 0., 0., 1., 0., 1., 2., 3., -2., 0.5, 4., 0., 0., 0., 1., 0., q, 0., q,
        1., 2., 1., 0.5, 1., 3.,
    ];
    let b = d.iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<_>>();
    let i0 = [0u16, 1, 2].map(u16::to_le_bytes).concat();
    let mk = |n: usize, ex: &str, at: &str, en: &str, m: bool| {
        let ib = [
            &b[36..36 + n * 12],
            &b[60..60 + n * 16],
            &b[92..92 + n * 12],
        ]
        .concat();
        let (il, c, mut e) = (ib.len(), n * 10, vec![0u8; ib.len() + 64]);
        let el = mo::encode_vertex_buffer(&mut e, il + 64, &ib, c, 4).unwrap();
        let bb = [
            &b[..36],
            i0.as_slice(),
            &[0; 2],
            if m { &e[..el] } else { &ib },
        ]
        .concat();
        let (bl, o1, o2) = (bb.len(), n * 12, n * 28);
        let mo_ = format!(
            r#"{{"buffer":0,"byteOffset":44,"byteLength":{el},"byteStride":4,"count":{c},"mode":"ATTRIBUTES"}}"#
        );
        let bv = if m {
            format!(
                r#"{{"buffer":1,"byteOffset":0,"byteLength":{il},"extensions":{{"EXT_meshopt_compression":{mo_}}}}}"#
            )
        } else {
            format!(r#"{{"buffer":0,"byteOffset":44,"byteLength":{il}}}"#)
        };
        let bs = if m {
            format!(r#"[{{"byteLength":{bl}}},{{"byteLength":{il}}}]"#)
        } else {
            format!(r#"[{{"byteLength":{bl}}}]"#)
        };
        glb(
            &format!(
                r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"nodes":[0]}}],"nodes":[{{"translation":[10,2,-4],"rotation":[0,{q},0,{q}],"scale":[2,3,4],"children":[1]}},{{"name":"crates",{en},"children":[2],"extensions":{{"EXT_mesh_gpu_instancing":{{"attributes":{{{at}}}}}}}}},{{"name":"marker","translation":[0,5,0]}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}},"indices":1}}]}}],"buffers":{bs},"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":36}},{{"buffer":0,"byteOffset":36,"byteLength":6}},{bv}],"accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[1,1,0]}},{{"bufferView":1,"componentType":5123,"count":3,"type":"SCALAR"}},{{"bufferView":2,"byteOffset":0,"componentType":5126,"count":{n},"type":"VEC3"}},{{"bufferView":2,"byteOffset":{o1},"componentType":5126,"count":{n},"type":"VEC4"}},{{"bufferView":2,"byteOffset":{o2},"componentType":5126,"count":{n},"type":"VEC3"}}],{ex}}}"#
            ),
            &bb,
        )
    };
    let eu = r#""extensionsUsed":["EXT_mesh_gpu_instancing"]"#;
    let er = r#""extensionsUsed":["EXT_mesh_gpu_instancing"],"extensionsRequired":["EXT_mesh_gpu_instancing"]"#;
    let em = r#""extensionsUsed":["EXT_mesh_gpu_instancing","EXT_meshopt_compression"],"extensionsRequired":["EXT_mesh_gpu_instancing","EXT_meshopt_compression"]"#;
    let (ba, id, nm) = (
        r#""TRANSLATION":2,"ROTATION":3,"SCALE":4"#,
        Dir::default(),
        ["o.glb", "r.glb", "m.glb", "1.glb"],
    );
    let ic = [(2, eu, 0), (2, er, 0), (2, em, 1), (1, eu, 0)]
        .map(|(n, e, m)| mk(n, e, ba, r#""mesh":0"#, m == 1));
    for (n, g) in nm.iter().zip(&ic) {
        let o = normalize_glb(g, n, &lim).unwrap();
        assert!(
            o.modified && !String::from_utf8_lossy(&o.bytes).contains("EXT_mesh_gpu_instancing")
        );
        id.insert_asset(Path::new(n), g.clone());
    }
    let (mut ia, _) = load(Some(id), None, &nm.map(Into::into));
    ia.update();
    let tf = |x, y, z, r, u| {
        Transform::from_xyz(x, y, z)
            .with_rotation(r)
            .with_scale(u)
            .compute_affine()
    };
    let rq = Quat::from_xyzw(0., q, 0., q);
    let ptf = tf(10., 2., -4., rq, Vec3::new(2., 3., 4.));
    let ea = [
        ptf * tf(1., 2., 3., Quat::IDENTITY, Vec3::new(1., 2., 1.)),
        ptf * tf(-2., 0.5, 4., rq, Vec3::new(0.5, 1., 3.)),
    ];
    let mut mq = ia
        .world_mut()
        .query::<(&GlobalTransform, &Mesh3d, &bevy::camera::primitives::Aabb)>();
    let am = mq
        .iter(ia.world())
        .map(|(g, m, a)| (g.affine(), m.0.id(), a.half_extents))
        .collect::<Vec<_>>();
    assert_eq!(
        (
            am.len(),
            am.iter()
                .map(|x| x.1)
                .collect::<std::collections::HashSet<_>>()
                .len()
        ),
        (7, 4)
    );
    for (i, e) in ea.iter().enumerate() {
        let c = am
            .iter()
            .filter(|(g, _, h)| {
                g.translation.distance(e.translation) < 1e-3
                    && (g.matrix3 - e.matrix3).abs_diff_eq(bevy::math::Mat3A::ZERO, 1e-3)
                    && h.length() > 0.1
            })
            .count();
        assert_eq!(c, 4 - i);
    }
    let mut nq = ia.world_mut().query::<(&Name, &GlobalTransform)>();
    let mp = ptf.transform_point3(Vec3::Y * 5.);
    assert_eq!(
        nq.iter(ia.world())
            .filter(|(n, g)| n.as_str() == "marker" && g.translation().distance(mp) < 1e-3)
            .count(),
        4
    );
    let pj = |g: &[u8], f: &str, t: &str| {
        let l = u32::from_le_bytes(g[12..16].try_into().unwrap()) as usize;
        glb(
            &std::str::from_utf8(&g[20..20 + l]).unwrap().replace(f, t),
            &g[28 + l..],
        )
    };
    let (mut zq, mut nf) = (ic[0].clone(), ic[0].clone());
    if let Some(p) = zq.windows(16).rposition(|w| w == &b[60..76]) {
        zq[p..p + 16].fill(0);
    }
    if let Some(p) = nf.windows(12).rposition(|w| w == &b[36..48]) {
        nf[p..p + 4].copy_from_slice(&f32::NAN.to_le_bytes());
    }
    let (m0, c0) = (
        r#""byteOffset":56,"componentType":5126,"count":"#,
        r#""byteOffset":0,"componentType":512"#,
    );
    for (i, g) in [
        mk(1, eu, r#""_C":2"#, r#""mesh":0"#, false),
        mk(1, eu, ba, r#""camera":0"#, false),
        mk(1, eu, ba, r#""mesh":0,"skin":0"#, false),
        zq,
        nf,
        pj(&ic[0], &format!("{m0}2"), &format!("{m0}1")),
        pj(&ic[3], &format!("{c0}6"), &format!("{c0}3")),
    ]
    .iter()
    .enumerate()
    {
        assert!(
            normalize_glb(g, "x", &lim)
                .unwrap_err()
                .to_string()
                .contains("EXT_mesh_gpu_instancing"),
            "{i}"
        );
    }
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
#[test]
fn uv_transform_independent_channels() {
    use bevy::mesh::UvChannel;
    let (lim, dir) = (GlbDecodeLimits::default(), Dir::default());
    let png = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x01\0\0\0\x01\x08\x06\0\0\0\x1f\x15\xc4\x89\0\0\0\rIDATx\x9cc\xf8\xcf\xc0\xf0\x1f\0\x05\0\x01\xff\x89\x99=\x1d\0\0\0\0IEND\xaeB`\x82";
    dir.insert_asset(Path::new("t0.png"), png.to_vec());
    dir.insert_asset(Path::new("t1.png"), png.to_vec());
    let b = b"\0\0\0\0\0\0\0\0\0\0\0\0\0\0\x80?\0\0\0\0\0\0\0\0\0\0\0\0\0\0\x80?\0\0\0\0\xcd\xcc\xcc=\xcd\xccL>\0\0\0?\0\0\x80>\xcd\xccL>333?\xcd\xccL>\x9a\x99\x99>\x9a\x99\x19>\x9a\x99Y?ff&?\xcd\xcc\xcc=\0\0\x01\0\x02\0";
    let build = |mats: &str, mm: bool| {
        let pr = if mm {
            r#"{"primitives":[{"attributes":{"POSITION":0,"TEXCOORD_0":1,"TEXCOORD_1":2},"indices":3,"material":0}]},{"primitives":[{"attributes":{"POSITION":0,"TEXCOORD_0":1,"TEXCOORD_1":2},"indices":3,"material":1}]}"#
        } else {
            r#"{"primitives":[{"attributes":{"POSITION":0,"TEXCOORD_0":1,"TEXCOORD_1":2},"indices":3,"material":0}]}"#
        };
        let (ns, rs) = if mm {
            (r#"{"mesh":0},{"mesh":1}"#, "0,1")
        } else {
            (r#"{"mesh":0}"#, "0")
        };
        glb(
            &format!(
                r#"{{"asset":{{"version":"2.0"}},"scene":0,"scenes":[{{"nodes":[{rs}]}}],"nodes":[{ns}],"meshes":[{pr}],"materials":[{mats}],"textures":[{{"source":0}},{{"source":1}}],"images":[{{"uri":"t0.png"}},{{"uri":"t1.png"}}],"buffers":[{{"byteLength":90}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":36,"target":34962}},{{"buffer":0,"byteOffset":36,"byteLength":24,"target":34962}},{{"buffer":0,"byteOffset":60,"byteLength":24,"target":34962}},{{"buffer":0,"byteOffset":84,"byteLength":6,"target":34963}}],"accessors":[{{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[0,0,0],"max":[1,1,0]}},{{"bufferView":1,"componentType":5126,"count":3,"type":"VEC2"}},{{"bufferView":2,"componentType":5126,"count":3,"type":"VEC2"}},{{"bufferView":3,"componentType":5123,"count":3,"type":"SCALAR"}}],"extensionsUsed":["KHR_texture_transform"],"extensionsRequired":["KHR_texture_transform"]}}"#
            ),
            b,
        )
    };
    let m0 = r#"{"name":"ao","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"scale":[2,2]}}}},"occlusionTexture":{"index":1,"texCoord":1}}"#;
    let m1 = r#"{"name":"nrm","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0.1,0.3],"scale":[2,0.5],"rotation":1.5707963267948966}}}},"normalTexture":{"index":1}}"#;
    let m2 = r#"{"name":"em","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0,0],"scale":[1,1],"rotation":0}}}},"emissiveTexture":{"index":1,"extensions":{"KHR_texture_transform":{"offset":[0.25,0.5],"scale":[2,3]}}}}"#;
    let m3 = r#"{"name":"ov","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"texCoord":0,"extensions":{"KHR_texture_transform":{"scale":[2,2],"texCoord":1}}}},"normalTexture":{"index":1,"texCoord":1,"extensions":{"KHR_texture_transform":{"scale":[2,2]}}}}"#;
    let m4 = r#"{"name":"sh","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0.1,0.2],"scale":[2,3]}}}},"occlusionTexture":{"index":1,"texCoord":1,"extensions":{"KHR_texture_transform":{"offset":[0.1,0.2],"scale":[2,3]}}}}"#;
    let m5 = r#"{"name":"id","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0,0],"scale":[1,1],"rotation":0}}}},"occlusionTexture":{"index":1,"texCoord":1}}"#;
    let m6 = format!(
        r#"{m0},{{"name":"raw","pbrMetallicRoughness":{{"baseColorTexture":{{"index":0}}}},"occlusionTexture":{{"index":1,"texCoord":1}}}}"#
    );
    let m7 = r#"{"name":"three","pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"scale":[2,2]}}}},"normalTexture":{"index":1,"extensions":{"KHR_texture_transform":{"scale":[3,3]}}},"occlusionTexture":{"index":1,"texCoord":1}}"#;
    let e = normalize_glb(&build(m7, false), "bad3.glb", &lim).unwrap_err();
    let e = e.to_string();
    let ok = !normalize_glb(&build(m4, false), "sh.glb", &lim)
        .unwrap()
        .modified;
    assert!(ok && e.contains("bad3.glb") && e.contains("materials[0]") && e.contains("three"));
    let cases = [
        ("ao.glb", m0, false, [0.2, 0.4, 0.2, 0.3], 0),
        ("nrm.glb", m1, false, [0.2, 0.1, 0.1, 0.2], 2),
        ("em.glb", m2, false, [0.1, 0.2, 0.45, 1.1], 2),
        ("ov.glb", m3, false, [0.4, 0.6, 0.4, 0.6], 0),
        ("sh.glb", m4, false, [0.3, 0.8, 0.5, 1.1], 3),
        ("id.glb", m5, false, [0.1, 0.2, 0.2, 0.3], 2),
        ("mix.glb", &m6, true, [0.2, 0.4, 0.2, 0.3], 0),
    ];
    let names = cases.iter().map(|c| c.0.into()).collect::<Vec<String>>();
    for (n, m, mm, _, _) in &cases {
        dir.insert_asset(Path::new(n), build(m, *mm));
    }
    let (a, hs) = load(Some(dir), None, &names);
    let near = |p: Vec2, x: f32, y: f32| (p.x - x).abs() < 1e-4 && (p.y - y).abs() < 1e-4;
    let (a0, a1) = (Mesh::ATTRIBUTE_UV_0, Mesh::ATTRIBUTE_UV_1);
    let eff = |mt: &GltfMaterial, m: &Mesh, ch: &UvChannel| {
        let u = col(m, if *ch == UvChannel::Uv1 { a1 } else { a0 }).1;
        let uv = u.first().unwrap_or(&col(m, a0).1[0]);
        mt.uv_transform.transform_point2(Vec2::new(uv[0], uv[1]))
    };
    for (&(name, _, mm, e, fl), h) in cases.iter().zip(&hs) {
        let g = res::<Gltf>(&a).get(h).unwrap();
        for (mi, &(ex, fl)) in [(e, fl), ([0.1, 0.2, 0.2, 0.3], 2)]
            .iter()
            .take(1 + usize::from(mm))
            .enumerate()
        {
            let p = &res::<GltfMesh>(&a).get(&g.meshes[mi]).unwrap().primitives[0];
            let (m, mt) = (
                res::<Mesh>(&a).get(&p.mesh).unwrap(),
                res::<GltfMaterial>(&a)
                    .get(p.material.as_ref().unwrap())
                    .unwrap(),
            );
            let sc = match name {
                "nrm.glb" | "ov.glb" => &mt.normal_map_channel,
                "em.glb" => &mt.emissive_channel,
                _ => &mt.occlusion_channel,
            };
            let (gb, go) = (eff(mt, m, &mt.base_color_channel), eff(mt, m, sc));
            assert!(
                near(gb, ex[0], ex[1])
                    && near(go, ex[2], ex[3])
                    && (mt.uv_transform.matrix2.x_axis.x != 1.0) == (fl & 1 != 0)
                    && (fl & 2 == 0 || near(col(m, Mesh::ATTRIBUTE_UV_0).1[0].into(), 0.1, 0.2)),
                "{name}[{mi}]: {gb:?} {go:?}"
            );
        }
    }
}
