//! Headless contract tests for `ashfox-bevy-foundation` world delivery reader.
use ashfox_bevy_foundation::*;
use std::{collections::HashMap, sync::atomic::AtomicBool};

#[test]
fn delivery_wire_leases_pressure_cancel_and_malformed() {
    let data = vec![0x2au8; 40];
    let slices = [&data[..16], &data[16..32], &data[32..]];
    let parts: Vec<_> = slices
        .iter()
        .enumerate()
        .map(|(i, b)| WorldDeliveryPartRecord {
            index: i as u32,
            path: world_delivery_part_path("a.bin", i as u32),
            offset: (i * 16) as u64,
            size: b.len() as u64,
            sha256: sha256_hex(b),
        })
        .collect();
    let files = vec![WorldDeliveryFileRecord {
        path: "a.bin".into(),
        media_type: "application/octet-stream".into(),
        size: 40,
        sha256: sha256_hex(&data),
        parts: Some(parts.clone()),
    }];
    let generation = compute_world_delivery_generation("w", &files).unwrap();
    assert_eq!(
        generation,
        "349b1b8c9cd351a4957a11f12782f7df575f7d4ac820976671aa07cd2b79169a"
    );
    let doc = WorldDeliveryManifest {
        format: WORLD_DELIVERY_FORMAT.into(),
        version: 1,
        id: "w".into(),
        generation: generation.clone(),
        files,
    };
    let (json, lim) = (
        serde_json::to_vec(&doc).unwrap(),
        WorldDeliveryLimits::default(),
    );
    let parsed = parse_world_delivery(&json, Some("w"), Some(&generation), &lim).unwrap();
    let src: HashMap<_, _> = parts
        .iter()
        .zip(slices)
        .map(|(p, b)| (p.path.clone(), b.to_vec()))
        .collect();
    let mut r = WorldDeliveryReader::new(
        parsed.clone(),
        WorldDeliveryLimits {
            max_retained_bytes: 50,
            ..lim.clone()
        },
    );
    let (w1, w2) = (
        r.begin_wait("a.bin").unwrap(),
        r.begin_wait("a.bin").unwrap(),
    );
    r.cancel_wait(&w1);
    assert_eq!(r.stats().active_waiters, 1);
    assert_eq!(
        r.acquire_lease("a.bin", |k| Ok(src[k].clone()), None)
            .unwrap(),
        1
    );
    assert_eq!(r.leased_bytes("a.bin").unwrap(), data.as_slice());
    r.cancel_wait(&w2);
    r.release_lease("a.bin");
    let st = r.stats();
    assert_eq!(
        (st.active_leases, st.active_entries, st.revoked_entries),
        (0, 0, 1)
    );
    assert!(
        r.acquire_lease("a.bin", |k| Ok(src[k].clone()), None)
            .is_ok()
    ); // Durable reload.
    r.dispose();
    let flag = AtomicBool::new(true);
    assert!(
        r.acquire_lease("a.bin", |k| Ok(src[k].clone()), Some(&flag))
            .is_err()
    );
    let tight_lim = WorldDeliveryLimits {
        max_retained_bytes: 10,
        ..lim.clone()
    };
    let mut tight = WorldDeliveryReader::new(parsed, tight_lim);
    assert!(
        tight
            .acquire_lease("a.bin", |k| Ok(src[k].clone()), None)
            .is_err()
    );
    let dir = std::env::temp_dir().join("ashfox-dlv-rs-test");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    for (k, v) in &src {
        std::fs::write(dir.join(k), v).unwrap();
    }
    std::fs::write(dir.join(WORLD_DELIVERY_FILE), &json).unwrap();
    assert!(verify_world_delivery_dir(&dir, Some("w"), Some(&generation), &lim).is_ok());
    std::fs::write(dir.join("a.bin.part-000.bin"), [0xffu8; 16]).unwrap();
    assert!(verify_world_delivery_dir(&dir, Some("w"), Some(&generation), &lim).is_err());
    let _ = std::fs::remove_dir_all(&dir);
    assert!(parse_world_delivery(&json, Some("w"), Some(&"0".repeat(64)), &lim).is_err());
    let raw = String::from_utf8(json).unwrap();
    for (f, t) in [
        ("\"a.bin\"", "\"../x.bin\""),
        ("\"offset\":16", "\"offset\":12"),
        ("\"offset\":16", "\"offset\":20"),
    ] {
        assert!(parse_world_delivery(raw.replace(f, t).as_bytes(), None, None, &lim).is_err());
    }
}
