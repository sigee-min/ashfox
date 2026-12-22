//! Delivery contract tests.
use ashfox_bevy_foundation::{WorldDeliveryLayout as L, WorldDeliveryReader as R, *};
use std::{fs, sync::atomic::AtomicBool};

#[test]
fn delivery_wire_leases_pressure_cancel_and_malformed() {
    let (d, mut l) = ([0x2au8; 40], WorldDeliveryLimits::default());
    l.max_retained_bytes = 50;
    let gp = "40b303eba8c8b7884c4bb368238cfe7a4eb0fb13bf92ba1f6a8e2ed16993f53f";
    let gh = "633196f2d08ec7181da268f1f12240e91f036208c1642b884993caf12ccdcc7b";
    let (h16, h8, h40) = (sha256_hex(&d[..16]), sha256_hex(&d[32..]), sha256_hex(&d));
    let rh = format!(
        r#"{{"format":"{WORLD_DELIVERY_FORMAT}","version":1,"layout":"hosted","id":"w","generation":"{gh}","files":[{{"path":"a.bin","mediaType":"application/octet-stream","size":40,"sha256":"{h40}","parts":[{{"index":0,"path":"a.bin.part-000.bin","offset":0,"size":16,"sha256":"{h16}"}},{{"index":1,"path":"a.bin.part-001.bin","offset":16,"size":16,"sha256":"{h16}"}},{{"index":2,"path":"a.bin.part-002.bin","offset":32,"size":8,"sha256":"{h8}"}}]}}]}}"#
    );
    let rp = format!("{}}}]}}", &rh[..rh.find(",\"parts\"").unwrap()]);
    let rp = rp.replace(gh, gp).replace("hosted", "portable");
    let get = |k: &str| Ok(d[..if k.ends_with("2.bin") { 8 } else { 16 }].to_vec());
    let (p, q) = (parse_world_delivery, "a.bin.part-000.bin");
    let (jh, jp) = (rh.as_bytes(), rp.as_bytes());
    let m = p(jh, Some("w"), Some(L::Hosted), Some(gh), &l).unwrap();
    let mp = p(jp, Some("w"), Some(L::Portable), Some(gp), &l).unwrap();
    let mut r = R::new(m.clone(), l.clone());
    assert_eq!(m.files[0].sha256, mp.files[0].sha256);
    let (w1, w2) = (r.begin_wait("a.bin"), r.begin_wait("a.bin"));
    r.cancel_wait(&w1.unwrap());
    assert!(r.stats().active_waiters == 1 && r.acquire_lease("a.bin", get, None).unwrap() == 1);
    assert_eq!(r.leased_bytes("a.bin"), Some(d.as_slice()));
    r.cancel_wait(&w2.unwrap());
    r.release_lease("a.bin");
    assert!(r.stats().active_leases == 0 && r.stats().revoked_entries == 1);
    assert!(r.acquire_lease("a.bin", get, None).is_ok());
    r.dispose();
    let ab = AtomicBool::new(true);
    assert!(r.leased_bytes("a.bin").is_none() && r.acquire_lease("a.bin", get, Some(&ab)).is_err());
    l.max_retained_bytes = 10;
    let mut t = R::new(m, l.clone());
    assert!(t.acquire_lease("a.bin", get, None).is_err());
    let dir = std::env::temp_dir().join("ashfox-dlv-rs-test");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let wr = |k: &str, v: &[u8]| fs::write(dir.join(k), v).unwrap();
    let _ = [(0, 16), (1, 16), (2, 8)].map(|(i, n)| wr(&format!("a.bin.part-00{i}.bin"), &d[..n]));
    wr(WORLD_DELIVERY_FILE, jh);
    let v = |ly| verify_world_delivery_dir(&dir, Some("w"), Some(ly), Some(gh), &l);
    assert!(v(L::Hosted).is_ok() && v(L::Portable).is_err());
    let e = |k, b| (wr(k, b), v(L::Hosted).is_ok()).1;
    assert!(!e(q, &[0xff; 16]) && e(q, &d[..16]) && !e("a.bin", &d));
    let _ = fs::remove_dir_all(&dir);
    let f = |x, y| p(rh.replace(x, y).as_bytes(), None, None, None, &l).is_err();
    assert!(p(jh, None, None, Some(&"0".repeat(64)), &l).is_err() && f("hosted\"", "portable\""));
    assert!(f("a.bin\"", "../x.bin\"") && f("set\":16", "set\":12") && f("set\":16", "set\":20"));
}
