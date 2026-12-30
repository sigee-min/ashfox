//! GLB byte-budget and bounded async read contract tests.
#![cfg(feature = "client")]
use ashfox_bevy_foundation::*;
use bevy::asset::io::{AssetReaderError::Io, *};
use std::{io, io::ErrorKind::*, path::Path, pin::Pin, sync::atomic::*, sync::*, task::*};
type F<'a, T> = bevy::tasks::BoxedFuture<'a, Result<T, AssetReaderError>>;
type P = Poll<io::Result<usize>>;
struct R(Arc<(Vec<u8>, usize, u8, AtomicUsize)>, usize, bool);
impl futures_lite::AsyncRead for R {
    fn poll_read(mut self: Pin<&mut Self>, _: &mut Context<'_>, b: &mut [u8]) -> P {
        if self.0.2 == 2 || std::mem::take(&mut self.2) {
            let k = [Interrupted, BrokenPipe][(self.0.2 == 2) as usize];
            return Poll::Ready(Err(io::Error::new(k, "boom")));
        }
        let n = (self.0.0.len() - self.1).min(b.len()).min(self.0.1);
        b[..n].copy_from_slice(&self.0.0[self.1..self.1 + n]);
        self.1 += n;
        self.0.3.fetch_add(n, Ordering::SeqCst);
        Poll::Ready(Ok(n))
    }
}
impl Reader for R {
    fn seekable(&mut self) -> Result<&mut dyn SeekableReader, ReaderNotSeekableError> {
        Err(ReaderNotSeekableError)
    }
}
macro_rules! st { ($($m:ident -> $t:ty),*) => { $(fn $m<'a>(&'a self, _: &'a Path) -> F<'a, $t> { todo!() })* }; }
impl ErasedAssetReader for R {
    fn read<'a>(&'a self, _: &'a Path) -> F<'a, Box<dyn Reader + 'a>> {
        Box::pin(async move { Ok(Box::new(R(self.0.clone(), 0, self.0.2 == 1)) as _) })
    }
    st!(read_meta -> Box<dyn Reader + 'a>, read_directory -> Box<PathStream>, is_directory -> bool, read_meta_bytes -> Vec<u8>);
}
fn glb(d: &str, b: &[u8]) -> Vec<u8> {
    let (mut j, mut b) = (d.as_bytes().to_vec(), b.to_vec());
    j.resize((j.len() + 3) & !3, b' ');
    b.resize((b.len() + 3) & !3, 0);
    let h = [0x46546C67, 2, 28 + j.len() + b.len(), j.len(), 0x4E4F534A];
    let hb = [b.len() as u32, 0x4E4942].map(u32::to_le_bytes).concat();
    [h.map(|x| (x as u32).to_le_bytes()).concat(), j, hb, b].concat()
}
#[test]
fn glb_reader_and_decode_budgets() {
    let pj = r#"{"asset":{"version":"2.0"},"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":8}]}"#;
    let sj = r#"{"asset":{"version":"2.0"},"extensionsUsed":["EXT_meshopt_compression"],"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":8}]}"#;
    let (p, sg, mut enc) = (glb(pj, &[1; 8]), glb(sj, &[2; 8]), [0u8; 32]);
    let el = meshoptimizer::encode_index_sequence(&mut enc, 32, &[0u16, 1, 2], 3).unwrap();
    let (n, bo) = (p.len(), (el + 3) & !3);
    let (ov, big, non) = (vec![0; n + 40], vec![0; 4096], vec![7; n + 40]);
    let hash = sha256_hex(&p);
    for data in [&p[..], &p[..n - 1], &ov, &non[..n]] {
        let mut r = R(Arc::new((data.to_vec(), n, 0, 0.into())), 0, false);
        let read = assets::motion::read_verified(&mut r, n as u64, &hash);
        assert_eq!(futures_lite::future::block_on(read).is_ok(), data == p);
        assert_eq!(r.1, data.len().min(n + 1));
    }
    let md = |l, bl, t: &[u8]| {
        let j = format!(
            r#"{{"asset":{{"version":"2.0"}},"extensionsUsed":["EXT_meshopt_compression"],"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{{"byteLength":{bl}}},{{"byteLength":12}}],"bufferViews":[{{"buffer":1,"byteOffset":0,"byteLength":6,"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":0,"byteLength":{el},"byteStride":2,"count":3,"mode":"INDICES"}}}}}},{{"buffer":1,"byteOffset":6,"byteLength":6,"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":{bo},"byteLength":{l},"byteStride":2,"count":3,"mode":"INDICES"}}}}}}]}}"#
        );
        glb(&j, &[&enc[..el], &vec![0; bo - el], t].concat())
    };
    let (pg, og) = (md(4, bo + 4, &[0xFF; 4]), md(el, bo + el, &enc[..el]));
    for (k, d, cap, mv, mt, ch, m, mr, w) in [
        ("lim-1", &p, n + 1, 8, 8, 999, 0, n, ""),
        ("lim", &p, n, 8, 8, 999, 0, n, ""),
        ("lim+1", &p, n - 1, 8, 8, 999, 0, n, "p.glb"),
        ("short-ok", &p, n, 8, 8, 3, 0, n, ""),
        ("short-ov", &ov, n, 8, 8, 3, 0, n + 1, "p.glb"),
        ("intr", &p, n, 8, 8, 7, 1, n, ""),
        ("long", &big, 64, 8, 8, 128, 0, 65, "p.glb"),
        ("io-err", &p, n, 8, 8, 64, 2, 0, "boom"),
        ("non-glb", &non, n, 8, 8, 64, 0, n + 40, ""),
        ("pass-ok", &p, 4096, 8, 8, 0, 0, 0, ""),
        ("pass-tot", &p, 4096, 8, 4, 0, 0, 0, "total BIN size 8"),
        ("pass-view", &p, 4096, 4, 8, 0, 0, 0, "view limit 4"),
        ("strip-tot", &sg, 4096, 8, 4, 0, 0, 0, "total BIN size 8"),
        ("mo-pad-pre", &pg, 4096, 6, 12, 0, 0, 0, "total BIN size 14"),
        ("mo-pad-end", &og, 4096, 6, 14, 0, 0, 0, "total BIN size 16"),
        ("mo-pad-ok", &og, 4096, 6, 16, 0, 0, 0, ""),
    ] {
        let pt = if k == "non-glb" { "i.bin" } else { "p.glb" };
        let mut l = GlbDecodeLimits::default();
        (l.max_input_bytes, l.max_view_bytes) = (cap, mv);
        l.max_total_decoded_bytes = mt;
        let res = if ch == 0 {
            let r = normalize_glb(d, pt, &l);
            r.map(|s| (s.modified, s.bytes)).map_err(|e| e.to_string())
        } else {
            let s = Arc::new((d.clone(), ch, m, AtomicUsize::new(0)));
            let rd = AshfoxGlbAssetReader::new(Box::new(R(s.clone(), 0, m == 1)), l);
            let r = futures_lite::future::block_on(async {
                let (mut x, mut o) = (rd.read(Path::new(pt)).await?, vec![]);
                let e = x.read_to_end(&mut o).await;
                e.map(|_| o).map_err(|e| Io(e.into()))
            });
            assert!(s.3.load(Ordering::SeqCst) <= mr, "{k}");
            r.map(|b| (false, b)).map_err(|e| e.to_string())
        };
        match res {
            Ok((m, b)) => assert!(w.is_empty() && (k == "mo-pad-ok" || (!m && &b == d)), "{k}"),
            Err(e) => assert!(!w.is_empty() && e.contains(w), "{k}: {e}"),
        }
    }
    let mut ubin = vec![0u8; 60];
    let udoc = r#"{"asset":{"version":"2.0"},"meshes":[{"primitives":[{"attributes":{"POSITION":0,"TEXCOORD_0":1},"material":0},{"attributes":{"POSITION":0,"TEXCOORD_0":1},"material":0}]}],"materials":[{"normalTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0.5,0.25]}}}}],"textures":[{"source":0}],"images":[{"uri":"t.png"}],"buffers":[{"byteLength":60}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":24}],"accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3"},{"bufferView":1,"componentType":5126,"count":3,"type":"VEC2"}]}"#;
    let ug_ok = glb(udoc, &ubin);
    ubin[36..40].copy_from_slice(&0x7fc0_0000u32.to_le_bytes());
    let ug_nan = glb(udoc, &ubin);
    let mut ubin_sc = [vec![0u8; 60], vec![0u8; 60]];
    ubin_sc[0][44..48].copy_from_slice(&1e38_f32.to_le_bytes());
    ubin_sc[1][56..60].copy_from_slice(&1e38_f32.to_le_bytes());
    let uv_case = |a: &str, b: &str, bin: &[u8]| glb(&udoc.replace(a, b), bin);
    let ug_pos = uv_case("[0.5,0.25]", "[1e39,0.25]", &[0u8; 60]);
    let ug_neg = uv_case("[0.5,0.25]", "[-1e39,0.25]", &[0u8; 60]);
    let ug_near = uv_case("[0.5,0.25]", "[3.4e38,0.25]", &[0u8; 60]);
    let ug_scu = uv_case(r#""offset":[0.5,0.25]"#, r#""scale":[10,1]"#, &ubin_sc[0]);
    let ug_scv = uv_case(r#""offset":[0.5,0.25]"#, r#""scale":[1,-10]"#, &ubin_sc[1]);
    let uvb = |u: f32| {
        [u, 0.25]
            .repeat(3)
            .into_iter()
            .flat_map(f32::to_le_bytes)
            .collect::<Vec<_>>()
    };
    let qbad = glb(
        r#"{"asset":{"version":"2.0"},"extensionsUsed":["KHR_mesh_quantization"],"extensionsRequired":["KHR_mesh_quantization"],"meshes":[{"primitives":[{"attributes":{"POSITION":0}}]}],"buffers":[{"byteLength":36}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36}],"accessors":[{"bufferView":0,"componentType":5125,"count":3,"type":"VEC3"}]}"#,
        &[0; 36],
    );
    let qdoc = format!(
        r#"{{"asset":{{"version":"2.0"}},"extensionsUsed":["EXT_meshopt_compression","KHR_mesh_quantization"],"extensionsRequired":["EXT_meshopt_compression","KHR_mesh_quantization"],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}},"indices":1}},{{"attributes":{{"POSITION":0}},"indices":1}}]}}],"buffers":[{{"byteLength":{}}},{{"byteLength":26}}],"bufferViews":[{{"buffer":1,"byteOffset":0,"byteLength":6,"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":0,"byteLength":{el},"byteStride":2,"count":3,"mode":"INDICES"}}}}}},{{"buffer":0,"byteOffset":{bo},"byteLength":18}}],"accessors":[{{"bufferView":1,"componentType":5122,"normalized":true,"count":3,"type":"VEC3"}},{{"bufferView":0,"componentType":5123,"count":3,"type":"SCALAR"}}]}}"#,
        bo + 20
    );
    let qal = glb(&qdoc, &[&enc[..el], &vec![0; bo - el + 20]].concat());
    for (k, d, mv, mt, mbv, macc, w) in [
        ("uv-tot60", &ug_nan, 64, 60, 4, 4, "total BIN size 84"),
        ("uv-tot83", &ug_nan, 64, 83, 4, 4, "total BIN size 84"),
        (
            "uv-bv2",
            &ug_nan,
            64,
            128,
            2,
            4,
            "bufferView count exceeds limit 2",
        ),
        (
            "uv-acc2",
            &ug_nan,
            64,
            128,
            4,
            2,
            "accessor count exceeds limit 2",
        ),
        ("uv-ok", &ug_ok, 36, 84, 3, 3, ""),
        ("uv-near", &ug_near, 36, 84, 3, 3, ""),
        ("uv-pos-tot", &ug_pos, 64, 83, 4, 4, "total BIN size 84"),
        (
            "uv-pos",
            &ug_pos,
            36,
            84,
            3,
            3,
            "non-finite float output at element 0 component 0",
        ),
        (
            "uv-neg",
            &ug_neg,
            36,
            84,
            3,
            3,
            "non-finite float output at element 0 component 0",
        ),
        (
            "uv-scale-u",
            &ug_scu,
            36,
            84,
            3,
            3,
            "non-finite float output at element 1 component 0",
        ),
        (
            "uv-scale-v",
            &ug_scv,
            36,
            84,
            3,
            3,
            "non-finite float output at element 2 component 1",
        ),
        (
            "q-bv1",
            &qbad,
            64,
            128,
            1,
            4,
            "bufferView count exceeds limit 1",
        ),
        (
            "q-acc1",
            &qbad,
            64,
            128,
            4,
            1,
            "accessor count exceeds limit 1",
        ),
        ("q-view35", &qal, 35, 64, 3, 3, "view limit 35"),
        ("q-align-short", &qal, 36, 63, 3, 3, "total BIN size 64"),
        ("q-align-ok", &qal, 36, 64, 3, 3, ""),
    ] {
        let mut l = GlbDecodeLimits::default();
        (l.max_view_bytes, l.max_total_decoded_bytes) = (mv, mt);
        (l.max_buffer_views, l.max_accessors) = (mbv, macc);
        match normalize_glb(d, "p.glb", &l) {
            Ok(s) => {
                assert!(
                    w.is_empty()
                        && s.modified
                        && s.baked_uv_channels + s.dequantized_accessors == 1,
                    "{k}"
                );
                if k == "uv-ok" || k == "uv-near" {
                    let exp = uvb(if k == "uv-ok" { 0.5 } else { 3.4e38 });
                    assert_eq!(&s.bytes[s.bytes.len() - 24..], exp.as_slice(), "{k}");
                }
            }
            Err(e) => {
                let s = e.to_string();
                assert!(
                    !w.is_empty() && s.contains("p.glb") && s.contains(w),
                    "{k}: {s}"
                );
            }
        }
    }
    let source = |n: usize| {
        let mut b = (0..n).flat_map(|i| [i as f32, 0., 0.]).collect::<Vec<_>>();
        b.extend(std::iter::repeat_n([0., 0., 0., 1.], n).flatten());
        b.extend(std::iter::repeat_n([1.; 3], n).flatten());
        let b: Vec<u8> = b.into_iter().flat_map(f32::to_le_bytes).collect();
        let (bl, o1, o2) = (b.len(), n * 12, n * 28);
        let j = format!(
            r#"{{"asset":{{"version":"2.0"}},"nodes":[{{"mesh":0,"extensions":{{"EXT_mesh_gpu_instancing":{{"attributes":{{"TRANSLATION":0,"ROTATION":1,"SCALE":2}}}}}}}}],"meshes":[{{"primitives":[{{"attributes":{{"POSITION":0}}}}]}}],"buffers":[{{"byteLength":{bl}}}],"bufferViews":[{{"buffer":0,"byteOffset":0,"byteLength":{bl}}}],"accessors":[{{"bufferView":0,"byteOffset":0,"componentType":5126,"count":{n},"type":"VEC3"}},{{"bufferView":0,"byteOffset":{o1},"componentType":5126,"count":{n},"type":"VEC4"}},{{"bufferView":0,"byteOffset":{o2},"componentType":5126,"count":{n},"type":"VEC3"}}],"extensionsUsed":["EXT_mesh_gpu_instancing"],"extensionsRequired":["EXT_mesh_gpu_instancing"]}}"#
        );
        (j, b)
    };
    let mut jl = GlbDecodeLimits::default();
    let (j, b) = source(256);
    let mut d: serde_json::Value = serde_json::from_str(&j).unwrap();
    let clip = serde_json::json!({"channels":[{"target":{"node":0,"path":"weights"},"sampler":0}],"samplers":[{"input":0,"output":0}]});
    for clips in [256, 257] {
        d["animations"] = vec![clip.clone(); clips].into();
        let input = glb(&d.to_string(), &b);
        let result = normalize_glb(&input, "weights", &jl);
        if clips == 256 {
            let out = result.unwrap();
            assert!(out.peak_bytes > out.bytes.len());
            let mut small = jl;
            small.max_json_bytes = input.len() * 2;
            let err = normalize_glb(&input, "weights", &small).unwrap_err();
            assert!(err.to_string().contains("expanded JSON"));
        } else {
            assert!(result.unwrap_err().to_string().contains("channel count"));
        }
    }
    let inst = |n| {
        let (j, b) = source(n);
        glb(&j, &b)
    };
    let pk = [1, 64, 1024].map(|n| normalize_glb(&inst(n), "i", &jl).unwrap().peak_bytes);
    jl.max_json_bytes = 1024;
    let e = normalize_glb(&inst(64), "i", &jl).unwrap_err().to_string();
    assert!(pk[0] < pk[1] && pk[1] < pk[2] && e.contains("JSON") && e.contains("limit"));
}
