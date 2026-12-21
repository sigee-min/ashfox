//! GLB byte-budget and bounded async read contract tests.
#![cfg(feature = "client")]
use ashfox_bevy_foundation::*;
use bevy::{asset::io::*, tasks::BoxedFuture as BF};
use futures_lite::{AsyncRead, future::block_on};
use std::{io, io::ErrorKind::*, path::Path, pin::Pin, sync::Arc, sync::atomic::*, task::*};
type F<'a, T> = BF<'a, Result<T, AssetReaderError>>;
struct C(Vec<u8>, usize, bool, bool, AtomicUsize);
struct R(Arc<C>, usize, AtomicBool);
struct S(Arc<C>);
impl AsyncRead for R {
    fn poll_read(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
        b: &mut [u8],
    ) -> Poll<io::Result<usize>> {
        let (c, p, o) = (self.0.clone(), self.1, Ordering::SeqCst);
        let n = (c.0.len() - p).min(b.len()).min(c.1);
        if c.3 {
            return Poll::Ready(Err(io::Error::new(BrokenPipe, "boom")));
        }
        if self.2.swap(false, o) {
            return Poll::Ready(Err(Interrupted.into()));
        }
        b[..n].copy_from_slice(&c.0[p..p + n]);
        self.1 += n;
        c.4.fetch_add(n, o);
        Poll::Ready(Ok(n))
    }
}
impl Reader for R {
    fn seekable(&mut self) -> Result<&mut dyn SeekableReader, ReaderNotSeekableError> {
        Err(ReaderNotSeekableError)
    }
}
macro_rules! st { ($($m:ident -> $t:ty),*) => { $(fn $m<'a>(&'a self, _: &'a Path) -> F<'a, $t> { todo!() })* }; }
impl ErasedAssetReader for S {
    fn read<'a>(&'a self, _: &'a Path) -> F<'a, Box<dyn Reader + 'a>> {
        let r = R(self.0.clone(), 0, AtomicBool::new(self.0.2));
        Box::pin(async move { Ok(Box::new(r) as _) })
    }
    st!(read_meta -> Box<dyn Reader + 'a>, read_directory -> Box<PathStream>, is_directory -> bool, read_meta_bytes -> Vec<u8>);
}
fn glb(d: &str, b: &[u8]) -> Vec<u8> {
    let (mut j, mut b) = (d.as_bytes().to_vec(), b.to_vec());
    j.resize((j.len() + 3) & !3, b' ');
    if !b.is_empty() {
        b.resize((b.len() + 3) & !3, 0);
        let h = [b.len() as u32, 0x4E4942].map(u32::to_le_bytes);
        b.splice(0..0, [h[0], h[1]].concat());
    }
    let h = [0x46546C67, 2, 20 + j.len() + b.len(), j.len(), 0x4E4F534A];
    [h.map(|x| (x as u32).to_le_bytes()).concat(), j, b].concat()
}
#[test]
fn glb_reader_and_decode_budgets() {
    let p = glb(
        r#"{"asset":{"version":"2.0"},"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":8}]}"#,
        &[1; 8],
    );
    let (n, mut enc) = (p.len(), [0u8; 32]);
    let (ov, big, non) = (vec![0; n + 40], vec![0; 4096], vec![7; n + 40]);
    for (k, path, d, cap, ch, intr, ioe, ok, mr) in [
        ("lim-1", "a.glb", &p, n + 1, 999, false, false, true, n),
        ("lim", "b.glb", &p, n, 999, false, false, true, n),
        ("lim+1", "c.glb", &p, n - 1, 999, false, false, false, n),
        ("short-ok", "d.glb", &p, n, 3, false, false, true, n),
        ("short-ov", "e.glb", &ov, n, 3, false, false, false, n + 1),
        ("intr", "f.glb", &p, n, 7, true, false, true, n),
        ("long", "g.glb", &big, 64, 128, false, false, false, 65),
        ("io-err", "h.glb", &p, n, 64, false, true, false, 0),
        ("non-glb", "i.bin", &non, n, 64, false, false, true, n + 40),
    ] {
        let c = Arc::new(C(d.clone(), ch, intr, ioe, AtomicUsize::new(0)));
        let l = GlbDecodeLimits {
            max_input_bytes: cap,
            ..Default::default()
        };
        let rdr = AshfoxGlbAssetReader::new(Box::new(S(c.clone())), l);
        let r = block_on(async {
            let (mut x, mut o) = (rdr.read(Path::new(path)).await?, vec![]);
            x.read_to_end(&mut o)
                .await
                .map(|_| o)
                .map_err(|e| AssetReaderError::Io(Arc::new(e)))
        });
        assert!(c.4.load(Ordering::SeqCst) <= mr && r.is_ok() == ok, "{k}");
        if ok {
            assert_eq!(&r.unwrap(), d, "{k}");
        } else {
            assert!(
                r.unwrap_err()
                    .to_string()
                    .contains(if ioe { "boom" } else { path }),
                "{k}"
            );
        }
    }
    let el = meshoptimizer::encode_index_sequence(&mut enc, 32, &[0u16, 1, 2], 3).unwrap();
    let bo = (el + 3) & !3;
    let cat = |t: &[u8]| [enc[..el].to_vec(), vec![0; bo - el], t.to_vec()].concat();
    let (pb, ob) = (cat(&[0xFF; 4]), cat(&enc[..el]));
    let dc = |l| {
        format!(
            r#"{{"asset":{{"version":"2.0"}},"extensionsUsed":["EXT_meshopt_compression"],"extensionsRequired":["EXT_meshopt_compression"],"buffers":[{{"byteLength":{}}},{{"byteLength":12}}],"bufferViews":[{{"buffer":1,"byteOffset":0,"byteLength":6,"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":0,"byteLength":{el},"byteStride":2,"count":3,"mode":"INDICES"}}}}}},{{"buffer":1,"byteOffset":6,"byteLength":6,"extensions":{{"EXT_meshopt_compression":{{"buffer":0,"byteOffset":{bo},"byteLength":{l},"byteStride":2,"count":3,"mode":"INDICES"}}}}}}]}}"#,
            bo + l
        )
    };
    let (pg, og) = (glb(&dc(4), &pb), glb(&dc(el), &ob));
    let sg = glb(
        r#"{"asset":{"version":"2.0"},"extensionsUsed":["EXT_meshopt_compression"],"buffers":[{"byteLength":8}],"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":8}]}"#,
        &[2; 8],
    );
    for (k, b, v, t, w) in [
        ("pass-ok", &p, 8, 8, ""),
        ("pass-tot", &p, 8, 4, "total BIN size 8"),
        ("pass-view", &p, 4, 8, "view limit 4"),
        ("strip-tot", &sg, 8, 4, "total BIN size 8"),
        ("mo-pad-pre", &pg, 6, 12, "total BIN size 14"),
        ("mo-pad-end", &og, 6, 14, "total BIN size 16"),
        ("mo-pad-ok", &og, 6, 16, ""),
    ] {
        let l = GlbDecodeLimits {
            max_input_bytes: 4096,
            max_view_bytes: v,
            max_total_decoded_bytes: t,
            ..Default::default()
        };
        let r = normalize_glb(b, "p.glb", &l);
        if w.is_empty() {
            let s = r.unwrap();
            assert!(k != "pass-ok" || (!s.modified && s.bytes == *b), "{k}");
        } else {
            assert!(r.unwrap_err().to_string().contains(w), "{k}");
        }
    }
}
