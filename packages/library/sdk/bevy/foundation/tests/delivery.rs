//! Delivery contract tests.
use ashfox_bevy_foundation::{WorldDeliveryReader as R, *};
use std::{fs, sync::atomic::AtomicBool};

#[test]
fn delivery_wire_leases_pressure_cancel_and_malformed() {
    let (d, mut l) = ([0x2au8; 40], WorldDeliveryLimits::default());
    let g = "349b1b8c9cd351a4957a11f12782f7df575f7d4ac820976671aa07cd2b79169a";
    let (h16, h8, h40) = (sha256_hex(&d[..16]), sha256_hex(&d[32..]), sha256_hex(&d));
    let raw = format!(
        r#"{{"format":"{WORLD_DELIVERY_FORMAT}","version":1,"id":"w","generation":"{g}","files":[{{"path":"a.bin","mediaType":"application/octet-stream","size":40,"sha256":"{h40}","parts":[{{"index":0,"path":"a.bin.part-000.bin","offset":0,"size":16,"sha256":"{h16}"}},{{"index":1,"path":"a.bin.part-001.bin","offset":16,"size":16,"sha256":"{h16}"}},{{"index":2,"path":"a.bin.part-002.bin","offset":32,"size":8,"sha256":"{h8}"}}]}}]}}"#
    );
    l.max_retained_bytes = 50;
    let get = |k: &str| Ok(d[..if k.ends_with("2.bin") { 8 } else { 16 }].to_vec());
    let json = raw.as_bytes();
    let parsed = parse_world_delivery(json, Some("w"), Some(g), &l).unwrap();
    let mut r = R::new(parsed.clone(), l.clone());
    let (w1, w2) = (r.begin_wait("a.bin"), r.begin_wait("a.bin"));
    r.cancel_wait(&w1.unwrap());
    assert!(r.stats().active_waiters == 1 && r.acquire_lease("a.bin", get, None).unwrap() == 1);
    assert_eq!(r.leased_bytes("a.bin"), Some(d.as_slice()));
    r.cancel_wait(&w2.unwrap());
    r.release_lease("a.bin");
    let s = r.stats();
    assert!(s.active_leases == 0 && s.active_entries == 0 && s.revoked_entries == 1);
    assert!(r.acquire_lease("a.bin", get, None).is_ok());
    r.dispose();
    assert!(r.leased_bytes("a.bin").is_none() && r.stats().active_holders == 0);
    let c = AtomicBool::new(true);
    assert!(r.acquire_lease("a.bin", get, Some(&c)).is_err());
    l.max_retained_bytes = 10;
    let mut t = R::new(parsed, l.clone());
    assert!(t.acquire_lease("a.bin", get, None).is_err());
    let dir = std::env::temp_dir().join("ashfox-dlv-rs-test");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let wr = |k: &str, v: &[u8]| fs::write(dir.join(k), v).unwrap();
    let wp = |i, n| wr(&format!("a.bin.part-00{i}.bin"), &d[..n]);
    let _ = [(0, 16), (1, 16), (2, 8)].map(|(i, n)| wp(i, n));
    wr("a.bin", &d);
    wr(WORLD_DELIVERY_FILE, json);
    assert!(verify_world_delivery_dir(&dir, Some("w"), Some(g), &l).is_ok());
    wr("a.bin.part-000.bin", &[0xffu8; 16]);
    assert!(verify_world_delivery_dir(&dir, Some("w"), Some(g), &l).is_err());
    let _ = fs::remove_dir_all(&dir);
    let p = |b: &[u8], e: Option<&str>| parse_world_delivery(b, None, e, &l);
    assert!(p(json, Some(&"0".repeat(64))).is_err());
    let f = |x: &str, y: &str| p(raw.replace(x, y).as_bytes(), None).is_err();
    assert!(f("a.bin\"", "../x.bin\"") && f("set\":16", "set\":12") && f("set\":16", "set\":20"));
}
