//! Cross-language contract test for `ashfox_bevy_look::art_direction`.

use ashfox_bevy_foundation::AssetKey;
use ashfox_bevy_look::*;
use serde_json::json;
use std::process::Command;

const BAD: &str = r#""accent":0.1,"primary":0.7|"accent":0.7,"primary":0.1;"clearAirM":40|"clearAirM":-1;"mediaKind":"authored"|"mediaKind":"clear";"contact":{"maxDistanceM":80,"minScaleM":0.1,"minVisibility":0.35,"referenceScaleM":1},|;"band":"roofs",|"#;

#[test]
fn art_direction_wire_parity_physics_and_rejections() {
    let p = env!("CARGO_MANIFEST_DIR");
    let js = format!(
        "const root='{p}/../../../../../';require(root+'scripts/tests/tsRegister');const D=require(root+'packages/engine-core/tests/support/look').testArtDirection;process.stdout.write(require(root+'packages/library/sdk/spec/artDirection').serializeArtDirectionContract(D));"
    );
    let o = Command::new("node")
        .args(["--no-experimental-strip-types", "-e", &js])
        .output()
        .unwrap();
    let raw = String::from_utf8(o.stdout).unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let c = read_art_direction_contract(raw.as_bytes()).unwrap();
    let eq = |x: f64, y: f64| assert!((x - y).abs() < 1e-12, "{x} {y}");
    assert_eq!(serialize_art_direction_contract(&c).unwrap(), raw);
    assert!((srgb_byte_to_linear(128) - 0.215_860_5).abs() < 1e-7);
    let st = &c.palette[11];
    let dry =
        evaluate_surface_response(&c.moisture, st, 1., c.moisture.shelter_dry_cutoff).unwrap();
    let wet = evaluate_surface_response(&c.moisture, st, 1., 1.).unwrap();
    assert!(
        (dry.effective_wetness, dry.coat, dry.roughness) == (0., 0., st.roughness)
            && (wet.roughness - 0.2975).abs() < 1e-12
            && (wet.coat - c.moisture.wet_coat_max).abs() < 1e-12
    );
    wet.albedo_linear
        .iter()
        .zip([0.2436, 0.2436, 0.232])
        .for_each(|(g, w)| eq(*g, w));
    let (doc, k) = (
        serde_json::to_vec(&json!({ "artDirection": c })).unwrap(),
        AssetKey::new("w").unwrap(),
    );
    let plan = |b: &[u8]| {
        plan_world_look_from_json(k.clone(), b, None, EnvironmentEnergySource::default()).unwrap()
    };
    let parsed = LookManifestSection::from_world_json(&doc).unwrap();
    assert!(parsed.art_direction == Some(c) && plan(&doc) == plan(b"{}"));
    assert!(parsed.art_direction.as_ref().unwrap().palette[19].id == "terrain_snow");
    let mut near = json!({"artDirection":parsed.art_direction,"quality":{"name":"dusk","look":"high","post":"balanced","gi":"balanced","sampling":"high","bloom":{"onset":1,"knee":0.25,"energy":0},"policy":"warning","warnings":["clearAirM"]}});
    near["artDirection"]["atmosphere"]["clearAirM"] = json!(2);
    near["artDirection"]["palette"][3]["roughness"] = json!(0.15);
    let p = plan(&serde_json::to_vec(&near).unwrap());
    assert_eq!(
        (
            p.fog.clear_air_m,
            p.quality.bloom.energy,
            p.max_point_lights
        ),
        (2., 0., 24)
    );
    assert_eq!(p.quality.warnings, ["clearAirM"]);
    for r in BAD.split(';') {
        let (f, t) = r.split_once('|').unwrap();
        let bad = raw.replacen(f, t, 1);
        let bad_doc = format!(r#"{{"artDirection":{bad}}}"#);
        let err = read_art_direction_contract(bad.as_bytes()).is_err();
        let m_err = LookManifestSection::from_world_json(bad_doc.as_bytes()).is_err();
        assert!(err && m_err, "{f}");
    }
}
