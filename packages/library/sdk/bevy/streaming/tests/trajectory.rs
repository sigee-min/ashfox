//! Regional streaming contracts and native playback against a CLI export.

use ashfox_bevy_streaming::regional::*;
use bevy::asset::io::{AssetReaderError as Error, PathStream, memory::*, *};
use bevy::asset::{AssetApp, AssetPlugin, AssetServer};
use bevy::ecs::{observer::On, resource::Resource, system::ResMut};
use bevy::{MinimalPlugins, app::App, state::state::NextState};
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};
use {AshfoxAssetTracker as Tr, AshfoxWorldPhase as Ph, FloatingOriginObserver as Fo};
use {ashfox_bevy_foundation::*, std::path::Path};
static STEP: AtomicUsize = AtomicUsize::new(0);
static BLOCKED: AtomicUsize = AtomicUsize::new(0);
static SHELL: AtomicUsize = AtomicUsize::new(0);
static READS: AtomicUsize = AtomicUsize::new(0);
struct Delay<R>(R);
impl<R: AssetReader> AssetReader for Delay<R> {
    async fn read<'a>(&'a self, p: &'a Path) -> Result<impl Reader + 'a, Error> {
        if p.ends_with("blocked/current.json") {
            std::future::pending::<()>().await;
        }
        if p.ends_with("retry") {
            let first = READS.fetch_add(1, Relaxed) == 0;
            let file = if first { "wrong" } else { "correct" };
            return self.0.read(Path::new(file)).await;
        }
        let gates = [
            "regions/2_0_-1_0.pack",
            "regions/2_-1_0_0.pack",
            "regions/4_1_0_0.pack",
        ];
        for (i, file) in gates.iter().enumerate() {
            while p.ends_with(file) && STEP.load(Relaxed) <= i {
                BLOCKED.store(1, Relaxed);
                bevy::tasks::futures_lite::future::yield_now().await;
            }
        }
        if p.ends_with("archetypes/28_interior/0/0/0.glb") && SHELL.fetch_add(1, Relaxed) != 1 {
            return Err(Error::NotFound(p.into()));
        }
        self.0.read(p.strip_prefix("next").unwrap_or(p)).await
    }
    async fn read_meta<'a>(&'a self, p: &'a Path) -> Result<impl Reader + 'a, Error> {
        self.0.read_meta(p).await
    }
    async fn read_directory<'a>(&'a self, p: &'a Path) -> Result<Box<PathStream>, Error> {
        self.0.read_directory(p).await
    }
    async fn is_directory<'a>(&'a self, p: &'a Path) -> Result<bool, Error> {
        self.0.is_directory(p).await
    }
}
#[derive(Resource, Default)]
struct Log(Vec<(i32, i32)>, bool);
fn rs<T: Resource>(a: &App) -> &T {
    a.world().resource()
}
fn tick(a: &mut App, n: usize) {
    (0..n).for_each(|_| (a.update(), std::thread::yield_now()).1);
}
#[track_caller]
fn until(a: &mut App, done: &dyn Fn(&App) -> bool) {
    for _ in 0..2000 {
        tick(a, 1);
        if done(a) {
            return;
        }
    }
    let error = rs::<AshfoxRegionalState>(a).error();
    panic!("the world did not settle: {error:?}");
}
#[test]
fn regional_vectors_take_memory_in_one_order() {
    use ashfox_bevy_foundation::regional::{REGIONAL_INDEX_FORMAT, TileKey, read_regional_index};
    let vectors: serde_json::Value =
        serde_json::from_str(include_str!("../../../spec/regionalVectors.json")).unwrap();
    for row in vectors["light"].as_array().unwrap() {
        let (bytes, expected): ([u8; 4], Option<[f32; 4]>) =
            serde_json::from_value(row.clone()).unwrap();
        assert_eq!(read_light_st(&bytes), expected, "{bytes:?}");
    }
    // Shared AFXD cut. The application owns the lever and fixed-step clock.
    use ashfox_bevy_streaming::delta::{DeltaCell, DeltaDocument, DeltaError, DeltaInteraction};
    let full = DeltaDocument {
        world: "lane".into(),
        base_digest: "a".repeat(64),
        revision: 1,
        tick: 27,
        period: 0.05,
        cells: vec![DeltaCell {
            cell: [-1, 1, 0],
            value: Default::default(),
        }],
        interactions: vec![DeltaInteraction {
            id: "lever".into(),
            revision: 1,
            active: true,
            blocked: false,
            value: 0.5,
        }],
        removed: vec![],
        entities: vec![],
        sequences: vec![],
        windows: vec![],
    };
    let bytes = full.serialize().unwrap();
    let cut = full.voxel_projection().unwrap();
    assert_eq!(
        sha256_hex(&cut),
        "556c8074c72bfefe166000119a0abdce23e13228d933fef122f86fc3620979dc"
    );
    assert_eq!(
        full.clone().with_voxel_cut(&bytes).unwrap_err(),
        DeltaError::ApplicationContent
    );
    assert_eq!(
        full.with_voxel_cut(&cut).unwrap().serialize().unwrap(),
        bytes
    );
    let case = &vectors["residency"];
    let file = serde_json::json!({ "path": "p", "bytes": 1, "sha256": format!("sha256:{}",sha256_hex(b"x")) });
    let layer = serde_json::json!({ "wet": true, "snow": true, "triplanar": false,
        "variation": "none", "family":{"id":"glaze","f0":0.04,"clearcoat":0,"clearcoatRoughness":0,"microRoughnessAmp":0,"foliage":false,"weatheringClass":"none","response":[0,0,0,0]}, "borderLayer": -1, "connectClass": 0,
        "reliefSteps": 0, "reliefFadeStartM": 0, "reliefFadeEndM": 0, "patchScaleM": 0, "fillThreshold": 0, "wetDarkening": 0, "wetRoughnessFloor": 0, "wallCoating": 0, "porosity": 0, "reliefDepthM": 0 });
    let hash = sha256_hex(b"x");
    let slot = serde_json::json!({"files":[{"bytes":1,"path":format!("textures/{hash}.ktx2"),"sha256":format!("sha256:{hash}")}],"bytes":1});
    let array = serde_json::json!({ "tilePx": 4, "uvScale": 1, "base": slot, "mr": slot,
        "normal": slot, "layers": [layer] });
    let mut header = serde_json::json!({ "format": REGIONAL_INDEX_FORMAT, "revision": "r",
        "seed": 1, "blockMeters": 1, "floorTick": 0, "scene": file, "archetypes": [],
        "bounds": { "minTx": 0, "minTz": 0, "maxTx": 4, "maxTz": 2 }, "flights": [],
        "arrays": { "terrain": array } });
    let shared = case["header"].as_object().unwrap().clone();
    header.as_object_mut().unwrap().extend(shared);
    block_loaders_agree(&header);
    let none = serde_json::json!({ "first": 0, "count": 0 });
    let mut tiles = case["tiles"].as_array().unwrap().clone();
    tiles.sort_by_key(|tile| tile["level"].as_u64());
    let mut lines = vec![header.to_string()];
    let section = serde_json::json!({"offset":0, "length":1,
        "sha256":format!("sha256:{}", sha256_hex(b"x"))});
    for tile in &mut tiles {
        let record = tile.as_object_mut().unwrap();
        record.remove("key");
        let rest = serde_json::json!({ "neighbours": 0, "minTick": 0, "maxTick": 1, "water": [],
            "triangles": 0, "placements": 0, "pack": file, "sections": {"mesh": section},
            "deckIndices":0,"closing": { "east": none, "west": none, "south": none, "north": none } });
        record.extend(rest.as_object().unwrap().clone());
        tile["pack"]["path"] = format!("p{}", lines.len()).into();
        lines.push(tile.to_string());
    }
    lines.push(serde_json::json!({ "tiles": tiles.len() }).to_string());
    let index = std::sync::Arc::new(read_regional_index(&lines.join("\n")).unwrap());
    let mut broken = lines.clone();
    broken.remove(1);
    let mut duplicate = lines.clone();
    let mut tile = tiles[1].clone();
    tile["x"] = 0.into();
    duplicate[2] = tile.to_string();
    let mut invalid = broken.clone();
    let mut bad_header = header.clone();
    bad_header["tileBlocks"] = 0.into();
    bad_header["format"] = "wrong".into();
    invalid[0] = bad_header.to_string();
    for (input, first) in [
        (invalid, "tileBlocks must span whole voxel bricks"),
        (duplicate, "holds tile 0/0/0 twice"),
        (broken, "misses 0/0/0 under 1/0/0"),
    ] {
        let error = read_regional_index(&input.join("\n")).unwrap_err();
        assert_eq!(error.to_string(), format!("regional index: {first}"));
    }
    let max = ashfox_spatial::REGIONAL_PACK_BYTES;
    for (bytes, offset, valid) in [
        (max, max - 1, true),
        (max + 1, max, false),
        (max, max, false),
    ] {
        let mut tile = tiles[0].clone();
        tile["pack"]["bytes"] = bytes.into();
        tile["sections"]["mesh"]["length"] = offset.into();
        tile["sections"]["ray"] = section.clone();
        tile["sections"]["ray"]["offset"] = offset.into();
        let mut input = lines.clone();
        input[1] = tile.to_string();
        let read = read_regional_index(&input.join("\n"));
        assert_eq!(read.is_ok(), valid, "{bytes} {offset}");
    }
    for (at, wrong) in [
        ("tilePx", "3"),
        ("layers/0/borderLayer", "1"),
        ("layers/0/family/f0", "1.1"),
        ("layers/0/family/response", "[0,0,0,-2]"),
        ("glowFrom", "0"),
        ("base/files/0/path", "\"../a\""),
    ] {
        let mut broken = header.clone();
        let (under, field) = at.rsplit_once('/').map_or(("", at), |(u, f)| (u, f));
        let under = format!("/arrays/terrain/{under}");
        let under = broken.pointer_mut(under.trim_end_matches('/')).unwrap();
        under[field] = serde_json::from_str(wrong).unwrap();
        let lines = [&[broken.to_string()], &lines[1..]].concat();
        assert!(read_regional_index(&lines.join("\n")).is_err(), "{at}");
    }
    let mut slots = b"\xabKTX 20\xbb\r\n\x1a\n".to_vec();
    slots.extend([0, 1, 4, 4, 0, 1, 1, 3, 0].map(u32::to_le_bytes).concat());
    assert!(index.header.arrays.terrain.check_file(&slots).is_ok());
    slots[40] = 2;
    let cut = index.header.arrays.terrain.check_file(&slots);
    assert!(cut.is_err(), "a mip chain cut short");
    for (key, member, first, valid) in [
        ("w", "w", 0, true),
        ("w", "e", 0, false),
        ("w", "w", 1, false),
    ] {
        let mut test = header.clone();
        test["archetypes"] = serde_json::json!([{"id":"lamp","pivot":[0,0],
          "files":[{"role":"exterior.glb","path":"lamp.glb","bytes":1,"sha256":"sha256:0"}],
          "bounds":{"min":[0,0,0],"max":[1,1,1]},
          "targets":[{"key":key,"role":"exterior","faces":[[0,0,first,3]],"exclude":[],"joints":[2]}],
          "lights":[{"id":member,"members":[{"id":member,"target":0}],"sourceKind":"poi",
            "appearance":{"id":"pendant","weight":1,"halo":true},"position":[0,0,0],"radius":1,"intensity":1,"color":"#ffffff"}]}]);
        let input = [&[test.to_string()], &lines[1..]].concat().join("\n");
        let result = read_regional_index(&input);
        assert_eq!(result.is_ok(), valid);
        if let Ok(index) = result {
            let original = &index.header.arrays.terrain.layers[0].family;
            for (active, weight) in [
                (false, 1.),
                (true, 4.),
                (false, f64::from_bits(1)),
                (true, f64::MAX),
            ] {
                let family = &mut test["arrays"]["terrain"]["layers"][0]["family"];
                family["f0"] = if active { 0.15 } else { 0.04 }.into();
                family["response"][3] = if active { 0.17 } else { 0.0 }.into();
                let lamp = &mut test["archetypes"][0]["lights"][0]["appearance"];
                lamp["weight"] = weight.into();
                lamp["halo"] = active.into();
                let pack =
                    read_regional_index(&[&[test.to_string()], &lines[1..]].concat().join("\n"))
                        .unwrap()
                        .header;
                let loaded = &pack.archetypes[0].lights[0].appearance;
                assert_eq!((loaded.weight, loaded.halo), (weight, active));
                assert_eq!(&pack.arrays.terrain.layers[0].family != original, active);
            }
            let target = &index.header.archetypes[0].targets[0];
            for (joint, children, channel, mesh, valid) in [
                (1, vec![1], 2, 0, true),
                (2, vec![], 2, 0, true),
                (1, vec![], 2, 0, false),
                (1, vec![1], 1, 0, false),
                (1, vec![1], 2, 1, false),
                (1, vec![1, 1], 2, 0, false),
                (3, vec![3], 2, 0, false),
            ] {
                let doc = serde_json::json!({"meshes":[{"primitives":[{"indices":0}]}],
                    "accessors":[{"count":3}], "nodes":[{"mesh":mesh,"skin":0},{},{"children":children}],
                    "skins":[{"joints":[joint]}],"animations":[{"channels":[{"target":{"node":channel,"path":"rotation"},"sampler":0}],"samplers":[{"input":0,"output":0}]}]});
                assert_eq!(target.check_geometry(&doc), valid, "{doc}");
            }
        }
    }
    let part = |role: &str| {
        serde_json::json!({"id":format!("{role}/0/0/0"),"min":[0,0,0],"max":[16,16,16],"layers":[],
        "file":{"path":format!("{role}.glb"),"bytes":1,"sha256":format!("sha256:{}","0".repeat(64))}})
    };
    let fragments = serde_json::json!({"exterior":[part("exterior")],"interior":[],"distant":[part("distant")]});
    for (shell, held) in [(false, true), (true, false)] {
        let inside = serde_json::json!({"shell":shell,"origin":[0,0,0],"rooms":[]});
        let mut furnished = header.clone();
        furnished["archetypes"] = serde_json::json!([{ "id": "house", "pivot": [0, 0],
            "bounds": { "min": [0, 0, 0], "max": [1, 1, 1] }, "files": [], "fragments":fragments,"interior": inside }]);
        let lines = [&[furnished.to_string()], &lines[1..]].concat();
        let read = read_regional_index(&lines.join("\n"));
        assert_eq!(read.is_ok(), held);
        if held {
            for bad in [
                serde_json::json!([part("exterior"), part("exterior")]),
                serde_json::json!([{ "min":[1,0,0], "max":[16,16,16], "id":"exterior/0/0/0",
                  "file":part("exterior")["file"], "layers":[] }]),
            ] {
                furnished["archetypes"][0]["fragments"]["exterior"] = bad;
                let input = [&[furnished.to_string()], &lines[1..]].concat().join("\n");
                assert!(read_regional_index(&input).is_err());
            }
        }
    }
    let base = serde_json::json!({"id":"hall","acousticSpace":"stone_hall","clear":[0,16,0,32,48,32],
        "slab":{"owner":"hall","box":[0,0,0,32,16,32]},"ceiling":[],"walls":[],"openings":[],
        "adjacent":["loft"],"occluders":[],"emitters":[]});
    let mut loft = base.clone();
    loft["id"] = "loft".into();
    loft["adjacent"] = serde_json::json!(["hall"]);
    loft["slab"] = serde_json::json!({"owner":"loft","box":[0,48,0,32,64,32]});
    loft["clear"] = serde_json::json!([0, 64, 0, 32, 96, 32]);
    for (peer, area, valid) in [
        ("loft", 0, true),
        ("loft", 256, true),
        ("loft", 512, false),
        ("lost", 256, false),
    ] {
        let mut hall = base.clone();
        hall["ceiling"] = serde_json::json!([loft["slab"]]);
        hall["walls"] =
            serde_json::json!([{"box":[0,16,0,32,48,1],"neighbor":"exterior","side":"north"}]);
        if area > 0 {
            hall["openings"] = serde_json::json!([{"id":"flight","kind":"stair","side":"up","outward":[0,1,0],
                "treads":[[0,48,0,16,52,16]],"recesses":[[0,52,0,16,64,16]],
                "rect":[0,48,0,32,64,16],"clearArea":area,"revealSplit":0.5,"transmits":true,"beyond":peer,"blockers":[[0,48,0,16,64,16]]}]);
        }
        let mut furnished = header.clone();
        furnished["archetypes"] = serde_json::json!([{"id":"house","pivot":[0,0],"files":[],
            "bounds":{"min":[0,0,0],"max":[2,6,2]},"fragments":fragments,"interior":{"shell":false,"origin":[-0.5,0,-0.5],"rooms":[hall,loft]}}]);
        let input = [&[furnished.to_string()], &lines[1..]].concat().join("\n");
        assert_eq!(read_regional_index(&input).is_ok(), valid, "{peer} {area}");
        if valid && area > 0 {
            let mut missing = furnished.clone();
            let house = &mut missing["archetypes"][0];
            house["targets"] = serde_json::json!([{"key":"wick","role":"exterior","fragment":"exterior/0/0/0","faces":[],"exclude":[],"joints":[]}]);
            house["interior"]["rooms"][0]["emitters"] =
                serde_json::json!([{"id":"wick","at":[16,32,16],"defaultOn":false}]);
            let input = [&[missing.to_string()], &lines[1..]].concat().join("\n");
            assert!(
                read_regional_index(&input).is_err_and(|e| e.to_string().contains("stale emitter"))
            );
            let house = &mut missing["archetypes"][0];
            let mut other = house["targets"][0].clone();
            other["key"] = "window".into();
            house["targets"].as_array_mut().unwrap().push(other);
            house["lights"] = serde_json::json!([{"id":"wick","room":"hall","sourceKind":"building",
                "members":[{"id":"wick","target":0}],"position":[0.5,2,0.5],"radius":1,
                "intensity":1,"color":"#ffffff","appearance":{"id":"lamp","weight":1,"halo":false}}]);
            let wick = &house["lights"][0];
            let mut group = wick.clone();
            let mut window = wick.clone();
            window["id"] = "window".into();
            window["members"] = serde_json::json!([{"id":"window","target":1}]);
            group["members"] = serde_json::json!([wick["members"][0], window["members"][0]]);
            for (switched, lights, valid) in [
                (true, serde_json::json!([wick]), true),
                (true, serde_json::json!([group]), false),
                (false, serde_json::json!([group]), true),
                (false, serde_json::json!([group, window]), false),
            ] {
                let mut test = missing.clone();
                let house = &mut test["archetypes"][0];
                house["lights"] = lights;
                if !switched {
                    house["interior"]["rooms"][0]["emitters"] = serde_json::json!([]);
                }
                let input = [&[test.to_string()], &lines[1..]].concat().join("\n");
                assert_eq!(read_regional_index(&input).is_ok(), valid);
            }
            for (path, key) in [
                ("0/openings/0", "treads"),
                ("0/openings/0", "recesses"),
                ("1/slab", "owner"),
                ("0/ceiling/0", "owner"),
                ("0/walls/0", "side"),
            ] {
                let at = format!("/archetypes/0/interior/rooms/{path}");
                let original = furnished.pointer(&at).unwrap();
                let mut missing = original.clone();
                missing.as_object_mut().unwrap().remove(key);
                let mut extra = original.clone();
                extra["extra"] = true.into();
                let mut short = original.clone();
                if path == "0/openings/0" {
                    short[key] = serde_json::json!([[0, 52, 0, 16, 52, 16]]);
                } else {
                    short["box"] = serde_json::json!([0]);
                }
                for wrong in [missing, extra, short, serde_json::Value::Null] {
                    let mut copy = furnished.clone();
                    *copy.pointer_mut(&at).unwrap() = wrong;
                    let input = [&[copy.to_string()], &lines[1..]].concat().join("\n");
                    assert!(read_regional_index(&input).is_err(), "{path}");
                }
            }
        }
    }
    let number = |name: &str| case["budget"][name].as_u64().unwrap();
    let budget = RegionalBudget {
        requests: number("requests") as usize,
        request_bytes: number("requestBytes"),
        uploads: number("uploads") as usize,
        upload_bytes: number("uploadBytes"),
        resident_bytes: number("residentBytes"),
    };
    // An interior takes its bytes of the same budget, up to the quarter left free.
    let mut stream = RegionalStream::new(index.clone(), budget);
    let room = budget.resident_bytes / 4 * 3;
    assert!(!stream.hold(room + 1) && stream.hold(room));
    assert_eq!(stream.stats().resident_bytes, room);
    stream.free(room);
    assert_eq!(stream.stats().resident_bytes, 0);
    let bytes = case["tileBytes"].as_u64().unwrap();
    let eye = [0, 1].map(|at| case["eye"][at].as_i64().unwrap());
    let reach = case["reach"].as_u64().unwrap() as u32;
    // A drain may accelerate entry, but never admits a tile larger than the transfer limit.
    let mut limited = RegionalStream::new(
        index.clone(),
        RegionalBudget {
            upload_bytes: bytes - 1,
            ..budget
        },
    );
    let now = std::time::Duration::ZERO;
    for ticket in limited.step(now, true, |_| bytes, |_| 0).request {
        limited.loaded(now, ticket, Ok(bytes));
    }
    assert!(limited.step(now, true, |_| bytes, |_| 0).upload.is_empty());
    assert!(limited.stats().budget_blocked);
    // The case ends every read before the next step. One read a step, a child of each root in
    // turn, holds parts of both sets unless the later ones give way. A child whose read fails
    // leaves its root in place.
    for (one_a_step, broken, rooms, rest) in [
        (false, false, false, false),
        (true, false, false, false),
        (false, true, false, false),
        (true, true, false, false),
        (false, false, true, false),
        (false, false, false, true),
    ] {
        let mut source = index.clone();
        let required = one_a_step && broken;
        if required {
            std::sync::Arc::make_mut(&mut source)
                .tiles
                .get_mut(&TileKey::new(1, 0, 0))
                .unwrap()
                .way_edge_error_blocks = -1;
        }
        let mut budget = budget;
        if !one_a_step && !broken && !rooms && !rest {
            budget.uploads = 2;
            budget.upload_bytes = bytes + bytes / 2;
        }
        let mut stream = RegionalStream::new(source, budget);
        let mut at = eye;
        let limit = budget.resident_bytes;
        let bytes = if rest {
            limit / tiles.len() as u64
        } else {
            bytes
        };
        if rest {
            assert!(stream.hold(bytes));
        }
        let mut reads: Vec<(TileKey, u64)> = Vec::new();
        let mut uploads = Vec::new();
        let mut evicted = None;
        for frame in 0..100 {
            if !rest {
                at[0] += 1;
            }
            stream.retarget(&[at], reach, |_| f64::INFINITY);
            let now = std::time::Duration::from_millis(frame);
            let step = stream.step(now, false, |_| bytes, |tile| f64::from(tile.z));
            assert!(step.upload.len() as u64 * bytes <= budget.upload_bytes);
            if rest && (20..=30).contains(&frame) {
                let s = stream.stats();
                assert!(
                    s.budget_blocked && !s.ready_for_view && !s.settled && step.release.is_empty()
                );
                assert!(step.request.is_empty() && step.upload.is_empty());
                let needed = limit + bytes;
                let tile = TileKey::new(0, 3, 1);
                let error = format!(
                    "Regional tile {tile:?} needs {needed} bytes resident, budget allows {limit} bytes"
                );
                assert_eq!(s.last_error, Some(error));
                if frame == 30 {
                    stream.free(bytes);
                }
            }
            if rest && frame == 59 {
                assert!(stream.stats().settled);
                at[0] += i64::from(reach) * 10;
            }
            if stream.shown().next().is_some() {
                assert!(!required, "a failed required child exposed its parent");
                for x in 0..2 {
                    let root = TileKey::new(1, x, 0);
                    let full = root.children(15).all(|k| stream.is_shown(k));
                    assert!(stream.is_shown(root) || full);
                }
            }
            if rooms {
                // One room before refinement and another after three children have uploaded.
                if frame == 0 || frame == 10 {
                    assert!(stream.hold(bytes));
                }
                if frame == 11 {
                    assert_eq!(step.release, [TileKey::new(0, 0, 1)]);
                }
                if (11..=20).contains(&frame) {
                    assert!(step.request.is_empty() && step.upload.is_empty());
                    assert_eq!(stream.stats().resident_bytes, room);
                    assert_eq!(stream.shown().count(), 2);
                }
                if frame == 20 {
                    stream.free(2 * bytes);
                }
            }
            reads.extend(step.request);
            for key in step.upload {
                if one_a_step && !broken && key == TileKey::new(1, 1, 0) {
                    // The second root still lacks its last layer.
                    let held = stream.step(now, false, |_| bytes, |tile| f64::from(tile.z));
                    assert!(held.show.is_empty());
                }
                stream.ready(key);
                uploads.push(format!("{}/{}/{}", key.level, key.x, key.z));
            }
            reads.sort_by_key(|(key, _)| (key.x % 2, key.z, key.x));
            let ended = if one_a_step { 1 } else { reads.len() };
            for read in reads.drain(..ended.min(reads.len())) {
                if rooms
                    && read.0 == TileKey::new(0, 0, 1)
                    && let Some(old) = evicted.replace(read)
                {
                    assert!(!stream.loaded(now, old, Ok(bytes)));
                }
                let failed = broken && (read.0.level, read.0.x, read.0.z) == (0, 0, 0);
                let result = (!failed).then_some(bytes).ok_or_else(String::new);
                stream.loaded(now, read, result);
            }
        }
        if required {
            assert!(stream.stats().failed > 0);
            continue;
        }
        if rest {
            assert!(stream.stats().settled && stream.shown().all(|k| k.level == 1));
            continue;
        }
        let finest = stream.shown().filter(|key| key.level == 0).count();
        assert_eq!(finest, 4);
        let root = stream.shown().any(|key| (key.level, key.x) == (1, 0));
        assert!(!broken || root, "the root of the broken child is gone");
        if !one_a_step && !broken {
            if rooms {
                assert_eq!(uploads.remove(4), "0/0/1");
            }
            assert_eq!(serde_json::json!(uploads), case["uploads"]);
        }
    }
    // The same index published, without the finest ground, so those tiles fail.
    let scene_json = r#"{"id":"published"}"#;
    let (dir, scene) = (Dir::default(), sha256_hex(scene_json.as_bytes()));
    let body = r#"{"boxes":[],"media":[],"solids":[],"ports":[],"sockets":[],"frames":{}}"#;
    let pack = format!("x{body}");
    let publish = |revision: &str, header: &serde_json::Value, lines: &[String]| {
        let mut header = header.clone();
        header["revision"] = revision.into();
        header["scene"] = serde_json::json!({ "path": "s", "bytes": scene_json.len(), "sha256": format!("sha256:{scene}") });
        let text = [&[header.to_string()], &lines[1..]].concat().join("\n");
        let name = sha256_hex(text.as_bytes());
        for (at, bytes) in [("index.jsonl", text.as_str()), ("s", scene_json)] {
            dir.insert_asset_text(Path::new(&format!("w/generations/{name}/{at}")), bytes);
        }
        for i in 1..lines.len() - 1 {
            dir.insert_asset_text(Path::new(&format!("w/generations/{name}/p{i}")), &pack);
        }
        let current = serde_json::json!({"generation":name,"pages":[{"kind":"metadata","offset":0,"length":text.len(),"sha256":format!("sha256:{name}")}]}).to_string();
        dir.insert_asset_text(Path::new("w/current.json"), &current);
        name
    };
    publish("first", &header, &lines);
    let mut a = App::new();
    let root = dir.clone();
    let source = move || Box::new(Delay(MemoryAssetReader { root: root.clone() })) as _;
    a.register_asset_source(AssetSourceId::Default, AssetSourceBuilder::new(source));
    a.add_plugins((MinimalPlugins, AssetPlugin::default(), AshfoxRegionalPlugin));
    a.init_resource::<Log>();
    a.add_observer(|_: On<AshfoxRegionalWorldReady>, mut log: ResMut<Log>| log.1 = true);
    a.add_observer(|e: On<AshfoxTileFailed>, mut l: ResMut<Log>| {
        if (e.key.x, e.key.z) == (-1, 0) {
            assert!(e.message.contains("retry placements is not the bytes"));
            assert!(!l.0.contains(&(-1, 0)), "retried rejected bytes");
        }
        l.0.push((e.key.x, e.key.z));
    });
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    let eye = a
        .world_mut()
        .spawn((Fo, CellLocalOffset(-bevy::math::DVec3::X)))
        .id();
    // Hold back refinement until collision has failed.
    let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
    config.reach = 0;
    use {bevy::time::TimeUpdateStrategy::ManualDuration, std::time::Duration};
    let tiny = Duration::from_nanos(1);
    config.timeout = tiny;
    config.budget.uploads = 0;
    let gaps = |a: &mut App, n| {
        a.insert_resource(ManualDuration(Duration::from_secs(1)));
        tick(a, n);
        a.insert_resource(ManualDuration(Duration::ZERO));
    };
    a.insert_resource(ManualDuration(Duration::ZERO));
    let key = AssetKey::new("w").unwrap();
    let mut world = RegionalRequest {
        placement: Default::default(),
        blocks: Default::default(),
        key: key.clone(),
        current: "w/current.json".into(),
        sha256: None,
    };
    a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
    let regional = rs::<AshfoxRegionalState>;
    let revision = |a: &App| regional(a).index().map(|i| i.header.revision.clone());
    let expect_failure = |a: &mut App, reason: &str| {
        until(a, &|a| regional(a).error().is_some());
        let error = regional(a).error().unwrap();
        assert!(error.contains(reason), "{error}");
        let stats = regional(a).stats().unwrap();
        assert!(stats.failed > 0 && !stats.ready_for_view);
        assert_eq!(stats.last_error.as_deref(), Some(error));
    };
    let index_ready = |a: &App| {
        matches!(
            rs::<Tr>(a).state(&key),
            Some(AshfoxAssetState::Ready { .. })
        )
    };
    // On the eighth drive the queued uploads win. Only the missing collision ring stalls.
    tick(&mut a, 1);
    gaps(&mut a, 1);
    until(&mut a, &index_ready);
    until(&mut a, &|a| regional(a).stats().unwrap().loading == 0);
    gaps(&mut a, 7);
    a.world_mut().resource_mut::<AshfoxRegionalConfig>().still = true;
    gaps(&mut a, 8);
    assert_eq!(regional(&a).stats().unwrap().ready, 2);
    assert_eq!(regional(&a).error(), None);
    gaps(&mut a, 1);
    expect_failure(&mut a, "collision: spawn deadline");
    let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
    config.still = false;
    config.budget.uploads = 2;
    a.world_mut().remove_resource::<AshfoxRegionalWorlds>();
    tick(&mut a, 1);
    a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
    a.world_mut()
        .entity_mut(eye)
        .insert(CellLocalOffset(bevy::math::DVec3::ZERO));
    expect_failure(&mut a, "spatial");
    assert!(
        !a.world()
            .contains_resource::<regional::spatial::SpatialWorld>()
    );
    assert!(rs::<Log>(&a).0.is_empty());
    a.world_mut().resource_mut::<AshfoxRegionalConfig>().reach = 6;
    until(&mut a, &|a| !rs::<Log>(a).0.is_empty());
    assert_eq!(regional(&a).shown_tiles().len(), 2);
    // Outside the bounds, refinement can fail before collision starts.
    a.world_mut()
        .entity_mut(eye)
        .insert(CellLocalOffset(-bevy::math::DVec3::X));
    // The original request has expired. A reload gets its own spawn interval.
    publish("second", &header, &lines);
    let server = rs::<AssetServer>(&a).clone();
    a.world_mut().resource_mut::<Tr>().reload(&server, &key);
    until(&mut a, &index_ready);
    gaps(&mut a, 1);
    until(&mut a, &|a| {
        assert_eq!(regional(a).shown_tiles().len(), 2, "a hole");
        revision(a).as_deref() == Some("second")
    });
    assert_eq!(regional(&a).error(), None);
    a.world_mut().resource_mut::<Log>().0.clear();
    until(&mut a, &|a| !rs::<Log>(a).0.is_empty());
    a.world_mut()
        .entity_mut(eye)
        .insert(CellLocalOffset(bevy::math::DVec3::ZERO));
    expect_failure(&mut a, "spatial");
    world.sha256 = Some(scene.clone());
    a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
    expect_failure(&mut a, "manifest");
    assert_eq!(revision(&a).as_deref(), Some("second"));
    let held = a.world_mut().query::<&AshfoxTile>().iter(a.world()).count();
    assert_eq!(held, 2);

    world.sha256 = None;
    a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
    // A single authored tile in either row puts all four edges and corners in the cut.
    a.world_mut().resource_mut::<AshfoxRegionalConfig>().reach =
        case["reach"].as_u64().unwrap() as u32;
    for (name, x, z, failed) in [
        ("north", 1, 0, 1),
        ("south", 2, 1, 1),
        ("bad", 2, 1, 2),
        ("live", 0, 0, 1),
    ] {
        header["bounds"] = serde_json::json!({"minTx":x,"minTz":z,"maxTx":x+1,"maxTz":z+1});
        assert!(!rs::<Log>(&a).1, "playable without collision");
        if name == "live" {
            let mut leaf = tiles[0].clone();
            leaf["pack"]["bytes"] = pack.len().into();
            leaf["sections"]["spatial"] = serde_json::json!({"offset":1,"length":body.len(),"sha256":format!("sha256:{}",sha256_hex(body.as_bytes()))});
            lines[1] = leaf.to_string();
        }
        if name == "bad" {
            let mut outside = tiles[0].clone();
            outside["sections"]["height"] = section.clone();
            outside["sections"]["height"]["offset"] = 1.into();
            outside["pack"]["bytes"] = 2.into();
            lines[1] = outside.to_string();
        }
        a.world_mut().resource_mut::<Log>().0.clear();
        publish(name, &header, &lines);
        a.world_mut().resource_mut::<Tr>().reload(&server, &key);
        until(&mut a, &index_ready);
        gaps(&mut a, 2);
        until(&mut a, &|a| {
            revision(a).as_deref() == Some(name)
                && regional(a)
                    .stats()
                    .is_some_and(|s| s.ready + s.failed == tiles.len())
        });
        tick(&mut a, 1);
        let state = regional(&a);
        assert_eq!(state.stats().unwrap().failed, failed, "{name}");
        assert_eq!(state.revision().unwrap().world, "published");
        assert!(rs::<Log>(&a).0.contains(&(x, z)));
        assert!(state.shown_tiles().contains(&TileKey::new(1, x / 2, 0)));
        assert_eq!(state.shown_tiles().len(), if failed == 1 { 5 } else { 2 });
        let ground = rs::<AshfoxRegionalGround>(&a);
        #[cfg(feature = "render")]
        assert!(ground.field(bevy::math::DVec3::ZERO, true, None).is_none());
        for tile in state.shown_tiles().into_iter().filter(|k| k.level == 0) {
            let [x, z] =
                [tile.x, tile.z].map(|i| f64::from(i) * f64::from(index.header.tile_blocks));
            assert_eq!(ground.height_at(x, z, None), None);
            assert_eq!(ground.walkable_at(x, z, None), None);
        }
        if name == "live" {
            until(&mut a, &|a| rs::<Log>(a).1);
            a.world_mut().remove_resource::<AshfoxRegionalWorlds>();
            tick(&mut a, 1);
            a.insert_resource(Log::default());
            a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
            until(&mut a, &index_ready);
            gaps(&mut a, 3);
            until(&mut a, &|a| rs::<Log>(a).1);
            type Worlds = AshfoxRegionalWorlds;
            let second = AssetKey::new("other").unwrap();
            let placement = GridPlacement {
                blocks: [-2, 1, 2],
                turns: 1,
            };
            let first = regional(&a).serial();
            let mut requests = rs::<Worlds>(&a).clone();
            for path in ["blocked", "missing", "next/w"] {
                assert!(requests.request(RegionalRequest {
                    key: second.clone(),
                    placement,
                    current: format!("{path}/current.json").into(),
                    ..world.clone()
                }));
                a.insert_resource(requests.clone());
                tick(&mut a, 1);
                if path == "blocked" {
                    requests.release(&second);
                    a.insert_resource(requests.clone());
                    tick(&mut a, 1);
                    assert!(regional(&a).get(&second).is_none());
                    continue;
                }
                until(&mut a, &|a| {
                    let active = regional(a);
                    assert_eq!(active.serial(), first);
                    assert!(!active.shown_tiles().is_empty());
                    let peer = active.get(&second).unwrap();
                    peer.ready() || (path == "missing" && peer.error().is_some())
                });
            }
            let peer = regional(&a).get(&second).unwrap();
            let meters = peer.index().unwrap().header.block_meters;
            let probe = bevy::math::DVec3::new(-1., 1., 2.) * meters;
            assert_eq!(peer.local(probe), Some(bevy::math::DVec3::Z * meters));
            assert_ne!(peer.serial(), first);
            assert!(!peer.shown_tiles().is_empty());
            for target in [&second, &key] {
                assert!(requests.select(target));
                a.insert_resource(requests.clone());
                tick(&mut a, 1);
                assert_eq!(regional(&a).key(), Some(target));
                assert_eq!(rs::<AshfoxRegionalGround>(&a).owner().unwrap().0, target);
                let spatial = rs::<regional::spatial::SpatialWorld>(&a);
                let local = regional(&a).local(probe).unwrap();
                assert_eq!(spatial.world_point(probe), local);
            }
            requests.release(&second);
            a.insert_resource(requests);
            tick(&mut a, 1);
            assert_eq!(regional(&a).serial(), first);
            publish("stalled", &header, &lines);
            let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
            config.budget.uploads = 0;
            for (path, timeout, reason) in [
                ("blocked/current.json", tiny, "regional index deadline"),
                (
                    "blocked/current.json",
                    Duration::ZERO,
                    "regional index deadline",
                ),
                ("missing/current.json", Duration::MAX, "Path not found"),
                ("w/current.json", tiny, "replacement spawn deadline"),
            ] {
                a.world_mut().resource_mut::<AshfoxRegionalConfig>().timeout = timeout;
                world.current = path.into();
                a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
                tick(&mut a, 1);
                if path == "w/current.json" {
                    until(&mut a, &index_ready);
                }
                a.insert_resource(ManualDuration(Duration::from_secs(1)));
                expect_failure(&mut a, reason);
                a.insert_resource(ManualDuration(Duration::ZERO));
                assert_eq!(revision(&a).as_deref(), Some("live"));
            }
            let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
            config.budget.uploads = 2;
            config.timeout = Duration::MAX;
            let mut spatial = a
                .world_mut()
                .resource_mut::<regional::spatial::SpatialWorld>();
            let coarse = spatial.request(TileKey::new(1, 0, 0));
            let leaf = spatial.request(TileKey::new(0, 0, 0));
            assert!(regional(&a).read_spatial_leaf(&coarse).is_none());
            let task = regional(&a).read_spatial_leaf(&leaf).unwrap();
            let loaded = bevy::tasks::block_on(task).unwrap();
            let mut spatial = a
                .world_mut()
                .resource_mut::<regional::spatial::SpatialWorld>();
            assert!(spatial.cancel(&coarse));
            assert!(spatial.publish(loaded));
            a.world_mut().resource_mut::<AshfoxRegionalConfig>().still = true;
        }
    }

    {
        let pins = regional(&a).pin_set().unwrap();
        assert_eq!(pins.keep_loaded(&[[0, 0]]), PinStatus::Ready);
        a.world_mut().entity_mut(eye).remove::<Fo>();
        tick(&mut a, 1);
        assert_eq!(pins.status(), PinStatus::Ready);
        assert!(regional(&a).shown_tiles().is_empty());
        a.world_mut().remove_resource::<AshfoxRegionalWorlds>();
        tick(&mut a, 1);
        assert_eq!(pins.keep_loaded(&[[0, 0]]), PinStatus::Unavailable);
        // Two independent leaves fit the pin plan. The old decoded body stays pinned
        // while a replacement reserves a pack prefix or admits the decoded terrain.
        let expanded = body.replace(r#""boxes":[]"#, r#""boxes":[["terrain",0,0,0,0,1,1,1]]"#);
        let limit =
            ashfox_voxel_core::PinPlan::charge((body.len() + expanded.len()) as u64, 0, 0) as usize;
        let mut bounds = header.clone();
        bounds["bounds"]["maxTx"] = 4.into();
        let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
        let previous = std::mem::replace(&mut config.budget.resident_bytes, limit as u64);
        for (name, offset, status) in [
            ("reserve", limit - 2 * expanded.len(), PinStatus::OverBudget),
            ("actual", 1, PinStatus::OverBudget),
            ("Capacity", 1, PinStatus::Unavailable),
        ] {
            let mut candidate = tiles[3].clone();
            let bytes = format!("{}{}", "x".repeat(offset), expanded);
            candidate["pack"] = serde_json::json!({"path":name,"bytes":bytes.len(),"sha256":format!("sha256:{}",sha256_hex(bytes.as_bytes()))});
            candidate["sections"]["mesh"]["length"] = offset.into();
            candidate["sections"]["spatial"] = serde_json::json!({"offset":offset,"length":expanded.len(),"sha256":format!("sha256:{}",sha256_hex(expanded.as_bytes()))});
            let mut records = lines.clone();
            records[4] = candidate.to_string();
            let generation = publish(name, &bounds, &records);
            if status == PinStatus::OverBudget {
                dir.insert_asset_text(
                    Path::new(&format!("w/generations/{generation}/{name}")),
                    &bytes,
                );
            }
            a.insert_resource(AshfoxRegionalWorlds::new(world.clone()));
            until(&mut a, &|a| revision(a).as_deref() == Some(name));
            let old = regional(&a).pin_set().unwrap();
            let changed = regional(&a).pin_set().unwrap();
            assert_eq!(old.keep_loaded(&[[0, 0]]), PinStatus::Requested);
            until(&mut a, &|_| old.status() == PinStatus::Ready);
            assert_eq!(changed.keep_loaded(&[[0, 0]]), PinStatus::Ready);
            let spatial = rs::<regional::spatial::SpatialWorld>;
            let epoch = spatial(&a).epoch();
            assert_eq!(changed.keep_loaded(&[[3, 0]]), PinStatus::Requested);
            until(&mut a, &|_| changed.status() != PinStatus::Requested);
            assert_eq!(changed.status(), status, "{name}");
            assert_eq!(old.status(), PinStatus::Ready);
            assert_eq!(spatial(&a).epoch(), epoch);
            let why = regional(&a).stats().unwrap().last_error.unwrap();
            let id = regional(&a).revision().unwrap().generation;
            assert!(why.contains(&format!("generation {id} revision")), "{why}");
            if status == PinStatus::Unavailable {
                assert!(why.contains(name), "{why}");
            } else {
                assert!(why.contains("budget exhausted"), "{why}");
                changed.release();
                old.release();
                tick(&mut a, 2);
                let retry = regional(&a).pin_set().unwrap();
                assert_eq!(retry.keep_loaded(&[[3, 0]]), PinStatus::Requested);
                until(&mut a, &|_| retry.status() == PinStatus::Ready);
            }
            a.world_mut().remove_resource::<AshfoxRegionalWorlds>();
            tick(&mut a, 1);
        }
        a.world_mut()
            .resource_mut::<AshfoxRegionalConfig>()
            .budget
            .resident_bytes = previous;
        a.world_mut().entity_mut(eye).insert(Fo);
        a.insert_resource(AshfoxRegionalWorlds::new(world));
        // Extend the fixture west. With one read in flight, failures expose request order.
        header["blockMeters"] = 0.5.into();
        header["rootLevel"] = 2.into();
        header["roots"] = serde_json::json!([[-1, 0], [0, 0]]);
        header["bounds"] = serde_json::json!({"minTx":0,"minTz":0,"maxTx":4,"maxTz":2});
        lines.pop();
        tiles[0]["minTick"] = 20.into();
        tiles[0]["maxTick"] = 21.into();
        let live: serde_json::Value = serde_json::from_str(&lines[1]).unwrap();
        let ground = tiles.iter().take_while(|t| t["level"] == 0);
        for (line, mut tile) in lines[1..].iter_mut().zip(ground.cloned()) {
            tile["pack"]["bytes"] = live["pack"]["bytes"].clone();
            tile["sections"] = live["sections"].clone();
            *line = tile.to_string();
        }
        let leaves = [(-2, 0), (-1, 0), (-2, 1), (-1, 1), (0, 1), (1, 1)];
        for (x, z) in leaves {
            let mut leaf = tiles[1].clone();
            leaf["level"] = 1.into();
            leaf["x"] = x.into();
            leaf["z"] = z.into();
            leaf["pack"]["path"] = format!("p{}", lines.len()).into();
            if (x, z) == (-1, 0) {
                dir.insert_asset_text(Path::new("wrong"), "x[}");
                dir.insert_asset_text(Path::new("correct"), "x[]");
                let digest = format!("sha256:{}", sha256_hex(b"[]"));
                leaf["pack"] = serde_json::json!({"path":"retry","bytes":3,"sha256":format!("sha256:{}",sha256_hex(b"x[]"))});
                leaf["sections"]["placements"] =
                    serde_json::json!({"offset":1,"length":2,"sha256":digest});
            }
            lines.push(leaf.to_string());
        }
        for x in [-1, 0] {
            let mut root = tiles.last().unwrap().clone();
            root["pack"]["path"] = format!("p{}", lines.len()).into();
            root["level"] = 2.into();
            root["x"] = x.into();
            lines.push(root.to_string());
        }
        lines.push(serde_json::json!({"tiles":lines.len()-1}).to_string());
        let mut config = a.world_mut().resource_mut::<AshfoxRegionalConfig>();
        config.still = false;
        config.budget.requests = 1;
        config.reach = 1;
        #[cfg(feature = "render")]
        let lens = bevy::camera::PerspectiveProjection {
            far: 18.,
            ..Default::default()
        };
        a.world_mut().entity_mut(eye).insert((
            #[cfg(feature = "render")]
            bevy::camera::Projection::Perspective(lens),
            CellLocalOffset(bevy::math::DVec3::new(2.5, 0., 31.)),
        ));
        a.insert_resource(Log::default());
        publish("rank", &header, &lines);
        a.world_mut().resource_mut::<Tr>().reload(&server, &key);
        until(&mut a, &|a| {
            revision(a).as_deref() == Some("rank")
                && regional(a).shown_tiles().len() == 5
                && rs::<Log>(a).1
        });
        a.world_mut().resource_mut::<Log>().0.clear();
        a.world_mut().resource_mut::<AshfoxRegionalConfig>().reach = 6;
        until(&mut a, &|a| rs::<Log>(a).0.len() >= 3);
        // Looking down -Z from (5,0,62) blocks: visible west box (centre behind),
        // visible high ground, then the nearer box wholly behind the eye.
        #[cfg(feature = "render")]
        assert_eq!(rs::<Log>(&a).0, [(-1, 0), (0, 0), (0, 1)]);
        let child = TileKey::new(1, -1, 0);
        assert!(regional(&a).shown_tiles().contains(&child.parent()));
        assert_eq!(READS.load(Relaxed), 1);
        std::thread::sleep(std::time::Duration::from_secs(1));
        until(&mut a, &|a| regional(a).shown_tiles().contains(&child));
        assert_eq!(READS.load(Relaxed), 2);
    }
    header["tileBlocks"] = 8.into();
    header["blockMeters"] = 8.into();
    publish("partial", &header, &lines);
    a.world_mut().resource_mut::<Tr>().reload(&server, &key);
    until(&mut a, &|a| {
        regional(a)
            .error()
            .is_some_and(|e| e.contains("tileBlocks"))
    });
}

#[cfg(feature = "render")]
fn render_world(a: &mut App) -> bevy::prelude::Entity {
    use ashfox_bevy_look::{AshfoxLookPlugin, render::AshfoxLookCamera};
    use bevy::prelude::*;

    let assets = AssetPlugin {
        file_path: std::env::var("ASHFOX_REAL_EXPORT_DIR").unwrap(),
        ..default()
    };
    let plugins = DefaultPlugins.set(assets);
    a.add_plugins((plugins, AshfoxLookPlugin::new(), AshfoxRegionalPlugin));
    a.finish();
    a.cleanup();
    let key = rs::<AshfoxRegionalLook>(a).key.clone();
    let camera = AshfoxLookCamera { key: key.clone() };
    let eye = a.world_mut().spawn((Fo, camera, Transform::default())).id();
    a.world_mut().resource_mut::<NextState<_>>().set(Ph::Active);
    a.insert_resource(AshfoxRegionalWorlds::new(RegionalRequest {
        placement: Default::default(),
        blocks: Default::default(),
        key,
        current: "current.json".into(),
        sha256: None,
    }));
    let step = std::time::Duration::from_millis(50);
    a.insert_resource(bevy::time::TimeUpdateStrategy::ManualDuration(step));
    eye
}

#[cfg(feature = "render")]
#[test]
#[ignore = "requires a GPU and ASHFOX_REAL_EXPORT_DIR with the fantasy_harbor regional export"]
fn harbor_cover() {
    use ashfox_bevy_foundation::regional::TileKey;
    use bevy::{asset::io::file::FileAssetReader, camera::RenderTarget, prelude::*};
    let mut a = App::new();
    let dir = std::env::var("ASHFOX_REAL_EXPORT_DIR").unwrap();
    let source = move || Box::new(Delay(FileAssetReader::new(&dir))) as _;
    a.register_asset_source(AssetSourceId::Default, AssetSourceBuilder::new(source));
    let eye = render_world(&mut a);
    let size = UVec2::new(320, 200);
    let target = RenderTarget::None { size };
    a.world_mut()
        .entity_mut(eye)
        .insert((Camera3d::default(), target));
    let state = rs::<AshfoxRegionalState>;
    let move_to = |a: &mut App, at: Vec3, dir: Vec3| {
        let pose = Transform::from_translation(at).looking_to(dir, Vec3::Y);
        let pos = (GridCell::default(), CellLocalOffset(at.as_dvec3()));
        a.world_mut().entity_mut(eye).insert((pos, pose));
    };
    let dock = Vec3::new(18., 10., 80.);
    let ready = |a: &App| state(a).stats().is_some_and(|s| s.ready_for_view);
    let budget = rs::<AshfoxRegionalConfig>(&a).budget;
    let paced = |a: &App| {
        let s = state(a).stats().unwrap();
        assert!(s.uploads <= budget.uploads, "unexpected burst: {s:?}");
        s.ready_for_view
    };
    // Jump away from a held entry sibling before the first atomic swap.
    move_to(&mut a, dock, Vec3::NEG_Z);
    until(&mut a, &|_| BLOCKED.load(Relaxed) > 0);
    assert!(!ready(&a) && state(&a).shown_tiles().is_empty());
    type Water = MeshMaterial3d<ashfox_bevy_look::AshfoxWaterMaterial>;
    let mut water = a.world_mut().query_filtered::<&Visibility, With<Water>>();
    assert!(water.iter(a.world()).all(|v| *v == Visibility::Hidden));
    move_to(&mut a, dock, Vec3::Z);
    until(&mut a, &paced);
    assert!(water.iter(a.world()).any(|v| *v != Visibility::Hidden));
    let world = a
        .world_mut()
        .remove_resource::<AshfoxRegionalWorlds>()
        .unwrap();
    tick(&mut a, 1);
    assert!(state(&a).stats().is_none());
    assert!(water.iter(a.world()).next().is_none());
    a.insert_resource(world);
    until(&mut a, &ready);
    for (i, at, dir, x, z) in [
        (1, dock, Vec3::NEG_Z, 0, -2),
        (2, Vec3::new(300., 10., 15.), Vec3::NEG_X, -2, 0),
    ] {
        move_to(&mut a, at, dir);
        let key = TileKey::new(1, x, z);
        until(&mut a, &|a| {
            let shown = state(a).shown_tiles();
            assert!(!paced(a) && !shown.contains(&key));
            shown.iter().any(|k| k.parent() == key.parent())
        });
        STEP.store(i, Relaxed);
        until(&mut a, &paced);
        assert!(state(&a).shown_tiles().contains(&key));
        assert!(state(&a).stats().unwrap().loading > 0);
    }
    STEP.store(3, Relaxed);
    let near = Vec3::new(-33., 10., -42.);
    for (at, reads) in [(near, 1), (dock, 1), (near, 2)] {
        move_to(&mut a, at, Vec3::NEG_X);
        tick(&mut a, 2);
        until(&mut a, &|a| {
            let s = state(a).stats().unwrap();
            s.failed > 0 || s.settled
        });
        let failed = state(&a).stats().unwrap().failed;
        assert_eq!(failed, usize::from(at == near && reads == 1));
        assert_eq!(SHELL.load(Relaxed), reads);
    }
    let index = state(&a).index().unwrap();
    let parts = index.header.archetypes[28].fragments.as_ref().unwrap();
    let outside = parts.exterior[0].file.bytes;
    let inside = parts.interior[0].file.bytes;
    assert!(state(&a).stats().unwrap().resident_bytes >= outside + inside);
    let mut bank = RegionalStream::new(index.clone(), budget);
    assert!(bank.hold(outside) && bank.hold(inside));
    assert_eq!(bank.stats().resident_bytes, outside + inside);
    bank.free(outside);
    bank.free(inside);
    assert_eq!(bank.stats().resident_bytes, 0);
    let base = state(&a).revision().unwrap().clone();
    let mut registry = a.world_mut().resource_mut::<AshfoxRegionalWorlds>();
    registry.reload("next/current.json".into());
    until(&mut a, &|a| {
        paced(a);
        state(a).error().is_some()
    });
    assert_eq!(state(&a).revision(), Some(&base));
    assert!(state(&a).error().unwrap().contains("interior"));
    move_to(&mut a, Vec3::new(-40.5, 9.2, -42.), Vec3::Z);
    tick(&mut a, 3);
    assert!(!ready(&a));
}

#[cfg(feature = "render")]
#[test]
#[ignore = "requires a GPU and ASHFOX_REAL_EXPORT_DIR with two scale clips, one clustered clip and one static prop near the origin"]
fn outdoor_placements_play_once() {
    use bevy::{animation::AnimatedBy, prelude::*};
    let mut a = App::new();
    render_world(&mut a);
    until(&mut a, &|a| {
        let state = rs::<AshfoxRegionalState>(a);
        let tiles = state.index().map(|i| i.tiles.len());
        state.stats().is_some_and(|s| Some(s.ready) == tiles)
    });
    tick(&mut a, 2);
    let poses = |a: &mut App| {
        let mut players = a.world_mut().query::<(Entity, &AnimationPlayer)>();
        let mut joints = a.world_mut().query::<(&AnimatedBy, &Transform)>();
        let mut poses = std::collections::HashMap::new();
        for (id, player) in players.iter(a.world()) {
            for _ in player.playing_animations() {
                assert!(poses.insert(id, Vec::new()).is_none());
            }
        }
        for (by, t) in joints.iter(a.world()) {
            if let Some(pose) = poses.get_mut(&by.0) {
                pose.push(*t);
            }
        }
        assert_eq!(poses.len(), 3);
        poses
    };
    let before = poses(&mut a);
    tick(&mut a, 3);
    for (id, pose) in poses(&mut a) {
        assert_ne!(pose, before[&id]);
    }
}

/// Eager open, the Bevy loader and a direct host bind one manifest alike.
fn block_loaders_agree(shared: &serde_json::Value) {
    use ashfox_spatial::{RangeSource, RegionalError, RegionalHeader, open};
    use bevy::asset::LoadState;
    struct Files(Dir);
    impl Files {
        fn get(&self, path: &str) -> Option<Vec<u8>> {
            let data = self.0.get_asset(Path::new(&format!("w/{path}")));
            data.map(|data| data.value().to_vec())
        }
    }
    impl RangeSource for Files {
        fn read(&mut self, path: &str, offset: u64, out: &mut [u8]) -> std::io::Result<u64> {
            let data = self.get(path).ok_or(std::io::ErrorKind::NotFound)?;
            out.copy_from_slice(&data[offset as usize..][..out.len()]);
            Ok(data.len() as u64)
        }
    }
    let hashed = |data: &[u8]| format!("sha256:{}", sha256_hex(data));
    // A GLB of one JSON chunk with the light hook of a switch that starts off.
    let glb = b"glTF\x02\0\0\0\x78\0\0\0\x64\0\0\0JSON{\"extras\":{\"ashfox\":{\"hooks\":{\"anchors\":[{\"capability\":{\"kind\":\"ownership\",\"initial\":false}}]}}}}   ";
    let mut other = glb.to_vec();
    other[119] = b'\t';
    // An ordinary block and a switch whose model is a file of its own.
    let pack = r#"{"format":"ashfox-game-assets","version":1,"assets":[
{"id":"stone","kind":"model","files":[{"path":"stone.glb","sha256":"HASH","byteLength":120}],"model":"stone.glb","coordinateSystem":"gltf2","unitsPerMeter":1,"clips":[],"requiredExtensions":[],"colliders":{"profile":"block","aabb":{"min":[0,0,0],"max":[1,1,1]},"colliders":[]},"block":{"mask":1,"frames":[],"meshes":[[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]],"boxes":[[0,0,0,16,16,16]],"runs":[[0,0,0,3,0]],"cues":[]}},
{"id":"lamp","kind":"model","files":[{"path":"lamp.glb","sha256":"HASH","byteLength":120}],"model":"lamp.glb","coordinateSystem":"gltf2","unitsPerMeter":1,"clips":[],"requiredExtensions":[],"colliders":{"profile":"block","aabb":{"min":[0,0,0],"max":[1,1,1]},"colliders":[]},"block":{"mask":3,"frames":[],"meshes":[[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]],"boxes":[[0,0,0,16,16,16],[0,0,0,16,16,16]],"runs":[[0,0,0,3,0]],"cues":[]},"states":{"initial":0,"parts":[],"transitions":[],"poses":[{"name":"off","code":0,"values":[]},{"name":"on","code":1,"values":[]}]}}]}"#
        .replace("HASH", &sha256_hex(glb));
    let escaping = pack.replace("\"lamp.glb\"", "\"../lamp.glb\"");
    for (manifest, lamp, reason) in [
        (pack.as_str(), Some(&glb[..]), ""),
        ("{", Some(&glb[..]), "EOF while parsing"),
        (&pack, None, "unavailable"),
        (&pack, Some(&other), "model integrity"),
        (&escaping, Some(&glb[..]), "leaves its generation"),
    ] {
        let listed = |path: &str, data: &[u8]| serde_json::json!({"role":path,"path":path,"bytes":data.len(),"sha256":hashed(data)});
        let at = ["lamp.glb", "../lamp.glb"][usize::from(manifest == escaping)];
        let files = [
            listed("game-assets/manifest.json", manifest.as_bytes()),
            listed("game-assets/stone.glb", glb),
            listed(&format!("game-assets/{at}"), glb),
        ];
        let mut header = shared.clone();
        header["roots"] = serde_json::json!([]);
        header["bounds"] = serde_json::json!({"minTx":0,"minTz":0,"maxTx":1,"maxTz":1});
        header["archetypes"] = serde_json::json!([{"id":"kit","pivot":[0,0],"bounds":{"min":[0,0,0],"max":[1,1,1]},"files":files}]);
        header["scene"] =
            serde_json::json!({"path":"s","bytes":10,"sha256":hashed(br#"{"id":"w"}"#)});
        let slot = &mut header["arrays"]["terrain"];
        for name in ["base", "mr", "normal"] {
            slot[name]["files"][0]["path"] = format!("textures/{}.ktx2", sha256_hex(b"x")).into();
        }
        let text = format!("{header}\n{{\"tiles\":0}}");
        let name = sha256_hex(text.as_bytes());
        let current = serde_json::json!({"generation":name,"pages":[{"kind":"metadata","offset":0,"length":text.len(),"sha256":hashed(text.as_bytes())}]}).to_string();
        let dir = Dir::default();
        let put = |path: &str, data: &[u8]| {
            let path = format!("w/generations/{name}/{path}");
            dir.insert_asset(Path::new(&path), data.to_vec());
        };
        put("index.jsonl", text.as_bytes());
        put("s", br#"{"id":"w"}"#);
        put("game-assets/manifest.json", manifest.as_bytes());
        lamp.into_iter()
            .for_each(|data| put("game-assets/lamp.glb", data));
        dir.insert_asset_text(Path::new("w/current.json"), &current);

        let header: RegionalHeader = serde_json::from_value(header).unwrap();
        let mut reads = vec![];
        let direct = bevy::tasks::block_on(header.read_blocks(|file| {
            let data = Files(dir.clone()).get(&format!("generations/{name}/{}", file.path));
            reads.push(file.path.clone());
            std::future::ready(data.ok_or(RegionalError::Unavailable(file.path)))
        }));
        let mut files = Files(dir.clone());
        let eager = bevy::tasks::block_on(open(current.as_bytes(), &mut files, 1, u64::MAX));
        let eager = eager.err().unwrap().to_string();
        let mut a = App::new();
        let root = dir.clone();
        let source = move || Box::new(MemoryAssetReader { root: root.clone() }) as _;
        a.register_asset_source(AssetSourceId::Default, AssetSourceBuilder::new(source));
        a.add_plugins((MinimalPlugins, AssetPlugin::default(), AshfoxAssetsPlugin));
        let server = rs::<AssetServer>(&a).clone();
        let loaded = server.load::<AshfoxRegionalGeneration>("w/current.json");
        let done = || server.get_load_state(&loaded);
        until(&mut a, &|_| {
            matches!(done(), Some(LoadState::Loaded | LoadState::Failed(_)))
        });
        if reason.is_empty() {
            // No tile is published, so the eager open ends after its blocks are bound.
            assert!(eager.contains("incomplete spatial coverage"), "{eager}");
            let direct = direct.unwrap();
            assert!(direct.len() == 2 && direct.iter().all(|block| block.ready()));
            let worlds = a
                .world()
                .resource::<bevy::asset::Assets<AshfoxRegionalGeneration>>();
            let bevy = &worlds.get(&loaded).unwrap().pack.as_ref().unwrap().1;
            assert_eq!(format!("{direct:?}"), format!("{bevy:?}"));
            assert_eq!(reads, ["game-assets/manifest.json", "game-assets/lamp.glb"]);
            for (data, reason) in [
                (&manifest.as_bytes()[1..], "incorrect file length"),
                (
                    &manifest.replace("stone", "shale").into_bytes(),
                    "not the bytes",
                ),
            ] {
                let read = header.read_blocks(|_| std::future::ready(Ok(data.to_vec())));
                let error = bevy::tasks::block_on(read).unwrap_err().to_string();
                assert!(error.contains(reason), "{error}");
            }
        } else {
            let Some(LoadState::Failed(bevy)) = done() else {
                panic!("{reason}")
            };
            for error in [eager, direct.unwrap_err().to_string(), bevy.to_string()] {
                assert!(error.contains(reason), "{reason}: {error}");
            }
        }
    }
}
