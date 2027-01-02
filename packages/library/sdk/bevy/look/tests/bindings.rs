//! Headless contracts and offscreen rendering for `ashfox-bevy-look`.

use LookDiagnostic::{MissingAtmosphereFallback as Missing, UnsupportedField as Unsup};

use ashfox_bevy_foundation::AssetKey;
use ashfox_bevy_look::*;
use bevy::math::DVec3;
use serde_json::Value;
use std::{fs::read, path::Path};

const ATMO: &str = r##"{"atmosphere":{"planet":{"radiusKm":6360,"atmosphereRadiusKm":6420,"rayleighPerKm":[0.005802,0.013558,0.0331],"rayleighHeightKm":8,"mieScatteringPerKm":0.003996,"mieExtinctionPerKm":0.0044,"mieHeightKm":1.2,"ozoneAbsorptionPerKm":[0.00065,0.001881,8.5e-05],"ozonePeakKm":25,"ozoneHalfWidthKm":15,"sunRgb":[1.118,0.985,0.799],"skyRgb":[0.7333,1.0104,1.6819],"moonRgb":[0.76,0.84,1],"nightZenith":[0.015,0.024,0.052],"nightHorizon":[0.032,0.048,0.088],"moonElevationDeg":24,"twilightDeg":6,"stormAttenuation":0.9,"sunRadiusRad":0.004654211,"refractionRad":0.009948377},"preset":"clear_day","sunElevationDeg":52,"sunAzimuthDeg":210,"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"fogColor":"#d8e2ec","fogDensity":0.0024,"fogHeightFalloff":0.01,"clouds":{"altitude":220,"coverage":0.32,"density":1,"contrast":1},"valleyMist":{"altitude":20,"density":0.2},"weather":{"rain":0,"wetness":0,"puddleLevel":0,"rippleRate":0},"alpenglow":0.04,"mieHalo":0.36,"exposureEv":0.5,"grade":{"saturation":1.05},"blockLightRgb":[255,194,122],"nightEmissiveGain":1.0},"worldState":{"defaultStage":"noon","timeStages":[{"stage":"dawn","sunElevationDeg":8,"fogDensity":0.004,"durationS":1,"interpolation":"linear","emission":0.2,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":1800,"moonLux":0,"skyCdM2":180,"ev100":9,"minEv100":4,"maxEv100":12},"sunAzimuthDeg":210,"fogColor":"#d8e2ec","skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"noon","sunElevationDeg":52,"durationS":1,"interpolation":"linear","emission":0,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":100000,"moonLux":0,"skyCdM2":3800,"ev100":14,"minEv100":8,"maxEv100":16},"sunAzimuthDeg":210,"fogColor":"#d8e2ec","fogDensity":0.0024,"skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"golden_hour","sunElevationDeg":12,"durationS":1,"interpolation":"linear","emission":0.25,"daylight":true,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":4200,"moonLux":0,"skyCdM2":360,"ev100":10,"minEv100":5,"maxEv100":13},"sunAzimuthDeg":210,"fogColor":"#d8e2ec","fogDensity":0.0024,"skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]},{"stage":"night","sunElevationDeg":-16,"fogDensity":0.005,"durationS":1,"interpolation":"linear","emission":1,"daylight":false,"weatherTint":[1,1,1],"particleTint":[1,1,1],"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"photometry":{"sunLux":0,"moonLux":0.25,"skyCdM2":0.003,"ev100":0.5,"minEv100":-1,"maxEv100":6},"sunAzimuthDeg":210,"fogColor":"#d8e2ec","skyColor":"#3560a3","horizonColor":"#d8e2ec","ambientRgb":[0.88,0.91,0.96]}]}}"##;
const BAD: &str = r#""radiusKm":6360|"radiusKm":6420;"mieExtinctionPerKm":0.0044|"mieExtinctionPerKm":0;"preset":"clear_day"|"preset":"clear_day","x":1;#d8e2ec|blue;"coverage":0.32|"coverage":1.5;0.0024|-0.01;"nightEmissiveGain":1.0|"nightEmissiveGain":-1;"rain":0|"rain":2;"defaultStage":"noon"|"defaultStage":"midnight";[125,128,120]|[300,0,0];"exposureEv":0.5|"exposureEv":200;"sunElevationDeg":52|"sunElevationDeg":"NaN";"saturation":1.05|"saturation":1.05,"warmRgb":[255,255,255];"saturation":1.05|"saturation":1.05,"coolRgb":[255,255,255];"saturation":1.05|"contrast":0.49;"saturation":1.05|"contrast":2.01;{"atmosphere"|{"water":[{"extinctionPerMeter":[0,0,0],"shoreExtinctionPerMeter":[0,0,0],"scatterAlbedo":[-1,0,0]}],"atmosphere""#;
const ZERO: &str = r#"[1.0,1.01,1.04]|[0,0,0];0.0024|0;"exposureEv":0.5|"exposureEv":0;"nightEmissiveGain":1.0|"nightEmissiveGain":0"#;
const GR: &str = r#""saturation":1.05|"saturation":0.5,"shadowFade":0.65,"highlightFade":0.55"#;

fn k(s: &str) -> AssetKey {
    AssetKey::new(s).unwrap()
}
fn pr(id: &str, b: &[u8], s: Option<&str>) -> Result<AshfoxLookPlan, LookError> {
    plan_world_look_from_json(k(id), b, s, EnvironmentEnergySource::default())
}
fn sub(t: &str) -> String {
    t.split(';').fold(ATMO.to_owned(), |acc, p| {
        acc.replace(p.split_once('|').unwrap().0, p.split_once('|').unwrap().1)
    })
}

#[test]
fn plan_math_stages_zero_vs_missing_and_invalid() {
    let bad = br##"{"worldState":{"interiorLights":[{"id":"orphan","position":[0,1,0],
        "room":"hall","color":"#ffffff","intensity":1,"radius":4}]}}"##;
    let error = pr("w", bad, None).unwrap_err();
    assert!(error.to_string().contains("orphan"));
    let cube = |side: f64, intensity: f64, count| {
        let lamps: Vec<_> = (0..count).map(|i| serde_json::json!({
            "id":format!("lamp-{i}"),"position":[0,0,0],"room":"hall","color":if count == 2 && i == 1 { "#4060ff" } else { "#ffffff" },
            "intensity":intensity,"radius":4,"enclosure":{"min":[0,0,0],"max":[side,side,side]}
        })).collect();
        let mut scene: Value = serde_json::from_str(ATMO).unwrap();
        scene["worldState"]["interiorLights"] = lamps.into();
        pr("w", scene.to_string().as_bytes(), Some("noon"))
    };
    for side in [1e39, 1e20, 1e-25, 1e-20] {
        assert!(
            matches!(cube(side, 1., 1), Err(LookError::UnresolvedRoom(id)) if id == "lamp-0"),
            "{side}"
        );
    }
    for (count, metres, expected) in [(1, 2., 4.), (1, 4., 1.), (2, 2., 8.)] {
        let plan = cube(10., 16., count).unwrap();
        let lumens: f32 = plan
            .lights
            .iter()
            .map(|l| l.intensity_lumens * linear_rgb_to_luma(l.color_linear))
            .sum();
        assert!((lumens / (4. * std::f32::consts::PI * metres * metres) - expected).abs() < 1e-5);
    }
    // Positive subnormal area still meters darkness, but unit power overflows.
    assert!(cube(1e-20, 0., 1).is_ok());
    assert!(cube(2., 1e37, 1).is_ok());
    assert!(matches!(cube(2., 1e37, 3), Err(LookError::UnresolvedRoom(id)) if id == "lamp-1"));
    let sx = (sun_direction_from_angles(90.0, 0.0) - DVec3::X).length();
    let sy = (sun_direction_from_angles(0.0, 90.0) - DVec3::Y).length();
    let [l0, l1, l2] = [0, 128, 255].map(srgb_byte_to_linear);
    let vis = fog_visibility_distance_m(0.0024, 0.05).unwrap();
    assert!(sx < 1e-12 && sy < 1e-12 && l0.abs() < 1e-6 && (l2 - 1.0).abs() < 1e-6);
    assert!((0.2..0.23).contains(&l1) && fog_visibility_distance_m(0.0, 0.05).is_none());
    assert!((vis - (-0.05_f32.ln() / 0.0024)).abs() < 1e-3);
    let [d, n, g, t] = ["dawn", "noon", "golden_hour", "night"]
        .map(|s| pr("w", ATMO.as_bytes(), Some(s)).unwrap());
    assert_eq!(
        [
            n.sun.illuminance_lux,
            t.sun.illuminance_lux,
            n.exposure.ev100
        ],
        [100000., 0.25, 13.5]
    );
    assert!((n.sky.hemi_intensity - 3800. * std::f32::consts::PI).abs() < 0.01);
    let oblique = pr(
        "w",
        sub(r#""sunElevationDeg":52|"sunElevationDeg":30"#).as_bytes(),
        Some("noon"),
    )
    .unwrap();
    assert!(
        (oblique.sun.direction_to_sun.y * f64::from(oblique.sun.illuminance_lux) - 50000.).abs()
            < 1e-5
    );
    let vectors: Value =
        serde_json::from_str(include_str!("../../../spec/regionalVectors.json")).unwrap();
    for row in vectors["timeline"].as_array().unwrap() {
        let mut scene: Value = serde_json::from_str(ATMO).unwrap();
        let state = &mut scene["worldState"];
        state["defaultStage"] = "k0".into();
        state["timeStages"] = (0..row["count"].as_u64().unwrap())
            .map(|i| {
                let mut key = state["timeStages"][0].clone();
                key["stage"] = format!("k{i}").into();
                key["durationS"] = (i + 1).into();
                key
            })
            .collect();
        let cycle = LookManifestSection::from_world_json(scene.to_string().as_bytes()).unwrap();
        for pair in row["trace"].as_array().unwrap() {
            let key = cycle.sample_time("k0", pair[0].as_f64().unwrap()).unwrap();
            assert_eq!(key.stage, pair[1]);
        }
    }
    for (radius, atmosphere, peak, valid) in [
        (0.03125, 0.23124999, 0.1, false),
        (0.03125, 0.23125, 0.1, false),
        (0.03125, 0.23125002, 0.1, true),
        (0.01, 0.23, 0.21999998, true),
        (0.01, 0.23, 0.22, true),
        (0.01, 0.23, 0.22000002, false),
    ] {
        let mut scene: Value = serde_json::from_str(ATMO).unwrap();
        let planet = &mut scene["atmosphere"]["planet"];
        planet["radiusKm"] = radius.into();
        planet["ozonePeakKm"] = peak.into();
        planet["atmosphereRadiusKm"] = atmosphere.into();
        assert_eq!(pr("w", scene.to_string().as_bytes(), None).is_ok(), valid);
    }
    for field in ["sunRadiusRad", "refractionRad"] {
        let mut scene: Value = serde_json::from_str(ATMO).unwrap();
        for (angle, valid) in [("1.57079632", false), ("1.57079630", true)] {
            scene["atmosphere"]["planet"][field] = serde_json::from_str(angle).unwrap();
            let plan = pr("w", scene.to_string().as_bytes(), None);
            assert_eq!(plan.is_ok(), valid, "{field} = {angle}");
        }
    }
    let sweep = LookManifestSection::from_world_json(ATMO.as_bytes()).unwrap();
    let mid = plan_world_time(
        k("w"),
        &sweep,
        Some("golden_hour"),
        0.5,
        EnvironmentEnergySource::default(),
    )
    .unwrap();
    assert_eq!(mid.exposure.ev100, 4.75);
    assert!(mid.sun.illuminance_lux > 0. && mid.sun.illuminance_lux < t.sun.illuminance_lux);
    let [nl, gl, tl] = [&n, &g, &t].map(|p| p.sun.illuminance_lux);
    let [dg, gg, tg] = [&d, &g, &t].map(|p| p.emissive.stage_gain);
    assert!((n.sun.light_forward + n.sun.direction_to_sun).length() < 1e-12);
    assert!(nl > gl && gl > tl && tg > gg && gg > dg);
    assert!(tl > 0. && t.sky.hemi_intensity > 0.);
    assert!(t.sky.sun_dir[1] < 0. && t.sun.direction_to_sun.y > 0.);
    let mut scene: Value = serde_json::from_str(ATMO).unwrap();
    let stock: PlanetProfile =
        serde_json::from_value(scene["atmosphere"]["planet"].clone()).unwrap();
    assert_eq!(n.sky.planet, stock);
    scene["atmosphere"]["preset"] = "m.Amber".into();
    scene["atmosphere"]["planet"]["nightZenith"] = serde_json::json!([1, 0, 0]);
    scene["atmosphere"]["planet"]["nightHorizon"] = serde_json::json!([0, 1, 0]);
    let tinted = pr("w", scene.to_string().as_bytes(), Some("night")).unwrap();
    let custom: PlanetProfile =
        serde_json::from_value(scene["atmosphere"]["planet"].take()).unwrap();
    assert_eq!(tinted.sky.planet, custom);
    let horizon = SkyTable::new(&tinted.sky).scatter([1., 0., 0.]);
    let zenith = tinted.sky_reflection[1];
    assert!(horizon[1] > horizon[0] + horizon[2]);
    assert!(zenith[0] > zenith[1] + zenith[2]);
    assert!(tinted.sky.hemi_sky_linear[0] > tinted.sky.hemi_sky_linear[2]);
    let unlit = pr("w", sub(ZERO).as_bytes(), Some("night")).unwrap();
    assert!(unlit.sun.illuminance_lux == 0. && unlit.sky.hemi_intensity > 0.);
    assert!(n.emissive.stage_gain == 0.0 && n.tonemapping == TonemappingPlan::AgX);
    // The sky at 384 view and 48 sun samples: what the table and the reflected horizon both read.
    let (dir, fine) = ([0.0, 0.08, -1.0], [2.09590, 3.65071, 5.57466]);
    let both = [SkyTable::new(&n.sky).scatter(dir), n.sky_reflection[0]];
    assert!(
        (0..6).all(|i| (both[i / 3][i % 3] / (3800. * fine[i % 3]) - 1.0).abs() < 0.005),
        "{both:?}"
    );
    let dark = pr(
        "w",
        sub("[0.36,0.4,0.46]|[0,0,0]").as_bytes(),
        Some("night"),
    )
    .unwrap();
    assert!(dark.sky.hemi_intensity == 0. && dark.sun.illuminance_lux > 0.);
    assert_eq!(dark.sky_reflection, [[0.; 3]; 2]);
    assert!(t.sky_reflection.iter().flatten().all(|v| *v > 0.));
    let (dn, gp) = (
        GradePlan::default(),
        pr("w", sub(GR).as_bytes(), Some("noon")).unwrap().grade,
    );
    for (input, exp, gr) in [
        ([0.0_f32, 0.0, 0.0], [0.0_f32, 0.0, 0.0], dn),
        ([0.03, 0.03, 0.03], [0.032322, 0.032328, 0.032328], dn),
        ([0.18, 0.18, 0.18], [0.214467, 0.214533, 0.214537], dn),
        ([1.0, 1.0, 1.0], [0.589977, 0.590207, 0.590221], dn),
        ([4.0, 4.0, 4.0], [0.860622, 0.861003, 0.861027], dn),
        ([16.0, 16.0, 16.0], [0.994749, 0.995202, 0.995231], dn),
        ([4.0, 0.2, 0.05], [0.977988, 0.333237, 0.229956], dn),
        ([0.05, 0.5, 4.0], [0.324758, 0.505417, 0.911632], dn),
        ([0.05, 0.022, 0.006], [0.037848, 0.027857, 0.023628], gp),
        ([0.45, 0.2, 0.05], [0.348323, 0.255310, 0.175944], gp),
        ([4.5, 2.0, 0.5], [0.821000, 0.767359, 0.675422], gp),
    ] {
        let got = film_grade(agx_linear(input, 1.0), gr);
        assert!((0..3).all(|c| (got[c] - exp[c]).abs() < 2e-4), "{got:?}");
    }
    let graded = |k, c| film_grade(c, GradePlan { contrast: k, ..dn });
    // Black, a fine shadow ramp up to white; then sky blue, a bright window and fire keep their hue.
    let ramp = [0.0, 0.001, 0.002, 0.004, 0.02, 0.18, 0.5, 0.9, 1.0];
    for k in [0.5, 2.0] {
        let y = ramp.map(|v| graded(k, [v; 3])[0]);
        assert!(y[0] == 0.0 && y.windows(2).all(|w| w[1] > w[0]), "{y:?}");
        for c in [[0.02, 0.1, 0.9], [0.98, 0.7, 0.4], [1.0, 0.3, 0.02]] {
            let o = graded(k, c);
            let x = (o[0] - o[1]) * (c[1] - c[2]) - (o[1] - o[2]) * (c[0] - c[1]);
            assert!(x.abs() < 1e-4 && o.iter().all(|v| (0.0..=1.0).contains(v)));
        }
        let j = sub(&format!(r#""saturation":1.05|"contrast":{k}"#));
        assert_eq!(pr("w", j.as_bytes(), None).unwrap().grade.contrast, k);
    }
    let pin = graded(2.0, [0.0625; 3])[0] - 0.047852;
    assert!(pin.abs() < 1e-5 && graded(1.0, [0.3; 3]) == [0.3; 3]);
    let rf = !cfg!(feature = "render");
    let h = |f| {
        n.diagnostics
            .iter()
            .any(|x| matches!(x, Unsup { field, .. } if *field == f))
    };
    let u = "clouds valleyMist alpenglow mieHalo";
    assert!(u.split(' ').all(|f| h(f) == rf) && !h("weather") && !h("grade"));
    let st = pr("w", sub("\"rain\":0,|\"rain\":1,").as_bytes(), Some("noon")).unwrap();
    assert!((st.fog.density - n.fog.density).abs() < 1e-6 && st.sun.illuminance_lux < nl);
    assert!(pr("w", b"{}", None).unwrap().diagnostics.contains(&Missing));
    let zp = pr("w", sub(ZERO).as_bytes(), Some("noon")).unwrap();
    assert!(zp.sun.illuminance_lux == 0.0 && zp.fog.density == 0.0 && !zp.fog.enabled);
    assert!(zp.fog.visibility_m_5pct.is_none() && zp.exposure.ev100 == 14.);
    assert!(zp.emissive.stage_gain == 0.0);
    assert!(pr("w", ATMO.as_bytes(), Some("missing")).is_err());
    for (i, r) in BAD.split(';').enumerate() {
        assert!(pr("w", sub(r).as_bytes(), None).is_err(), "{i}");
    }
}

#[cfg(feature = "render")]
#[test]
fn masked_props_share_room_material_without_dressing_foliage() {
    use ashfox_bevy_look::render::*;
    use bevy::gltf::{GltfExtras, GltfMaterial, GltfMaterialExtras, GltfMaterialName};
    use bevy::prelude::*;
    use bevy::world_serialization::*;
    let mut app = App::new();
    let plugins = (MinimalPlugins, AssetPlugin::default());
    app.add_plugins((plugins, WorldSerializationPlugin, AshfoxLookPlugin::new()));
    let w = app.world_mut();
    let mask = AlphaMode::Mask(0.37);
    let source = GltfMaterial {
        alpha_mode: mask,
        ..default()
    };
    let handle = w.resource_mut::<Assets<GltfMaterial>>().add(source);
    let clear = w.resource_mut::<Assets<GltfMaterial>>().add(GltfMaterial {
        alpha_mode: AlphaMode::Blend,
        ..default()
    });
    let mut previous = None;
    let mut usage = None;
    for (name, stage) in [("blue", "noon"), ("clear", "night"), ("clear", "dawn")] {
        let w = app.world_mut();
        let source = sub(r#""sunElevationDeg":8|"sunElevationDeg":5;"rain":0|"rain":0.8"#);
        let plan = pr("room", source.as_bytes(), Some(stage)).unwrap();
        let sky = (plan.sky.daylight, plan.sky.cloud_coverage);
        w.resource_mut::<AshfoxLookRegistry>().set(plan).unwrap();
        let scene = w
            .resource_mut::<Assets<WorldAsset>>()
            .add(WorldAsset { world: default() });
        let root = w
            .spawn((
                WorldAssetRoot(scene),
                AshfoxLookSceneRoot { key: k("room") },
            ))
            .id();
        let mut image = Image::default();
        image.texture_descriptor.label = Some("room generation");
        let base = w.resource_mut::<Assets<Image>>().add(image);
        w.entity_mut(root)
            .insert(ashfox_bevy_look::layers::AshfoxLayerArrays {
                base,
                mr: default(),
                normal: default(),
                uv_scale: 1.,
                glow_from: 1,
                physical: default(),
                surfaces: default(),
            });
        let plants = [(0., 0.4), (0.2, 0.), (0.2, 0.4)].map(|(amp, strength)| {
            let value = serde_json::json!({"ashfoxArray":"archetype","ashfoxRole":"leaf_block",
                "ashfoxFlora":{"windSway":true,"swayAmplitude":amp,"swayFrequency":1.5},
                "ashfoxSss":{"strength":strength,"power":2.0}})
            .to_string();
            w.spawn((
                ChildOf(root),
                AshfoxGltfMaterialSource(handle.clone()),
                GltfMaterialExtras { value },
            ))
            .id()
        });
        let value = r#"{"ashfoxRole":"leaf_block"}"#.into();
        let leaves = w.spawn((ChildOf(root), GltfExtras { value })).id();
        let ordinary = GltfMaterialName("world_window_glass".into());
        let [a, b, leaf] = [root, root, leaves].map(|parent| {
            let material = AshfoxGltfMaterialSource(handle.clone());
            w.spawn((ChildOf(parent), material, ordinary.clone())).id()
        });
        let value = r#"{"ashfoxPane":true}"#.into();
        let pane = w
            .spawn((
                ChildOf(root),
                AshfoxGltfMaterialSource(clear.clone()),
                GltfMaterialName(name.into()),
                GltfMaterialExtras { value },
            ))
            .id();
        w.run_schedule(bevy::app::SpawnScene);
        app.update();
        let w = app.world();
        let glass = &w
            .get::<MeshMaterial3d<AshfoxGlassMaterial>>(pane)
            .unwrap()
            .0;
        let material = w
            .resource::<Assets<AshfoxGlassMaterial>>()
            .get(glass)
            .unwrap();
        assert_eq!(material.base.base.alpha_mode, AlphaMode::Premultiplied);
        assert!(w.get::<MeshMaterial3d<StandardMaterial>>(pane).is_none());
        let wet = |e| &w.get::<MeshMaterial3d<AshfoxWetMaterial>>(e).unwrap().0;
        assert_eq!(wet(a), wet(b));
        let materials = w.resource::<Assets<AshfoxWetMaterial>>();
        let bound = plants.map(|p| materials.get(wet(p)).unwrap().extension.layers.flora);
        assert_eq!(
            bound.map(|v| (v.x, v.w)),
            [(0., 0.4), (0.2, 0.), (0.2, 0.4)]
        );
        let wall = materials.get(wet(a)).unwrap();
        assert_eq!(wall.base.alpha_mode, mask);
        let weather = wall.extension.params;
        assert_eq!((weather.daylight, weather.cloud_cover), sky);
        assert!(w.get::<MeshMaterial3d<StandardMaterial>>(leaf).is_some());
        type Wet = Messages<AssetEvent<AshfoxWetMaterial>>;
        let mut changes = w.resource::<Wet>().get_cursor_current();
        type Changes = Messages<AssetEvent<AshfoxGlassMaterial>>;
        let mut events = w.resource::<Changes>().get_cursor_current();
        app.update();
        assert!(
            events
                .read(app.world().resource::<Changes>())
                .next()
                .is_none()
        );
        assert!(changes.read(app.world().resource::<Wet>()).next().is_none());
        if let Some(old) = previous.replace(root) {
            app.world_mut().despawn(old);
        }
        for _ in 0..4 {
            app.update();
        }
        let w = app.world();
        let bytes = w
            .resource::<Assets<Image>>()
            .iter()
            .filter(|(_, image)| image.texture_descriptor.label == Some("room generation"))
            .map(|(_, image)| image.data.as_ref().unwrap().len())
            .sum::<usize>();
        let held = (
            w.resource::<AshfoxMaterialCache>().wet_material_count(),
            bytes,
        );
        assert_eq!(held, *usage.get_or_insert(held));
    }
    app.insert_resource(bevy::time::TimeUpdateStrategy::ManualDuration(
        std::time::Duration::from_millis(16),
    ));
    for rain in [0., 1.] {
        app.insert_resource(AshfoxWetnessState {
            rain_intensity: rain,
            ..default()
        });
        app.update();
        let params = |app: &App| {
            let materials = app.world().resource::<Assets<AshfoxWetMaterial>>();
            materials.iter().next().unwrap().1.extension.params
        };
        let before = params(&app);
        app.update();
        assert_eq!(before.rain_intensity, rain);
        assert_eq!(params(&app).ripple_time > before.ripple_time, rain > 0.);
    }
    app.world_mut().despawn(previous.unwrap());
}

#[cfg(feature = "render")]
#[test]
fn render_bindings_reuse_coexistence_and_cleanup() {
    use AshfoxWorldPhase::{Active, Idle};
    use LookDiagnostic::MissingEnvironmentMap as Miss;
    use ashfox_bevy_foundation::AshfoxWorldPhase;
    use ashfox_bevy_look::post::AshfoxAerialAgxSettings;
    use ashfox_bevy_look::render::*;
    use bevy::core_pipeline::prepass::{DeferredPrepass, DepthPrepass};
    use bevy::core_pipeline::tonemapping::Tonemapping as Tm;
    use bevy::gltf::{GltfMaterialExtras as Extras, GltfMaterialName as MatName};
    use bevy::light::{Atmosphere as Atmo, AtmosphereEnvironmentMapLight as AEnv};
    use bevy::light::{DirectionalLight as Dir, EnvironmentMapLight as EMap, GlobalAmbientLight};
    use bevy::mesh::Mesh3d;
    use bevy::pbr::DistanceFog;
    use bevy::pbr::{MeshMaterial3d as Mm, ScreenSpaceTransmission as Sst, StandardMaterial as Sm};
    use bevy::render::{occlusion_culling::OcclusionCulling, view::NoIndirectDrawing};
    use bevy::state::{app::*, state::NextState, state_scoped::DespawnOnExit};
    use bevy::{MinimalPlugins, app::*, asset::*, camera::Exposure, color::*, ecs::*};
    use bevy::{gltf::GltfMaterial as Gm, image::Image, material::AlphaMode as Am};
    use bevy::{mesh::UvChannel as Uv, transform::components::Transform, world_serialization::*};
    let (mut a, hk) = (App::new(), k("harbor"));
    let p_all = (MinimalPlugins, AssetPlugin::default(), StatesPlugin);
    a.add_plugins((p_all, WorldSerializationPlugin, AshfoxLookPlugin::new()))
        .init_state::<AshfoxWorldPhase>();
    a.world_mut().resource_mut::<NextState<_>>().set(Active);
    a.update();
    let bodies = |p: &str, q: &str| {
        let body = |kind: &str, n: &str| {
            r#"{"id":"K","kind":"K","preset":"local","emission":[@,0,0],"extinctionPerMeter":[@,@,@],"shoreExtinctionPerMeter":[@,@,@],"scatterAlbedo":[@,@,@],"rippleSlope":@,"flowSpeedMps":@,"waveClock":@,"ggxRoughness":@,"minSurfaceAlpha":0,"toksvigDistMeters":38,"toksvigRoughnessGain":0,"refractionStrength":0,"causticStrength":0,"foamStyle":"none","foamStrength":0,"foamBandWidthM":0,"foamPersistenceS":0,"waveLengthM":0,"waveAmplitudeM":0,"waveSteepness":0,"clarity":0,"godRayStrength":0,"foamColor":[0,0,0]}"#.replace('K',kind).replace('@',n)
        };
        format!(
            r#"{{"water":[{},{}],{}"#,
            body("lake", p),
            body("river", q),
            &ATMO[1..]
        )
    };
    let valid = bodies("0", "0.4");
    for invalid in [
        valid.replace("river", "lake"),
        valid.replace("waveClock", "extra"),
        valid.replace("flowSpeedMps", "extra"),
        valid.replace("worldState", "extra"),
        valid.replace("defaultStage", "extra"),
    ] {
        assert!(pr("harbor", invalid.as_bytes(), None).is_err());
    }
    let set = |x: &mut App, s, e| {
        let json = bodies("0.1", "0.4");
        let p = plan_world_look_from_json(hk.clone(), json.as_bytes(), Some(s), e).unwrap();
        let w = x.world_mut();
        w.resource_mut::<AshfoxLookRegistry>().set(p).unwrap();
    };
    let emap = |intensity_cd_m2| EnvironmentEnergySource::EnvironmentMap { intensity_cd_m2 };
    set(&mut a, "noon", EnvironmentEnergySource::default());
    let w = a.world_mut();
    let hcam = w.spawn((Exposure::INDOOR, Tm::None)).id();
    let hd = Dir {
        illuminance: 42.0,
        ..Default::default()
    };
    let hsun = w.spawn((hd, Transform::default())).id();
    let em0 = LinearRgba::rgb(2.0, 1.0, 0.5);
    let mut hs = Sm::default();
    (hs.base_color, hs.emissive) = (Color::srgb(0.2, 0.4, 0.6), em0);
    let hm = w.resource_mut::<Assets<Sm>>().add(hs);
    let mut imgs = w.resource_mut::<Assets<Image>>();
    let [tex, norm, mr] = [0, 1, 2].map(|_| imgs.add(Image::default()));
    let mut g = Gm::default();
    (g.base_color, g.base_color_channel) = (Color::srgb(0.8, 0.5, 0.3), Uv::Uv1);
    (g.alpha_mode, g.emissive) = (Am::Mask(0.5), LinearRgba::rgb(1.0, 2.0, 0.0));
    (g.base_color_texture, g.normal_map_texture) = (Some(tex.clone()), Some(norm.clone()));
    g.metallic_roughness_texture = Some(mr.clone());
    let gm = w.resource_mut::<Assets<Gm>>().add(g);
    let wa = WorldAsset {
        world: Default::default(),
    };
    let wh = w.resource_mut::<Assets<WorldAsset>>().add(wa);
    let (on, lc) = (DespawnOnExit(Active), AshfoxLookCamera { key: hk.clone() });
    let scene = bevy::camera::Camera3d::default();
    let cam = w
        .spawn((scene, lc.clone(), on.clone(), Sst::default()))
        .id();
    let mk = |diffuse, specular| AshfoxLookEnvironmentMaps { diffuse, specular };
    let ls = AshfoxLookSun { key: hk.clone() };
    let sun = w
        .spawn((ls, Dir::default(), Transform::default(), on.clone()))
        .id();
    let lr = AshfoxLookSceneRoot { key: hk.clone() };
    let root = w.spawn((WorldAssetRoot(wh.clone()), lr, on.clone())).id();
    let kid = || hierarchy::ChildOf(root);
    let foliage = bevy::gltf::GltfExtras {
        value: r#"{"ashfoxRole":"leaf_block"}"#.into(),
    };
    let [m1, m2] = [(); 2].map(|_| {
        let source = AshfoxGltfMaterialSource(gm.clone());
        w.spawn((source, foliage.clone(), kid())).id()
    });
    let m3 = w.spawn((Mm(hm.clone()), foliage, kid())).id();
    let [water, other] = [(); 2].map(|_| {
        w.resource_mut::<Assets<Gm>>().add(Gm {
            alpha_mode: Am::Blend,
            ..Default::default()
        })
    });
    let wet = [(&water, 1), (&water, 0), (&other, 0), (&other, 1)].map(|(src, i)| {
        let value = format!(r#"{{"ashfoxWater":{{"bodyIndex":{i}}}}}"#);
        let sheet = (MatName("world_leaf_block".into()), Extras { value }, kid());
        w.spawn((AshfoxGltfMaterialSource(src.clone()), sheet)).id()
    });
    let lost = [
        "{}",
        r#"{"bodyIndex":2}"#,
        r#"{"bodyIndex":0},"ashfoxPane":true"#,
    ]
    .map(|body| {
        let value = format!(r#"{{"ashfoxWater":{body}}}"#);
        let sheet = (Extras { value }, Mm(hm.clone()), kid());
        w.spawn((AshfoxGltfMaterialSource(water.clone()), sheet))
            .id()
    });
    a.update();
    use ashfox_bevy_foundation::assets::game::impact::Flash;
    use bevy::{light::PointLight, math::Vec3};
    // At unit exposure each nearby white source is below one code, together they exceed it.
    let mut scene: Value = serde_json::from_str(ATMO).unwrap();
    let lamp = |i, x, z, intensity| {
        serde_json::json!({
            "id":format!("lamp-{i}"),"position":[x,0,z],"color":"#ffffff",
            "intensity":intensity,"radius":8,"shadow":false
        })
    };
    scene["worldState"]["nightLights"] = (0..20)
        .map(|i| {
            if i < 2 {
                lamp(i, 0., 2., 0.01)
            } else {
                lamp(i, 0., 30. + i as f64, 5.)
            }
        })
        .collect();
    let night = pr(
        "harbor",
        &serde_json::to_vec(&scene).unwrap(),
        Some("night"),
    )
    .unwrap();
    a.world_mut()
        .resource_mut::<AshfoxLookRegistry>()
        .set(night)
        .unwrap();
    a.update();
    let w = a.world_mut();
    let kept = w
        .query::<(&PointLight, &Transform)>()
        .iter(w)
        .filter(|(p, t)| t.translation.length() < p.range)
        .map(|(p, t)| p.intensity / (4. * std::f32::consts::PI * t.translation.length_squared()))
        .sum::<f32>();
    assert!((0.005 - kept).abs() < 1. / 255., "{kept}");
    let rig = w.spawn(Transform::IDENTITY).id();
    // Thirteen neutral sources leave one resident slot after the impact reserve.
    let tiny = f64::from_bits(1);
    for (moving, x, weights, winner) in [
        (cam, 10., [1., 1.], 9.),
        (rig, 0., [1., 1.], 1.),
        (rig, 10., [1., 1.], 9.),
        (rig, 5., [4., 1.], 1.),
        (rig, 5., [1., 4.], 9.),
        (rig, 5., [tiny * 2., tiny], 1.),
        (rig, 5., [tiny, tiny * 2.], 9.),
        (rig, 5., [f64::MAX, 1e308], 1.),
        (rig, 5., [1e308, f64::MAX], 9.),
    ] {
        let lights = &mut scene["worldState"]["nightLights"];
        *lights = (2..15).map(|i| lamp(i, 5., 0., 1.)).collect();
        for (i, weight) in weights.into_iter().enumerate() {
            let mut source = lamp(i as i32, [1., 9.][i], -10., 1.);
            source["appearance"] = serde_json::json!({"id":"street","weight":weight,"halo":false});
            lights.as_array_mut().unwrap().push(source);
        }
        let ranked = pr(
            "harbor",
            &serde_json::to_vec(&scene).unwrap(),
            Some("night"),
        )
        .unwrap();
        let w = a.world_mut();
        w.resource_mut::<AshfoxLookRegistry>().set(ranked).unwrap();
        if moving == rig {
            w.entity_mut(cam)
                .insert((Transform::IDENTITY, hierarchy::ChildOf(rig)));
        }
        w.entity_mut(moving).insert(Transform::from_xyz(x, 0., 0.));
        a.update();
        let w = a.world_mut();
        let mut points = w.query::<(&PointLight, &Transform)>();
        assert_eq!(points.iter(w).filter(|(p, _)| p.intensity > 0.).count(), 14);
        let edge = points
            .iter(w)
            .filter(|(p, t)| p.intensity > 0. && t.translation.z == -10.)
            .map(|(p, t)| (t.translation.x, p.intensity, p.range, p.shadow_maps_enabled))
            .collect::<Vec<_>>();
        assert_eq!(edge, [(winner, 4. * std::f32::consts::PI, 8., false)]);
    }
    a.world_mut()
        .entity_mut(cam)
        .remove::<(hierarchy::ChildOf, Transform)>();
    set(&mut a, "noon", EnvironmentEnergySource::default());
    use impact_lights::{AshfoxImpactLights, ImpactLight};
    let flash = Flash {
        color: [1., 0.4, 0.1],
        lumens: 100.,
        ticks: 2,
    };
    let hit = |id| ImpactLight {
        id,
        flash: &flash,
        point: Vec3::ZERO,
        normal: Vec3::Z,
        intensity: id as f32 / 20.,
    };
    let mut pulses = AshfoxImpactLights::default();
    for id in 1..=20 {
        pulses.play(hit(id), 20., &[]);
    }
    a.world_mut().entity_mut(cam).insert(pulses);
    for (ms, expected) in [(250, 195.), (0, 195.), (50, 23.75), (50, 0.)] {
        a.insert_resource(bevy::time::TimeUpdateStrategy::ManualDuration(
            std::time::Duration::from_millis(ms),
        ));
        a.update();
        let w = a.world_mut();
        let power = w
            .query::<&PointLight>()
            .iter(w)
            .map(|p| p.intensity)
            .sum::<f32>();
        assert!((power - expected).abs() < 0.001);
        if ms == 0 {
            w.get_mut::<AshfoxImpactLights>(cam).unwrap().cancel(20);
        }
    }
    use bevy::light::cluster::{ClusterConfig, ClusterFarZMode};
    let depth = |app: &App| match app.world().get::<ClusterConfig>(cam) {
        Some(ClusterConfig::FixedZ { z_config, .. }) => z_config.far_z_mode,
        _ => panic!("missing camera depth range"),
    };
    assert!(matches!(depth(&a), ClusterFarZMode::Constant(z) if z > 5.));
    a.world_mut().entity_mut(cam).remove::<AshfoxImpactLights>();
    assert!(matches!(
        depth(&a),
        ClusterFarZMode::MaxClusterableObjectRange
    ));
    use bevy::prelude::Visibility;
    for name in ["bay", "port"] {
        let p = pr(name, b"{}", None).unwrap();
        a.world_mut()
            .resource_mut::<AshfoxLookRegistry>()
            .set(p)
            .unwrap();
    }
    let slots = |a: &mut App, key: &str| {
        let w = a.world_mut();
        let mut slots = w
            .query::<(&AshfoxLookPointLight, &PointLight, &Visibility)>()
            .iter(w)
            .filter(|(l, _, _)| l.key.as_str() == key)
            .map(|(_, l, v)| (l.intensity, *v == Visibility::Hidden))
            .collect::<Vec<_>>();
        slots.sort_by(|a, b| a.0.total_cmp(&b.0));
        slots
    };
    let dark = [(0., true); 2];
    for reverse in [true, false] {
        let view = || {
            (
                AshfoxLookCamera { key: k("bay") },
                AshfoxImpactLights::default(),
            )
        };
        let w = a.world_mut();
        let [one, two] = [(); 2].map(|_| w.spawn(view()).id());
        let (owner, other) = if reverse { (two, one) } else { (one, two) };
        if !reverse {
            w.entity_mut(other).remove::<AshfoxImpactLights>();
        }
        let burst = |app: &mut App, entity, id| {
            let mut lights = app
                .world_mut()
                .get_mut::<AshfoxImpactLights>(entity)
                .unwrap();
            lights.play(hit(id), 20., &[]);
        };
        burst(&mut a, owner, 20);
        a.update();
        assert_eq!(slots(&mut a, "bay"), [(0., true), (100., false)]);
        a.world_mut()
            .get_mut::<AshfoxImpactLights>(owner)
            .unwrap()
            .cancel(20);
        a.update();
        assert_eq!(slots(&mut a, "bay"), dark);
        burst(&mut a, owner, 20);
        if reverse {
            burst(&mut a, other, 19);
        }
        a.update();
        a.update();
        let second = if reverse { (23.75, false) } else { (0., true) };
        assert_eq!(slots(&mut a, "bay"), [second, (25., false)]);
        a.update();
        if !reverse {
            a.world_mut().despawn(other);
        }
        a.update();
        assert_eq!(slots(&mut a, "bay"), dark);
        a.world_mut()
            .entity_mut(owner)
            .insert((Transform::IDENTITY, hierarchy::ChildOf(rig)));
        let mut lights = a.world_mut().get_mut::<AshfoxImpactLights>(owner).unwrap();
        for (id, x) in [(1, 0.), (2, 9.), (4, 10.)] {
            lights.play(
                ImpactLight {
                    point: Vec3::X * x,
                    ..hit(id)
                },
                20.,
                &[],
            );
        }
        a.update();
        assert_eq!(slots(&mut a, "bay"), [(10., false), (20., false)]);
        for (x, power) in [(11., 25.), (111., 0.)] {
            a.world_mut()
                .get_mut::<AshfoxImpactLights>(owner)
                .unwrap()
                .clear();
            burst(&mut a, owner, 20);
            a.update();
            a.world_mut()
                .entity_mut(rig)
                .insert(Transform::from_xyz(x, 0., 0.));
            a.update();
            assert_eq!(slots(&mut a, "bay"), [(0., true), (power, power == 0.)]);
        }
        a.world_mut()
            .entity_mut(rig)
            .insert(Transform::from_xyz(10., 0., 0.));
        burst(&mut a, owner, 20);
        a.update();
        a.world_mut()
            .get_mut::<AshfoxLookCamera>(owner)
            .unwrap()
            .key = k("port");
        a.update();
        assert_eq!(slots(&mut a, "bay"), if reverse { &dark[..] } else { &[] });
        assert_eq!(slots(&mut a, "port"), dark);
        burst(&mut a, owner, 19);
        if reverse {
            a.world_mut().entity_mut(owner).remove::<AshfoxLookCamera>();
            a.world_mut()
                .entity_mut(owner)
                .insert(AshfoxLookCamera { key: k("bay") });
        } else {
            let w = a.world_mut();
            w.get_mut::<AshfoxLookCamera>(owner).unwrap().key = k("bay");
            let plan = w
                .resource_mut::<AshfoxLookRegistry>()
                .remove(&k("bay"))
                .unwrap();
            a.update();
            a.world_mut()
                .resource_mut::<AshfoxLookRegistry>()
                .set(plan)
                .unwrap();
        }
        burst(&mut a, owner, 20);
        a.update();
        assert_eq!(slots(&mut a, "bay"), [(0., true), (100., false)]);
        a.update();
        a.update();
        assert_eq!(slots(&mut a, "bay"), dark);
        a.world_mut().despawn(owner);
        if reverse {
            a.world_mut().despawn(other);
        }
        a.update();
        assert!(slots(&mut a, "bay").is_empty() && slots(&mut a, "port").is_empty());
    }
    let late = (lc, on.clone(), mk(Some(norm.clone()), Some(mr.clone())));
    let cam2 = a.world_mut().spawn(late).id();
    a.update();
    // Two cameras of one key share one pair, and a new plan adds no image.
    let pairs = |a: &App| {
        let w = a.world();
        let pair = [cam, cam2].map(|e| w.get::<EMap>(e).unwrap());
        let pair = pair.map(|m| [m.diffuse_map.id(), m.specular_map.id()]);
        (pair, w.resource::<Assets<Image>>().len())
    };
    let lit = pairs(&a);
    set(&mut a, "noon", EnvironmentEnergySource::default());
    a.update();
    assert!(lit.0[0] == lit.0[1] && pairs(&a) == lit);
    let w = a.world_mut();
    assert!(w.get::<Atmo>(cam).is_none() && w.get::<DistanceFog>(cam).is_none());
    assert!(
        w.get::<DepthPrepass>(cam).is_some() && w.get::<AshfoxAerialAgxSettings>(cam).is_some()
    );
    assert!(w.get::<EMap>(cam).is_some() && w.get::<AEnv>(cam).is_none());
    assert!(w.get::<EMap>(cam2).is_some() && w.get::<AEnv>(cam2).is_none());
    assert!(w.get::<Tm>(cam) == Some(&Tm::None));
    assert!(w.resource::<GlobalAmbientLight>().brightness == 0.0);
    assert!(w.get::<Exposure>(hcam).unwrap().ev100 == Exposure::INDOOR.ev100);
    let [host, own, not] = [cam, cam2, hcam].map(|e| w.get::<Sst>(e).map(|t| t.quality));
    assert!(host == Some(Sst::default().quality) && own.is_some() && own != host && not.is_none());
    assert!(w.get::<Dir>(hsun).unwrap().illuminance == 42.0);
    assert!(w.get::<Dir>(sun).unwrap().illuminance > 1000.0);
    assert!(w.get::<OcclusionCulling>(cam).is_none());
    use bevy::anti_alias::taa::TemporalAntiAliasing as Taa;
    w.entity_mut(cam).insert(Taa { reset: false });
    use ashfox_bevy_look::interiors::ShelteredEye;
    for (cut, sheltered, reset) in [
        (false, false, false),
        (true, false, true),
        (false, true, true),
        (false, true, false),
        (false, false, true),
    ] {
        let w = a.world_mut();
        w.get_mut::<Taa>(cam).unwrap().reset = false;
        if cut {
            w.entity_mut(cam)
                .insert(AshfoxLookCamera { key: hk.clone() });
        }
        if sheltered {
            w.entity_mut(cam).insert(ShelteredEye(1.));
        } else {
            w.entity_mut(cam).remove::<ShelteredEye>();
        }
        a.update();
        assert_eq!(a.world().get::<Taa>(cam).unwrap().reset, reset);
    }
    // The eye cell losing its last direct sky light leaves the metered exposure alone.
    use ashfox_bevy_foundation::regional::{RegionalRevision, acoustics::*, spatial::SpatialWorld};
    // A dark eye cell among lit walls reads the walls, unlike the same cell among dark ones.
    use bevy::prelude::default;
    let revision = RegionalRevision {
        world: "w".into(),
        base_digest: String::new(),
        generation: 0,
        revision: 0,
    };
    let (world, mut credit) = SpatialWorld::new(revision, 1., 64, default(), default()).unwrap();
    let mut probe = RoomProbe::new(&world);
    let missing = probe.observe(&world, &mut credit, default(), &default(), None, None);
    let [dark_eye, ray_eye, dark_walls, outside] = [
        Some((0., 0.2)),
        Some((1. / 255., 0.2)),
        Some((0., 0.)),
        None,
    ]
    .map(|reading| {
        let mut eye = missing.clone();
        if let Some((sky, walls)) = reading {
            eye.field = LocalField { sky, ..default() };
            eye.lit = [walls, 0.];
            eye.room.openness = 0.;
        }
        a.world_mut().entity_mut(cam).insert(eye);
        a.update();
        a.world().get::<Exposure>(cam).unwrap().ev100
    });
    let plan = a.world().resource::<AshfoxLookRegistry>().get(&hk).unwrap();
    assert_eq!(outside, plan.exposure.ev100);
    assert!(a.world().get::<ShelteredEye>(cam).is_none());
    assert!((dark_eye - ray_eye).abs() < 0.5, "{dark_eye} {ray_eye}");
    assert!(dark_eye > dark_walls + 0.5, "{dark_eye} {dark_walls}");
    let w = a.world_mut();
    w.entity_mut(cam).remove::<(Taa, Observation)>();
    let meshes = w
        .spawn_batch(vec![Mesh3d::default(); 512])
        .collect::<Vec<_>>();
    w.get_mut::<bevy::camera::visibility::VisibleEntities>(cam)
        .unwrap()
        .get_mut(std::any::TypeId::of::<Mesh3d>())
        .extend(meshes);
    a.update();
    assert!(a.world().get::<OcclusionCulling>(cam).is_some());
    assert!(a.world().get::<OcclusionCulling>(hcam).is_none());
    a.world_mut().entity_mut(cam).insert(NoIndirectDrawing);
    a.update();
    assert!(a.world().get::<OcclusionCulling>(cam).is_none());
    a.world_mut()
        .entity_mut(cam)
        .remove::<NoIndirectDrawing>()
        .insert(DeferredPrepass);
    a.update();
    assert!(a.world().get::<OcclusionCulling>(cam).is_none());
    a.world_mut().entity_mut(cam).remove::<DeferredPrepass>();
    a.update();
    assert!(a.world().get::<OcclusionCulling>(cam).is_some());
    let sc0 = a.world().resource::<AshfoxLookRenderStats>().camera_syncs;
    a.update();
    let st = a.world().resource::<AshfoxLookRenderStats>();
    assert!(st.camera_syncs == sc0 && st.skipped_unchanged >= 2);
    let use_plan = a.world().resource::<AshfoxLookRegistry>().get(&hk).unwrap();
    let (pl, pf) = (use_plan.sun, use_plan.fog);
    for _ in 0..2 {
        let s0 = a.world().resource::<AshfoxLookRenderStats>().clone();
        let w = a.world_mut();
        w.entity_mut(cam).remove::<AshfoxLookCamera>();
        assert!(w.get::<OcclusionCulling>(cam).is_none());
        w.entity_mut(sun).remove::<AshfoxLookSun>();
        a.update();
        let w = a.world_mut();
        w.entity_mut(cam).remove::<(AshfoxAerialAgxSettings, Sst)>();
        w.entity_mut(sun).get_mut::<Dir>().unwrap().illuminance = 17.0;
        *w.entity_mut(sun).get_mut::<Transform>().unwrap() = Transform::IDENTITY;
        w.entity_mut(cam)
            .insert(AshfoxLookCamera { key: hk.clone() });
        w.entity_mut(sun).insert(AshfoxLookSun { key: hk.clone() });
        a.update();
        let (w, s1) = (a.world(), a.world().resource::<AshfoxLookRenderStats>());
        let fog = w
            .get::<AshfoxAerialAgxSettings>(cam)
            .expect("aerial agx restored");
        let [r, g, b] = pf.color_linear;
        assert!(fog.fog_color.to_array() == [r, g, b, 1.0] && w.get::<DistanceFog>(cam).is_none());
        assert!((fog.fog_params.x - pf.density).abs() < 1e-6);
        assert!((fog.view_params.y - 60.).abs() < 1e-6);
        assert!(fog.sky_table[0].x > 0.0 && fog.sky_table[192].w > 0.0);
        let (ld, tr) = (w.get::<Dir>(sun).unwrap(), w.get::<Transform>(sun).unwrap());
        assert!((ld.illuminance - pl.illuminance_lux).abs() < 1e-3);
        assert!((tr.forward().as_vec3() - pl.light_forward.as_vec3()).length() < 1e-4);
        assert!(s1.camera_syncs == s0.camera_syncs + 1 && s1.sun_syncs == s0.sun_syncs + 1);
        assert!(w.get::<Sst>(cam).map(|t| t.steps) == Some(1));
        let (cs, ss, sk) = (s1.camera_syncs, s1.sun_syncs, s1.skipped_unchanged);
        a.update();
        let s2 = a.world().resource::<AshfoxLookRenderStats>();
        assert!(s2.camera_syncs == cs && s2.sun_syncs == ss && s2.skipped_unchanged >= sk + 3);
    }
    a.world_mut().run_schedule(SpawnScene);
    a.update();
    let mut sp = a.world_mut().resource_mut::<WorldInstanceSpawner>();
    let _ = sp.spawn_as_child(wh.clone(), root);
    a.world_mut().run_schedule(SpawnScene);
    a.update();
    let w = a.world();
    let [h1, h2, h3] = [m1, m2, m3].map(|e| &w.get::<Mm<Sm>>(e).unwrap().0);
    let mats = w.resource::<Assets<Sm>>();
    let sm = mats.get(h1).unwrap();
    assert!(h1.id() == h2.id() && h3.id() != hm.id() && sm.base_color_channel == Uv::Uv1);
    assert!(sm.alpha_mode == Am::Mask(0.5) && sm.emissive == LinearRgba::BLACK);
    assert!(sm.normal_map_texture.as_ref().map(Handle::id) == Some(norm.id()));
    assert!(sm.metallic_roughness_texture.as_ref().map(Handle::id) == Some(mr.id()));
    assert!(mats.get(&hm).unwrap().emissive == em0);
    let st = w.resource::<AshfoxLookRenderStats>();
    assert!(st.materials_created == 4 && st.materials_reused >= 3 && st.readiness_events == 2);
    let none = |e| w.get::<Mm<Sm>>(e).is_none() && w.get::<Mm<AshfoxWaterMaterial>>(e).is_none();
    let told = format!("{:?}", w.resource::<AshfoxLookDiagnostics>().entries);
    assert!(lost.into_iter().all(none) && told.contains("missing_body: true"));
    let miss_e = |missing_diffuse, missing_specular| Miss {
        key: hk.clone(),
        missing_diffuse,
        missing_specular,
    };
    let ids = |x: &App, e| {
        x.world()
            .get::<EMap>(e)
            .map(|m| (m.diffuse_map.id(), m.specular_map.id(), m.intensity))
    };
    let snap = |x: &App| {
        let (s, d) = (
            x.world().resource::<AshfoxLookRenderStats>(),
            x.world().resource::<AshfoxLookDiagnostics>().entries.len(),
        );
        [
            d,
            s.camera_syncs,
            s.skipped_unchanged,
            s.materials_created + s.materials_updated,
        ]
    };
    set(&mut a, "night", emap(None));
    let ei = a
        .world()
        .resource::<AshfoxLookRegistry>()
        .get(&hk)
        .unwrap()
        .environment
        .intensity_cd_m2;
    let d0 = snap(&a)[0];
    a.update();
    let w = a.world();
    let diag = &w.resource::<AshfoxLookDiagnostics>().entries;
    assert!(diag.len() == d0 + 1 && diag.last() == Some(&miss_e(true, true)));
    assert!(w.get::<EMap>(cam).is_none() && w.get::<AEnv>(cam).is_none());
    let mats = w.resource::<Assets<Sm>>();
    let e1 = mats.get(&w.get::<Mm<Sm>>(m1).unwrap().0).unwrap().emissive;
    assert!(e1 == LinearRgba::new(1.0, 2.0, 0.0, 1.0) && mats.get(&hm).unwrap().emissive == em0);
    let (ti, ni, mi) = (tex.id(), norm.id(), mr.id());
    let (t, n, m) = (Some(tex.clone()), Some(norm.clone()), Some(mr.clone()));
    let rows = [
        (Some(mk(t.clone(), n)), Some((ti, ni, ei)), None),
        (Some(mk(t.clone(), m.clone())), Some((ti, mi, ei)), None),
        (Some(mk(None, m.clone())), None, Some((true, false))),
        (Some(mk(t, m)), Some((ti, mi, ei)), None),
        (None, None, Some((true, true))),
    ];
    for (maps, want, miss) in rows {
        let s0 = snap(&a);
        let mut ec = a.world_mut().entity_mut(cam);
        match maps {
            Some(mp) => ec.insert(mp),
            None => ec.remove::<AshfoxLookEnvironmentMaps>(),
        };
        a.update();
        let (s1, w) = (snap(&a), a.world());
        assert!(ids(&a, cam) == want && ids(&a, cam2) == Some((ni, mi, ei)));
        assert!(w.get::<AEnv>(cam).is_none() && w.get::<AEnv>(cam2).is_none());
        assert!([s1[1] - s0[1], s1[3] - s0[3]] == [1, 0] && s1[2] > s0[2]);
        let last = w.resource::<AshfoxLookDiagnostics>().entries.last();
        assert!(match miss {
            Some((d, s)) => s1[0] == s0[0] + 1 && last == Some(&miss_e(d, s)),
            None => s1[0] == s0[0],
        });
        a.update();
        let s2 = snap(&a);
        assert!([s2[0], s2[1], s2[3]] == [s1[0], s1[1], s1[3]]);
    }
    a.world_mut()
        .entity_mut(cam)
        .insert(mk(Some(tex), Some(norm)));
    set(&mut a, "night", emap(Some(12.0)));
    a.update();
    let w = a.world();
    assert!(w.get::<EMap>(cam).unwrap().intensity == 12.0 && w.get::<AEnv>(cam).is_none());
    assert!(
        ids(&a, cam2) == Some((ni, mi, 12.0))
            && w.get::<Exposure>(hcam).unwrap().ev100 == Exposure::INDOOR.ev100
    );
    set(&mut a, "night", EnvironmentEnergySource::None);
    a.update();
    let w = a.world();
    assert!(w.get::<EMap>(cam).is_none() && w.get::<AEnv>(cam).is_none());
    for (b, e, energy, knee) in [
        (sub(GR), [0.5, 0.65, 0.55, 1.0], 0.4, 0.25),
        (
            sub(r#""saturation":1.05|"contrast":1.5"#),
            [1.0, 0.0, 0.0, 1.5],
            0.,
            0.,
        ),
        ("{}".into(), [1.0, 0.0, 0.0, 1.0], 0.25, 0.),
    ] {
        let mut p = pr("harbor", b.as_bytes(), None).unwrap();
        p.quality.bloom = BloomPlan {
            onset: knee,
            knee,
            energy,
        };
        let w = a.world_mut();
        w.resource_mut::<AshfoxLookRegistry>().set(p).unwrap();
        a.update();
        let bloom = a.world().get::<bevy::post_process::bloom::Bloom>(cam);
        assert_eq!(bloom.map(|b| b.intensity), (energy > 0.).then_some(energy));
        if let Some(b) = bloom {
            assert_eq!(b.prefilter.threshold, 2. * knee);
            assert_eq!(
                b.prefilter.threshold_softness,
                if knee == 0. { 0. } else { 0.5 }
            );
        }
        let g = a.world().get::<AshfoxAerialAgxSettings>(cam).unwrap();
        let now = a.world().resource::<bevy::time::Time>().elapsed_secs();
        assert!(g.grade_params.to_array() == e && now > 0.0 && g.sky_extra.w == now);
    }
    let mut p0 = AshfoxWetParams::default();
    let (mut bad, d) = (Vec::new(), AshfoxWetnessState::default());
    let f = |w: &AshfoxWetParams| {
        [
            w.surface_wetness,
            w.rain_intensity,
            w.puddle_coverage,
            w.storm,
            w.ripple_time,
        ]
    };
    for rain in [0.0_f32, 0.35, 1.0] {
        let mut prev = None;
        for fog in [0.002_f32, 0.008, 0.009] {
            let j = sub(&format!(r#""rain":0,|"rain":{rain},;0.0024|{fog}"#));
            let p = pr("harbor", j.as_bytes(), Some("noon")).unwrap();
            let g = AshfoxWetnessState::from_plan(&p);
            let want = AshfoxWetnessState {
                rain_intensity: rain,
                ripple_rate: 0.,
                ..d
            };
            p0.apply_state(&p, g, 2.0);
            if g != want || prev.is_some_and(|x| x != g) || f(&p0) != [0.0, rain, 0.0, rain, 0.0] {
                bad.push((rain, fog, g, f(&p0)));
            }
            prev = Some(g);
        }
    }
    assert!(bad.is_empty(), "wetness mismatch: {bad:?}");
    let no_w = sub(r#""weather":{"rain":0,"wetness":0,"puddleLevel":0,"rippleRate":0},|"#);
    for b in [no_w.as_bytes(), b"{}".as_slice()] {
        assert!(AshfoxWetnessState::from_plan(&pr("harbor", b, None).unwrap()) == d);
    }
    let ov = AshfoxWetnessState {
        surface_wetness: 0.6,
        rain_intensity: 0.2,
        puddle_coverage: 0.4,
        ripple_rate: 3.0,
    };
    p0.apply_state(
        &pr("harbor", no_w.as_bytes(), Some("noon")).unwrap(),
        ov,
        2.0,
    );
    assert!(f(&p0) == [0.6, 0.2, 0.4, 0.2, 6.0]);
    set(&mut a, "noon", EnvironmentEnergySource::default());
    let w = a.world_mut();
    let peer = pr("bay", valid.as_bytes(), Some("noon")).unwrap();
    w.resource_mut::<AshfoxLookRegistry>().set(peer).unwrap();
    let lr = AshfoxLookSceneRoot { key: k("bay") };
    let bay = w.spawn((WorldAssetRoot(wh), lr, on)).id();
    let extras = w.get::<Extras>(wet[0]).unwrap().clone();
    let src = AshfoxGltfMaterialSource(water);
    let sheet = w.spawn((hierarchy::ChildOf(bay), src, extras)).id();
    w.run_schedule(SpawnScene);
    a.update();
    let draws = |x: &App| {
        let w = x.world();
        let handle = |e| w.get::<Mm<AshfoxWaterMaterial>>(e).map(|m| m.0.id());
        [wet[0], wet[3], wet[1], sheet].map(handle)
    };
    let before @ [river, shared, lake, bay] = draws(&a);
    assert!(before.iter().all(Option::is_some) && river == shared && river != bay);
    let w = a.world_mut();
    w.entity_mut(wet[3]).insert(Visibility::Hidden);
    for e in lost {
        w.despawn(e);
    }
    w.resource_mut::<AshfoxLookDiagnostics>().entries.clear();
    let mut registry = w.resource_mut::<AshfoxLookRegistry>();
    let mut one = registry.get(&hk).unwrap().clone();
    one.water.truncate(1);
    registry.set(one).unwrap();
    for _ in 0..2 {
        a.update();
        assert_eq!(draws(&a), [None, None, lake, bay]);
        let entries = &a.world().resource::<AshfoxLookDiagnostics>().entries;
        use LookDiagnostic::MissingWaterInput;
        assert!(
            matches!(entries.as_slice(), [MissingWaterInput { key, missing_body: true, .. }] if key == &hk)
        );
    }
    let mut plan = pr("harbor", bodies("0.4", "0").as_bytes(), Some("noon")).unwrap();
    plan.water[1].id = "new_river".into();
    let w = a.world_mut();
    let mut registry = w.resource_mut::<AshfoxLookRegistry>();
    let mut params = AshfoxWaterParams::default();
    params.apply_plan(&plan, 0., 0.);
    assert_eq!(params.bodies[0].ripple_slope, 0.4);
    params.apply_plan(
        &pr("harbor", ATMO.as_bytes(), Some("noon")).unwrap(),
        0.,
        0.,
    );
    assert_eq!(params.bodies, AshfoxWaterParams::default().bodies);
    let mut invalid = plan.clone();
    let revision = registry.set(plan).unwrap();
    invalid.water[0].ripple_slope = f32::NAN;
    assert!(registry.set(invalid).is_err());
    assert_eq!(registry.get(&hk).unwrap().revision, revision);
    w.insert_resource(AshfoxWetnessState {
        ripple_rate: 0.0,
        rain_intensity: 1.0,
        ..Default::default()
    });
    a.update();
    let w = a.world();
    let mats = w.resource::<Assets<AshfoxWaterMaterial>>();
    assert_eq!(draws(&a), before);
    assert_eq!(w.get::<Visibility>(wet[3]), Some(&Visibility::Hidden));
    let bound = wet.map(|e| {
        let h = &w.get::<Mm<AshfoxWaterMaterial>>(e).unwrap().0;
        let m = mats.get(h).unwrap().extension.params;
        assert_eq!(m.ripple_rate, 0.0);
        let rain = m.rain_intensity;
        let m = m.bodies[m.body_index as usize];
        let o = [m.extinction_rgb, m.shore_extinction_rgb, m.scatter_albedo];
        let drift = m.flow_speed_mps;
        (o, [m.ripple_slope, drift, m.roughness, m.wave_clock], rain)
    });
    assert!(bound == [0., 0.4, 0.4, 0.].map(|c| ([bevy::math::Vec3::splat(c); 3], [c; 4], 1.0)));
    let mut bare = a.world_mut().entity_mut(cam2);
    bare.remove::<(Sst, DepthPrepass)>();
    a.update();
    let told = a.world().resource::<AshfoxLookDiagnostics>().entries.last();
    assert!(format!("{told:?}").contains("missing_depth: true, missing_transmission: true"));
    a.world_mut().resource_mut::<NextState<_>>().set(Idle);
    a.update();
    a.update();
    let c = a.world().resource::<AshfoxMaterialCache>();
    assert!(c.material_count() == 0 && c.water_material_count() == 0);
}

#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    use ashfox_bevy_foundation::regional::{REGIONAL_INDEX_FILE, read_regional_index};
    use ashfox_bevy_foundation::regional_file_path;
    let env = std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR must be set");
    let dir = Path::new(&env);
    let m: Value = serde_json::from_slice(&read(dir.join("manifest.json")).unwrap()).unwrap();
    let mut n = 0;
    let arr = m["assets"].as_array().unwrap();
    for w in arr.iter().filter(|a| a["kind"] == "world") {
        n += 1;
        let id = w["id"].as_str().unwrap();
        let current = bevy::asset::AssetPath::parse(w["meta"].as_str().unwrap());
        let pointer: Value =
            serde_json::from_slice(&read(dir.join(current.path())).unwrap()).unwrap();
        let name = pointer["generation"].as_str().unwrap();
        let file = |path| {
            let at = regional_file_path(&current, name, path).unwrap();
            read(dir.join(at.path())).unwrap()
        };
        let text = String::from_utf8(file(REGIONAL_INDEX_FILE)).unwrap();
        let index = read_regional_index(&text).unwrap();
        let b = file(&index.header.scene.path);
        for key in serde_json::from_slice::<Value>(&b).unwrap()["worldState"]["timeStages"]
            .as_array()
            .unwrap()
        {
            let s = key["stage"].as_str().unwrap();
            let p = pr(id, &b, Some(s)).unwrap();
            let (lux, fog) = (p.sun.illuminance_lux, p.fog.density);
            assert!(lux.is_finite() && p.exposure.linear_scale.is_finite());
            println!("REAL_LOOK {id} {s} {lux:.1} {fog:.5}");
        }
    }
    assert!(n > 0, "expected at least one exported world");
}

#[cfg(feature = "render")]
#[test]
fn offscreen_water_fixtures_and_room_lighting() {
    use ashfox_bevy_look::{AshfoxWaterExtension as Ext, AshfoxWaterMaterial as Water};
    use bevy::render::{RenderPlugin, render_resource::TextureFormat, view::screenshot::*};
    use bevy::{camera::RenderTarget, core_pipeline::prepass::DepthPrepass, prelude::*};
    use bevy::{core_pipeline::tonemapping::Tonemapping, pbr::ScreenSpaceTransmission as Sst};
    let (mut a, mut render) = (App::new(), RenderPlugin::default());
    use bevy::time::TimeUpdateStrategy::ManualDuration;
    a.insert_resource(ManualDuration(default()));
    render.synchronous_pipeline_compilation = true;
    a.add_plugins((DefaultPlugins.set(render), AshfoxLookPlugin::new()));
    a.finish();
    a.cleanup();
    // A new plan in every frame keeps the sky light. It alone lights a matte floor on the left
    // and a rough mirror of the lower mips on the right.
    let day = pr("sky", ATMO.as_bytes(), Some("noon")).unwrap();
    let mut night = pr("sky", ATMO.as_bytes(), Some("night")).unwrap();
    night.exposure = day.exposure;
    let publish = |a: &mut App, plan: &AshfoxLookPlan| {
        let mut registry = a.world_mut().resource_mut::<AshfoxLookRegistry>();
        registry.set(plan.clone()).unwrap();
    };
    publish(&mut a, &day);
    let w = a.world_mut();
    let mut stage = [(-5., 0.), (5., 1.)]
        .map(|(x, metallic)| {
            let surface: Handle<StandardMaterial> = w.add_asset(StandardMaterial {
                metallic,
                perceptual_roughness: 0.6,
                ..default()
            });
            let half =
                Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(5.))).translated_by(Vec3::X * x);
            let half = Mesh3d(w.add_asset(half));
            w.spawn((half, MeshMaterial3d(surface))).id()
        })
        .to_vec();
    let target = Image::new_target_texture(64, 64, TextureFormat::Rgba8UnormSrgb, None);
    let target: Handle<Image> = w.add_asset(target);
    let look = ashfox_bevy_look::render::AshfoxLookCamera {
        key: AssetKey::new("sky").unwrap(),
    };
    let above = Transform::from_xyz(0., 5., 0.).looking_at(Vec3::ZERO, Vec3::Z);
    let into = RenderTarget::from(target.clone());
    stage.push(w.spawn((Camera3d::default(), look, into, above)).id());
    use bevy::render::{render_resource::PollType, renderer::RenderDevice};
    let pump = |a: &mut App| {
        a.update();
        let device = a.world().resource::<RenderDevice>();
        device
            .poll(PollType::Wait {
                submission_index: None,
                timeout: Some(std::time::Duration::from_secs(30)),
            })
            .unwrap();
    };
    (0..8).for_each(|_| pump(&mut a));
    let (tx, rx) = std::sync::mpsc::channel();
    // Change only the cloud deck. Both diffuse and rough specular must see it on the cut.
    let mut deck = day.clone();
    deck.sky.cloud_coverage = 1.;
    deck.sky.cloud_density = 4.;
    let plans = [&day, &day, &day, &day, &night, &deck, &day];
    for (frame, plan) in plans.iter().enumerate() {
        publish(&mut a, plan);
        let tx = tx.clone();
        let mut shot = a.world_mut().spawn(Screenshot::image(target.clone()));
        shot.observe(move |s: On<ScreenshotCaptured>| {
            let lit = [16, 48].map(|x| s.image.get_color_at(x, 32).unwrap().to_linear().to_vec3());
            let _ = tx.send((frame, lit.map(Vec3::element_sum)));
        });
        pump(&mut a);
    }
    let mut lit = Vec::new();
    for _ in 0..8 {
        pump(&mut a);
        lit.extend(rx.try_iter());
        if lit.len() == plans.len() {
            break;
        }
    }
    lit.sort_by_key(|f| f.0);
    assert_eq!(lit.len(), plans.len());
    for i in 0..2 {
        let day = lit[0].1[i];
        assert!(day > 0.1 && lit[4].1[i] < 0.1 * day, "{lit:?}");
        assert!((lit[5].1[i] / day - 1.).abs() > 0.02, "{lit:?}");
        assert!((lit[6].1[i] / day - 1.).abs() < 0.02, "{lit:?}");
        assert!(
            lit[..4].iter().all(|f| (f.1[i] / day - 1.).abs() < 0.02),
            "{lit:?}"
        );
    }
    // A full deck leaves 0.60 to 0.75 of the direct sun. With the sun down the same light is the moon,
    // which the deck leaves alone, so a moon of these strengths brackets the shaded sun under one sky.
    let marker = ashfox_bevy_look::render::AshfoxLookSun {
        key: AssetKey::new("sky").unwrap(),
    };
    let sun = DirectionalLight::default();
    stage.push(a.world_mut().spawn((sun, Transform::IDENTITY, marker)).id());
    let [sky, low, shaded, high] =
        [(-1., 0.), (-1., 0.60), (1., 1.), (-1., 0.75)].map(|(up, lux)| {
            let mut plan = day.clone();
            (plan.sky.cloud_coverage, plan.sky.cloud_density) = (1., 4.);
            plan.sky.sun_dir[1] = plan.sky.sun_dir[1].abs() * up;
            plan.sun.illuminance_lux *= lux;
            publish(&mut a, &plan);
            (0..8).for_each(|_| pump(&mut a));
            let (tx, rx) = std::sync::mpsc::channel();
            let mut shot = a.world_mut().spawn(Screenshot::image(target.clone()));
            shot.observe(move |s: On<ScreenshotCaptured>| {
                let lit = s.image.get_color_at(16, 32).unwrap().to_linear().to_vec3();
                let _ = tx.send(lit.element_sum());
            });
            let mut frames = (0..8).map(|_| pump(&mut a));
            frames.find_map(|_| rx.try_recv().ok()).unwrap()
        });
    assert!(
        sky + 0.1 < low && (low..=high).contains(&shaded),
        "{sky} {low} {shaded} {high}"
    );
    let w = a.world_mut();
    stage.into_iter().for_each(|e| {
        w.despawn(e);
    });
    w.insert_resource(bevy::light::GlobalAmbientLight::default());
    let image = Image::new_target_texture(4, 4, TextureFormat::Rgba8UnormSrgb, None);
    let image: Handle<Image> = w.add_asset(image);
    let at = Transform::from_xyz(0.0, 5.0, 0.0).looking_at(Vec3::ZERO, Vec3::Z);
    let into = (RenderTarget::from(image.clone()), at, Tonemapping::None);
    let eye = (Camera3d::default(), DepthPrepass, Sst::default(), into);
    let eye = w.spawn(eye).id();
    w.get_mut::<Camera3d>(eye).unwrap().depth_texture_usages.0 |=
        bevy::render::render_resource::TextureUsages::TEXTURE_BINDING.bits();
    let mut bed = StandardMaterial::from_color(Color::linear_rgb(0.5, 0.5, 0.5));
    bed.unlit = true;
    let bed: Handle<StandardMaterial> = w.add_asset(bed);
    let mut clear = Ext::material(default(), default());
    let p = &mut clear.extension.params;
    p.sun_color = default();
    let mut water = clear.clone();
    let (k, p) = (
        Vec3::new(0.62, 0.28, 0.24),
        &mut water.extension.params.bodies[1],
    );
    (p.extinction_rgb, p.shore_extinction_rgb) = (k, k);
    let mut hot = clear.clone();
    hot.extension.params.bodies[1].min_surface_alpha = 1.;
    hot.extension.params.bodies[1].emission = Vec3::X * 10000.;
    let [water, clear, hot]: [Handle<Water>; 3] = [water, clear, hot].map(|m| w.add_asset(m));
    let plane = w.add_asset(Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(9.0))));
    let below = Transform::from_xyz(0.0, -1.0, 0.0);
    w.spawn((Mesh3d(plane.clone()), MeshMaterial3d(bed), below));
    let half = |x: f32, heading: f32, body: f32, depth: f32| {
        Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(4.0)))
            .translated_by(Vec3::X * x)
            .with_inserted_attribute(Mesh::ATTRIBUTE_UV_1, vec![[heading, body]; 4])
            .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, vec![[depth, 0., 0., 0.]; 4])
    };
    let mut both = half(4.0, 0.5, 0., 16.);
    both.merge(&half(-4.0, 1., 1., 256.)).unwrap();
    let water_mesh = w.add_asset(both);
    let top = w.spawn((Mesh3d(water_mesh), MeshMaterial3d(water))).id();
    let shot = |a: &mut App| {
        (0..8).for_each(|_| pump(a));
        let (tx, rx) = std::sync::mpsc::channel();
        let mut shot = a.world_mut().spawn(Screenshot::image(image.clone()));
        shot.observe(move |s: On<ScreenshotCaptured>| {
            let _ =
                tx.send([1, 2].map(|x| s.image.get_color_at(x, 2).unwrap().to_linear().to_vec3()));
        });
        let mut frames = (0..8).map(|_| pump(a));
        frames
            .find_map(|_| rx.try_recv().ok())
            .expect("missing offscreen crop")
    };
    let [shallow, c] = shot(&mut a);
    assert!(c.x < 0.7 * c.y && c.y < c.z, "{shallow} {c}");
    a.world_mut().entity_mut(top).insert(MeshMaterial3d(hot));
    let [same, glow] = shot(&mut a);
    assert_eq!(same, shallow);
    assert!(glow.x > c.x && glow.y < c.y, "{glow} {c}");
    a.world_mut().entity_mut(top).insert(MeshMaterial3d(clear));
    let [left, clear] = shot(&mut a);
    assert_eq!(left, shallow);
    // At grazing incidence, a third of the grey bed gives way to the black environment.
    let tilt = Transform::from_xyz(0., 0.4, 2.).looking_at(Vec3::ZERO, Vec3::Y);
    let lens = Projection::Perspective(PerspectiveProjection {
        fov: 0.1,
        ..default()
    });
    a.world_mut().entity_mut(eye).insert((tilt, lens));
    let angled = shot(&mut a)[1];
    assert!(angled.x < 0.8 * clear.x, "{angled} {clear}");
    let wide = (at, Projection::default());
    a.world_mut().entity_mut(eye).insert(wide).remove::<Sst>();
    let no_input = shot(&mut a)[1];
    a.world_mut().entity_mut(top).insert(Visibility::Hidden);
    let dry = shot(&mut a)[1];
    assert!((clear - dry * 0.98).abs().max_element() < 0.01 && no_input == dry);

    // One box seen through the surface, in one line of pixels beside the stage. The rows are those
    // of a ray bent by Snell's law: eye, pitch, slope, box (height, distance), post, first and last.
    let line = Image::new_target_texture(4, 256, TextureFormat::Rgba8UnormSrgb, None);
    let line: Handle<Image> = a.world_mut().add_asset(line);
    let fish = |step: f32| [-1.6, -1.2, 6. - step, 7. - step];
    let mut before = ([0; 2], [0; 2]);
    for (i, (height, pitch, slope, [low, high, from, to], post, rows)) in [
        (3., -0.45, -0.15, fish(0.), -2.5, [132, 153]),
        // The same after steps of 2 cm.
        (3., -0.45, -0.15, fish(0.02), -2.5, [133, 154]),
        (3., -0.45, -0.15, fish(0.04), -2.5, [133, 154]),
        (1., -0.3, 0., [-1.6, -1., 12., 15.], 50., [77, 82]),
        (0.1, -0.3, 0., fish(0.), 50., [64, 64]),
        (-0.5, 0.6, 0., [1.2, 1.6, 2., 2.6], 50., [35, 69]),
        (3., -0.45, 0., [-4., -3.2, 6., 7.], 50., [160, 192]),
        (3., -0.45, 0., [-4., 1., 6., 6.4], 50., [95, 192]),
    ]
    .into_iter()
    .enumerate()
    {
        let w = a.world_mut();
        let plane = |tilt| Mesh::from(Plane3d::new(Vec3::new(0., 1., tilt), Vec2::splat(40.)));
        let boxed = |y: f32, z: f32| Mesh::from(Cuboid::new(9., y, z));
        let middle = Vec3::new(0., low + high, -from - to) / 2.;
        let bottom = (plane(slope), LinearRgba::GREEN, Vec3::Y * -4.);
        let target = (boxed(high - low, to - from), LinearRgba::RED, middle);
        let rail = (boxed(0.3, 0.2), LinearRgba::BLUE, Vec3::new(0., 0.3, post));
        let mut all = vec![];
        for (mesh, color, at) in [bottom, target, rail] {
            let mut paint = StandardMaterial::from_color(color);
            paint.unlit = true;
            paint.cull_mode = None;
            let look = MeshMaterial3d::<StandardMaterial>(w.add_asset(paint));
            let at = Transform::from_translation(at + Vec3::X * 1000.);
            let mesh = Mesh3d(w.add_asset(mesh));
            all.push(w.spawn((mesh, look, at)).id());
        }
        let mut still = Ext::material(default(), default());
        still.extension.params.sun_color = default();
        still.base.cull_mode = None;
        let face = plane(0.);
        let at = face.attribute(Mesh::ATTRIBUTE_POSITION).unwrap();
        let depth = at.as_float3().unwrap().iter();
        let depth: Vec<_> = depth
            .map(|p| [64. * (4. + slope * p[2]), 0., 0., 0.])
            .collect();
        let face = face
            .with_inserted_attribute(Mesh::ATTRIBUTE_UV_1, vec![[0., 0.]; depth.len()])
            .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, depth);
        let face = (
            Mesh3d(w.add_asset(face)),
            MeshMaterial3d::<Water>(w.add_asset(still)),
        );
        all.push(w.spawn((face, Transform::from_xyz(1000., 0., 0.))).id());
        let turn = Quat::from_rotation_x(pitch);
        let pose = Transform::from_xyz(1000., height, 0.).with_rotation(turn);
        let lens = Projection::Perspective(PerspectiveProjection {
            fov: std::f32::consts::FRAC_PI_3,
            ..default()
        });
        let camera = w.get::<Camera3d>(eye).unwrap().clone();
        let view = (camera, DepthPrepass, Sst::default(), Msaa::Off);
        let into = (RenderTarget::from(line.clone()), Tonemapping::None);
        all.push(w.spawn((view, into, pose, lens)).id());
        (0..8).for_each(|_| pump(&mut a));
        let (tx, rx) = std::sync::mpsc::channel();
        let mut shot = a.world_mut().spawn(Screenshot::image(line.clone()));
        shot.observe(move |s: On<ScreenshotCaptured>| {
            let red = |y: &u32| {
                let c = s.image.get_color_at(1, *y).unwrap().to_linear();
                c.red > 0.02 && c.red > 2. * c.green
            };
            let _ = tx.send((0..256).filter(red).collect::<Vec<u32>>());
        });
        let mut frames = (0..8).map(|_| pump(&mut a));
        let seen = frames.find_map(|_| rx.try_recv().ok()).unwrap();
        let (first, last) = (seen[0], seen[seen.len() - 1]);
        let whole = (last - first) as usize + 1 == seen.len();
        assert!(
            whole && first.abs_diff(rows[0]) <= 2 && last.abs_diff(rows[1]) <= 2,
            "{height} {slope} {low} {post}: {seen:?} for {rows:?}"
        );
        let now = [first, last];
        let jump = |n: usize| now[n].abs_diff(before.0[n]) <= rows[n].abs_diff(before.1[n]) + 2;
        assert!(
            !(1..3).contains(&i) || jump(0) && jump(1),
            "{before:?} {now:?}"
        );
        before = (now, rows);
        all.into_iter().for_each(|id| {
            a.world_mut().despawn(id);
        });
    }

    // Calm water reflecting a high bank across all four viewport edges and one corner.
    use std::f32::consts::{FRAC_PI_2, FRAC_PI_3, FRAC_PI_4, PI};
    let w = a.world_mut();
    let sq = Image::new_target_texture(128, 128, TextureFormat::Rgba8UnormSrgb, None);
    let sq: Handle<Image> = w.add_asset(sq);
    let flat = Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(40.)));
    let n = flat.count_vertices();
    let wat = flat
        .clone()
        .with_inserted_attribute(Mesh::ATTRIBUTE_UV_1, vec![[0., 0.]; n])
        .with_inserted_attribute(Mesh::ATTRIBUTE_COLOR, vec![[256., 0., 0., 0.]; n]);
    let mut still = Ext::material(default(), default());
    still.extension.params.sun_color = default();
    let unlit = |c: LinearRgba| StandardMaterial { base_color: c.into(), unlit: true, ..default() };
    let (m0, m1, m2) = (w.add_asset(flat), w.add_asset(Cuboid::new(30., 20., 1.)), w.add_asset(wat));
    let (k0, k1, k2): (Handle<StandardMaterial>, Handle<StandardMaterial>, Handle<Water>) = (
        w.add_asset(unlit(LinearRgba::BLACK)),
        w.add_asset(unlit(LinearRgba::WHITE)),
        w.add_asset(still),
    );
    let lens = PerspectiveProjection { fov: FRAC_PI_3, aspect_ratio: 1., ..default() };
    let cam = (w.get::<Camera3d>(eye).unwrap().clone(), DepthPrepass, Sst::default(), Msaa::Off);
    let cam_e = w.spawn((cam, RenderTarget::from(sq.clone()), Tonemapping::None, Projection::Perspective(lens))).id();
    let at_x = |y, z| Transform::from_xyz(2000., y, z);
    let stage = [
        cam_e,
        w.spawn((Mesh3d(m0), MeshMaterial3d(k0), at_x(-4., 0.))).id(),
        w.spawn((Mesh3d(m1), MeshMaterial3d(k1), at_x(10., -4.))).id(),
        w.spawn((Mesh3d(m2), MeshMaterial3d(k2), at_x(0., 0.))).id(),
    ];
    for (name, roll) in [("top", 0.0_f32), ("bottom", PI), ("left", -FRAC_PI_2), ("right", FRAC_PI_2), ("corner", FRAC_PI_4)] {
        let pose = at_x(1.5, 6.).looking_at(Vec3::new(2000., 0.5, 0.), Vec3::Y) * Transform::from_rotation(Quat::from_rotation_z(roll));
        a.world_mut().entity_mut(cam_e).insert(pose);
        (0..8).for_each(|_| pump(&mut a));
        let (tx, rx) = std::sync::mpsc::channel();
        a.world_mut().spawn(Screenshot::image(sq.clone())).observe(move |s: On<ScreenshotCaptured>| {
            let sc = roll.sin().abs().max(roll.cos().abs());
            let line: Vec<f32> = (0..56).map(|k| {
                let x = (64. - (roll.sin() / sc) * (k + 6) as f32).round().clamp(0., 127.) as u32;
                let y = (64. + (roll.cos() / sc) * (k + 6) as f32).round().clamp(0., 127.) as u32;
                let c = s.image.get_color_at(x, y).unwrap().to_linear();
                0.2126 * c.red + 0.7152 * c.green + 0.0722 * c.blue
            }).collect();
            let _ = tx.send(line);
        });
        let line = (0..8).map(|_| pump(&mut a)).find_map(|_| rx.try_recv().ok()).unwrap();
        let z = line.iter().position(|&v| v < 0.002).unwrap_or(0);
        let pre = if z >= 8 { line[z - 8] } else { 0. };
        let drop = if z >= 8 { line[z - 8..=z].windows(2).map(|w| w[0] - w[1]).fold(0.0_f32, f32::max) } else { 1. };
        assert!(z >= 10 && pre > 0.02 && *line.last().unwrap() < 0.002 && drop < pre * 0.45, "{name}: z={z} pre={pre:.4} drop={drop:.4}");
    }
    stage.into_iter().for_each(|id| { a.world_mut().despawn(id); });

    // Both the texel and tint exceed the cutoff, but their product leaves the bed visible.
    use bevy::render::render_resource::{Extent3d, TextureDimension};
    let w = a.world_mut();
    let mut canopy = half(0., 0., 0., 1.);
    canopy.generate_tangents().unwrap();
    let mut leaf = AshfoxWetMaterial::default();
    leaf.base.alpha_mode = AlphaMode::Mask(0.6);
    leaf.base.base_color = Color::linear_rgba(1., 0., 0., 0.7);
    leaf.base.unlit = true;
    leaf.extension.layers.uv_scale = 1.;
    leaf.extension.layer_base = Some(w.add_asset(Image::new_fill(
        Extent3d {
            depth_or_array_layers: 2,
            ..default()
        },
        TextureDimension::D2,
        &[255, 255, 255, 192],
        TextureFormat::Rgba8UnormSrgb,
        default(),
    )));
    let canopy = Mesh3d(w.add_asset(canopy));
    let leaf = MeshMaterial3d::<AshfoxWetMaterial>(w.add_asset(leaf));
    let mask = w.spawn((canopy, leaf)).id();
    assert_eq!(shot(&mut a)[1], dry);
    a.world_mut().despawn(mask);

    use bevy::camera::visibility::{CascadesVisibleEntities, CubemapVisibleEntities};
    use bevy::light::{DirectionalLightShadowMap, NotShadowCaster, PointLightShadowMap};
    use impact_lights::{
        FixtureCaster, LightInstance::*, LightOwnerId, RegionalLamp, RegionalLamps,
    };
    let w = a.world_mut();
    w.insert_resource(PointLightShadowMap { size: 128 });
    w.insert_resource(DirectionalLightShadowMap { size: 128 });
    // A mixed shell and a ceiling model share one slot. Leave the peer in every cube.
    let mut plan = pr("room", ATMO.as_bytes(), Some("night")).unwrap();
    plan.shadowed_point_lights = 1;
    let key = plan.source_key.clone();
    w.resource_mut::<AshfoxLookRegistry>().set(plan).unwrap();
    let look = render::AshfoxLookCamera { key: key.clone() };
    let rig = w
        .spawn((Visibility::Inherited, Transform::IDENTITY, look))
        .id();
    let light = DirectionalLight {
        shadow_maps_enabled: true,
        illuminance: 1.,
        ..default()
    };
    let dir = Transform::from_xyz(0., 5., 4.).looking_at(Vec3::ZERO, Vec3::Y);
    let sun = w.spawn((light, dir)).id();
    let block = Mesh3d(w.add_asset(Mesh::from(Cuboid::from_size(Vec3::splat(0.8)))));
    let white = MeshMaterial3d::<StandardMaterial>(w.add_asset(StandardMaterial::default()));
    let receiver = w.spawn((Mesh3d(plane.clone()), white.clone())).id();
    let owners = [
        LightOwnerId(Cell(rig, [1, 2, 2]), 0),
        LightOwnerId(Placement(1, "ceiling".into()), 1),
    ];
    let pos = [Vec3::new(-1.5, 2., 2.), Vec3::new(1.5, 2., 2.)];
    let cube = |p| (block.clone(), white.clone(), Transform::from_translation(p));
    let other = FixtureCaster(LightOwnerId(owners[1].0.clone(), 0));
    let peer = w.spawn((cube(Vec3::new(-2.4, 2., 2.)), other)).id();
    let cages = [0, 1].map(|i| {
        w.spawn((cube(pos[i]), FixtureCaster(owners[i].clone())))
            .id()
    });
    let rev = option_env!("GITHUB_SHA").unwrap_or("local");
    for (frame, i) in [1, 0, 1].into_iter().enumerate() {
        let head = |j: usize| {
            let input = serde_json::from_value(serde_json::json!({
                "id":"lamp", "position":[0,0,0], "color":"#ffffff", "radius":8, "intensity":400,
                "appearance":{"id":"street","weight":1+j,"halo":false},"shadow":true,
                "members":[{"id":"lamp","target":j}],"sourceKind":"poi"
            }))
            .unwrap();
            let lamp = RegionalLamp::outdoor(&input).unwrap();
            (pos[j], owners[j].clone(), lamp.into(), true)
        };
        a.world_mut().entity_mut(rig).insert(RegionalLamps {
            key: key.clone(),
            heads: (0..=i).map(head).collect(),
        });
        for (view, rot) in [
            ("floor", Quat::IDENTITY),
            ("wall", Quat::from_rotation_x(std::f32::consts::FRAC_PI_2)),
        ] {
            let w = a.world_mut();
            let turn = Transform::from_rotation(rot);
            w.entity_mut(eye).insert(turn * at);
            w.entity_mut(receiver).insert(turn);
            let actual = shot(&mut a);
            let at = format!("Bevy {rev} switch {view} frame {frame} owner {i} crop {actual:?}");
            let w = a.world_mut();
            let mut q = w.query::<(&PointLight, &Transform, &CubemapVisibleEntities)>();
            let mut slots = q.iter(w).filter(|(l, ..)| l.shadow_maps_enabled);
            let (_, t, faces) = slots.next().unwrap();
            assert!(slots.next().is_none());
            assert_eq!(t.translation, pos[i], "{at}");
            let casts = |id| faces.iter().any(|f| f.entities.contains(&id));
            assert_eq!(
                [cages[i], cages[1 - i], peer, receiver].map(casts),
                [false, true, true, true],
                "{at}"
            );
            let sun = w.get::<CascadesVisibleEntities>(sun).unwrap();
            let mut faces = sun.entities.values().flatten();
            assert!(faces.any(|f| f.entities.contains(&cages[i])), "{at}");
            w.entity_mut(cages[i]).insert(NotShadowCaster);
            let clear = shot(&mut a);
            assert!(
                actual.iter().all(|p| p.is_finite() && p.x > 0.),
                "{at} expected light"
            );
            assert_eq!(actual, clear, "{at} expected self-free");
            a.world_mut()
                .entity_mut(cages[i])
                .remove::<NotShadowCaster>();
        }
    }
    for id in [sun, receiver, rig, peer, cages[0], cages[1]] {
        a.world_mut().despawn(id);
    }
    // Classify a single pixel centre at the sill and tread boundaries.
    a.world_mut().entity_mut(eye).insert((at, Msaa::Off));
    a.world_mut().entity_mut(top).insert(Mesh3d(plane));
    let shot = |a: &mut App| shot(a)[1];
    // Same offscreen eye and linear readback. An unshadowed street point must
    // not illuminate a sealed floor, even when no local shadow slot is free.
    use ashfox_bevy_look::{interiors::RoomLighting, render::AshfoxLookSceneRoot};
    use bevy::{
        gltf::GltfMaterialName,
        world_serialization::{WorldAsset, WorldAssetRoot},
    };
    let w = a.world_mut();
    let mut plan = pr("room", ATMO.as_bytes(), Some("noon")).unwrap();
    plan.shadowed_point_lights = 0;
    let key = plan.source_key.clone();
    w.resource_mut::<AshfoxLookRegistry>().set(plan).unwrap();
    let root = w.add_asset(WorldAsset { world: default() });
    let owner = w
        .spawn((
            WorldAssetRoot(root),
            AshfoxLookSceneRoot { key: key.clone() },
        ))
        .id();
    let wall: Handle<StandardMaterial> = w.add_asset(StandardMaterial::default());
    w.entity_mut(top).remove::<MeshMaterial3d<Water>>().insert((
        ChildOf(owner),
        Visibility::Inherited,
        MeshMaterial3d(wall.clone()),
        GltfMaterialName("wall".into()),
    ));
    w.spawn((
        PointLight {
            intensity: 100000.,
            ..default()
        },
        Transform::from_xyz(0., 4., 0.),
    ));
    let pane = w
        .spawn((
            ChildOf(owner),
            GltfMaterialName("renamed".into()),
            MeshMaterial3d(wall.clone()),
            bevy::gltf::GltfMaterialExtras {
                value: r##"{"ashfoxBackingRoom":"hall"}"##.into(),
            },
        ))
        .id();
    let mut face = Mesh::from(Plane3d::new(Vec3::Y, Vec2::splat(3.)));
    face.insert_attribute(Mesh::ATTRIBUTE_UV_1, vec![[1., 0.]; face.count_vertices()]);
    let fire: Handle<StandardMaterial> = w.add_asset(StandardMaterial {
        emissive: LinearRgba::rgb(200., 0., 0.),
        ..default()
    });
    let face = Mesh3d(w.add_asset(face));
    let flame = w
        .spawn((
            ChildOf(owner),
            face,
            Transform::from_xyz(0., 0.5, 0.),
            Visibility::Hidden,
            MeshMaterial3d(fire),
            GltfMaterialName("face".into()),
            bevy::gltf::GltfMaterialExtras {
                value: r#"{"ashfoxEmissionOnly":{"gain":3}}"#.into(),
            },
            ashfox_bevy_look::interiors::FixtureSurface {
                building: owner,
                sources: vec![Some(1)],
            },
        ))
        .id();
    let [sealed, partial, open] = [0, 512, 1024].map(|area| {
        let blocks = if area == 512 {
            vec![[32, 8, -16, 48, 24, 0], [32, 24, -16, 48, 40, 0]]
        } else {
            vec![]
        };
        let mut inside: ashfox_bevy_foundation::regional::RegionalInterior = serde_json::from_value(serde_json::json!({
            "origin":[0,0,0],"shell":true,"rooms":[{
                "id":"hall","acousticSpace":"stone_hall","clear":[-32,0,-32,32,48,32],
                "slab":{"owner":"hall","box":[-32,-16,-32,32,0,32]},
                "walls":[],"ceiling":[],"occluders":[],"adjacent":[],"emitters":[],
                "openings":[{"id":"glass","side":"east","outward":[1,0,0],"kind":"window",
                "rect":[32,8,-16,48,40,16],"clearArea":area,"revealSplit":0.5,"beyond":"exterior",
                "transmits":area>0,"blockers":blocks}]
            }]
        }))
        .unwrap();
        a.world_mut()
            .entity_mut(owner)
            .insert(RoomLighting::new(key.clone(), &inside, &[], 1.));
        if area == 0 {
            let mut lamps = ["light_6_1_4", "switch"].map(|id| serde_json::from_value(serde_json::json!({
                "id":id,"members":[{"id":id,"target":usize::from(id == "switch")}],"sourceKind":"building","appearance":{"id":"interior","weight":1,"halo":true},"position":[0,2,0],
                "color":"#ffffff","room":"hall","intensity":1800,"radius":8
            })).unwrap());
            inside.rooms[0].emitters.push(serde_json::from_value(serde_json::json!({
                "id":"switch","at":[0,32,0],"defaultOn":false
            })).unwrap());
            let mut placed = RoomLighting::new(key.clone(), &inside, &lamps, 1.);
            assert!(!placed.set_emitter("light_6_1_4", false));
            let [one, two, again] = [None,Some(true),Some(false)].map(|on| {
                if let Some(on) = on { assert!(placed.set_emitter("switch", on)); }
                a.world_mut().entity_mut(owner).insert(placed.clone());
                shot(&mut a).z
            });
            assert!(one > 0. && one == again && (two/one-2.).abs()<0.06, "{one} {two} {again}");
            let fixed = placed.source(0).unwrap();
            let switched = placed.source(1).unwrap();
            placed.install_lights(lamps[1..].to_vec(), &[]);
            assert!(!placed.powered(fixed) && !placed.powered(switched));
            assert!(placed.set_emitter("switch", true) && placed.powered(switched));
            placed.install_lights(lamps.to_vec(), &[0]);
            assert_eq!(placed.source(0), Some(fixed));
            assert!(!placed.powered(fixed) && placed.powered(switched));
            placed.install_lights(lamps.to_vec(), &[]);
            assert!(placed.powered(fixed) && placed.powered(switched));
            a.world_mut().entity_mut(flame).insert(Visibility::Inherited);
            let [off, on, lit] = [0., 1800., 3600.].map(|power| {
                lamps[0].intensity = if power == 0. { 1800. } else { power };
                let mut lights = RoomLighting::new(key.clone(), &inside, &lamps, 1.);
                if power > 0. { assert!(lights.set_emitter("switch", true)); }
                a.world_mut().entity_mut(owner).insert(lights);
                shot(&mut a)
            });
            let red = 600. * Exposure::default().exposure();
            assert!(off.z == one && on == lit && (on.x - red).abs() < 0.01 && on.z == 0., "{off} {on} {lit}");
            a.world_mut().despawn(flame);
            lamps[0].intensity = 1800.;
            let mut next = inside.rooms[0].clone();
            next.id = "next".into();
            next.clear = [48,0,-32,112,48,32];
            next.openings.clear();
            next.emitters.clear();
            lamps[0].room = Some(next.id.clone());
            lamps[0].position[0] = 3.5;
            let door = &mut inside.rooms[0].openings[0];
            door.beyond = next.id.clone();
            door.transmits = true;
            door.clear_area = 1024;
            inside.rooms.push(next);
            a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &inside, &lamps, 1.));
            let bounce = shot(&mut a).z;
            assert!(bounce > 0. && bounce < one, "{bounce} {one}");
            a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &inside, &[], 1.));
        }
        if area == 1024 {
            // Centre the readback exactly on the boundary, then sample either side.
            use ashfox_bevy_foundation::regional::OpeningKind;
            a.world_mut().entity_mut(eye).insert(Projection::Orthographic(OrthographicProjection::default_3d()));
            a.world_mut().get_mut::<Camera>(eye).unwrap().viewport = Some(bevy::camera::Viewport {
                physical_position: UVec2::ONE, physical_size: UVec2::splat(3), ..default()
            });
            let mut empty = inside.clone();
            empty.rooms[0].clear = [-64,0,-32,-12,48,32];
            empty.rooms[0].openings.clear();
            a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &empty, &[], 1.));
            let street = shot(&mut a).z;
            for (kind, sign, yaw) in [(OpeningKind::Door, 1, 0.), (OpeningKind::Window, -1, std::f32::consts::FRAC_PI_2)] {
                let mut facade = inside.clone();
                let room = &mut facade.rooms[0];
                room.clear = if sign > 0 { [-64,0,-32,-12,48,32] } else { [12,0,-32,64,48,32] };
                let op = &mut room.openings[0];
                op.kind = kind;
                op.outward = [sign,0,0];
                op.rect = if sign > 0 { [-12,-2,-24,4,32,24] } else { [-4,-2,-24,12,32,24] };
                let [outer, edge, inner] = [0.2,0.75,0.8].map(|split| {
                    facade.rooms[0].openings[0].reveal_split = split;
                    a.world_mut().entity_mut(owner).insert((Transform::from_rotation(Quat::from_rotation_y(yaw)),
                        RoomLighting::new(key.clone(), &facade, &[], 1.)));
                    shot(&mut a).z
                });
                assert!(outer == street && edge == street && inner != street, "sign {sign}: {street} {outer} {edge} {inner}");
            }
            a.world_mut().entity_mut(eye).insert(Projection::default());
            a.world_mut().get_mut::<Camera>(eye).unwrap().viewport = None;
            a.world_mut().entity_mut(owner).insert(Transform::IDENTITY);
            // The sampled floor lies on the sill between two clear boxes.
            let mut left = inside.rooms[0].clone();
            left.clear = [-64,0,-32,-16,48,32];
            let mut right = left.clone();
            right.id = "other".into();
            right.clear = [16,0,-32,64,48,32];
            let door = &mut left.openings[0];
            door.rect = [-16,-2,-24,16,32,24];
            door.beyond = right.id.clone();
            let back = &mut right.openings[0];
            back.rect = door.rect;
            back.outward = [-1,0,0];
            back.beyond = left.id.clone();
            let lamp = serde_json::from_value(serde_json::json!({
                "id":"bulb","members":[{"id":"bulb","target":0}],"sourceKind":"building","appearance":{"id":"interior","weight":1,"halo":true},"position":[-2,2,0],
                "color":"#ffffff","room":"hall","intensity":1800,"radius":8
            })).unwrap();
            let mut pair = inside.clone();
            pair.rooms = vec![left,right];
            // The same lit design above and next door must not own this opening.
            let adjacent = [(0.,3.), (8.,0.)].map(|(x,y)| a.world_mut().spawn((
                RoomLighting::new(key.clone(), &pair, std::slice::from_ref(&lamp), 1.),
                Transform::from_xyz(x,y,0.),
            )).id());
            let [dark, lit, reversed, blocked, outside] = [0,1,2,3,4].map(|step| {
                if step == 2 { pair.rooms.reverse(); }
                if step == 3 { pair.rooms[1].openings[0].blockers.push([-16,0,-24,16,16,24]); }
                if step == 4 { pair.rooms.iter_mut().for_each(|r| r.openings.clear()); }
                let lamps = if (1..=3).contains(&step) { std::slice::from_ref(&lamp) } else { &[] };
                a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &pair, lamps, 1.));
                shot(&mut a).z
            });
            for id in adjacent { a.world_mut().despawn(id); }
            assert!(dark == 0. && lit > dark && lit == reversed && blocked == outside && outside > 0.,
                "{dark} {lit} {reversed} {blocked} {outside}");
            // The upward-facing lip in a stair cut belongs to the upper room.
            pair.rooms[0].clear = [-32,-48,-32,32,-16,32];
            pair.rooms[1].clear = [-32,16,-32,32,48,32];
            let mut stair = inside.rooms[0].openings[0].clone();
            stair.kind = ashfox_bevy_foundation::regional::OpeningKind::Stair;
            stair.outward = [0,1,0];
            stair.beyond = pair.rooms[1].id.clone();
            stair.rect = [-24,-16,-24,24,16,24];
            pair.rooms[0].openings.push(stair);
            let mut above = lamp;
            above.position = [0.,2.,0.];
            // Keep the lit tread distinct from the street after 8-bit quantization.
            above.intensity = 900.;
            let [off,on] = [false,true].map(|on| {
                let lamps = if on { std::slice::from_ref(&above) } else { &[] };
                a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &pair, lamps, 1.));
                shot(&mut a).z
            });
            assert!(off == 0. && on > off, "{off} {on}");
            // Move the aperture aside and put the sampled face on the tread.
            let [clear, covered, absent] = [0,1,2].map(|step| {
                let cut = &mut pair.rooms[0].openings[0];
                cut.rect = [16,-16,-24,24,16,24];
                cut.recesses = Some(if step == 2 { vec![] } else { vec![[-16,0,-16,16,16,16]] });
                // The flight spans the ray, but only its middle step can block it.
                cut.treads = Some(vec![
                    [-24,0,-16,-16,4,16], [16,4,-16,24,8,16],
                    if step == 1 { [-16,8,-16,16,12,16] } else { [-16,-8,-16,16,0,16] },
                    [-24,12,-16,-16,16,16], [16,16,-16,24,20,16],
                ]);
                a.world_mut().entity_mut(owner).insert(RoomLighting::new(
                    key.clone(), &pair, std::slice::from_ref(&above), 1.,
                ));
                shot(&mut a).z
            });
            assert!(clear == on && covered == absent && clear != absent, "stair {on} vs {clear} {covered} {absent}, street {street}");
            a.world_mut().entity_mut(owner).insert(RoomLighting::new(key.clone(), &inside, &[], 1.));
        }
        let floor = shot(&mut a).z;
        let w = a.world();
        let handle = &w.get::<MeshMaterial3d<post::AshfoxAirMaterial>>(pane).unwrap().0;
        let backing = w
            .resource::<Assets<post::AshfoxAirMaterial>>()
            .get(handle)
            .unwrap();
        [floor, backing.base.emissive.blue]
    });
    for i in 0..2 {
        assert!(
            sealed[i] == 0. && partial[i] > sealed[i] && open[i] > partial[i],
            "{sealed:?} {partial:?} {open:?}"
        );
    }

    a.world_mut().entity_mut(owner).remove::<RoomLighting>();
    use bevy::{camera::Exposure, pbr::ScreenSpaceAmbientOcclusion as Ssao};
    let meter = a
        .world_mut()
        .spawn((
            ashfox_bevy_look::render::AshfoxLookCamera { key: key.clone() },
            GlobalTransform::from_xyz(0., 1., 0.),
            Exposure::default(),
            Msaa::default(),
        ))
        .id();
    let publish = |a: &mut App, p| a.world_mut().resource_mut::<AshfoxLookRegistry>().set(p);
    let [off, steady, flicker, pair] = [(0, 0., 1), (1800, 0., 1), (1800, 1., 1), (1800, 0., 2)]
        .map(|(intensity, flicker, count)| {
            let mut scene: Value = serde_json::from_str(ATMO).unwrap();
            let lamps: Vec<_> = (0..count)
                .map(|id| {
                    serde_json::json!({
                        "id":id.to_string(),"room":"hall","position":[0,2,0],"color":"#ffffff",
                        "radius":8,"intensity":intensity,"flicker":flicker,
                        "enclosure":{"min":[-2,0,-2],"max":[2,3,2]}
                    })
                })
                .collect();
            scene["worldState"]["interiorLights"] = lamps.into();
            if count == 2 {
                for path in ["/position/1", "/radius", "/intensity", "/flicker"] {
                    let mut invalid = scene.clone();
                    *invalid["worldState"]["interiorLights"][1]
                        .pointer_mut(path)
                        .unwrap() = 1e39.into();
                    assert!(
                        matches!(pr("room", invalid.to_string().as_bytes(), Some("noon")),
                        Err(LookError::NonFiniteLight(id)) if id == "1")
                    );
                }
                let mut invalid = scene.clone();
                invalid["worldState"]["interiorLights"][1]["enclosure"]["max"][0] = 1e39.into();
                assert!(
                    matches!(pr("room", invalid.to_string().as_bytes(), Some("noon")),
                    Err(LookError::UnresolvedRoom(id)) if id == "1")
                );
            }
            let plan = pr("room", scene.to_string().as_bytes(), Some("noon")).unwrap();
            publish(&mut a, plan).unwrap();
            shot(&mut a).z
        });
    assert!(
        off == 0.
            && steady > 0.
            && (flicker / steady - 0.5).abs() < 0.04
            && (pair / steady - 2.).abs() < 0.06,
        "{off} {steady} {flicker} {pair}"
    );

    a.insert_resource(ManualDuration(std::time::Duration::from_millis(200)));
    (0..20).for_each(|_| a.update());
    let w = a.world();
    let registry = w.resource::<AshfoxLookRegistry>();
    let base = registry.get(&key).unwrap().exposure.ev100;
    // 80 m² total, 16 m² floor. Both lamps contribute to one diffuse field.
    let lux = 3600. * 4. * std::f32::consts::PI / (80. - 64. * 0.45 - 16. * 0.30);
    let exposure = registry.get(&key).unwrap().exposure;
    let expected = ((lux / (1.2 * std::f32::consts::PI)).log2() - exposure.exposure_ev as f32)
        .clamp(exposure.limits[0], exposure.limits[1]);
    assert!((w.get::<Exposure>(meter).unwrap().ev100 - expected).abs() < 0.001);

    assert!(w.get::<Ssao>(meter).is_some());
    let mut plan = registry.get(&key).unwrap().clone();
    for (x, target) in [(4., base), (0., expected)] {
        a.world_mut().entity_mut(meter).insert((
            GlobalTransform::from_xyz(x, 1., 0.),
            ashfox_bevy_look::render::AshfoxLookCamera { key: key.clone() },
        ));
        a.update();
        assert!((a.world().get::<Exposure>(meter).unwrap().ev100 - target).abs() < 0.001);
    }
    let points = |a: &mut App| {
        let w = a.world_mut();
        w.query_filtered::<(Entity, &PointLight), With<render::AshfoxLookPointLight>>()
            .iter(w)
            .map(|(e, l)| (e, l.intensity))
            .collect::<Vec<_>>()
    };
    let bounds = plan.lights[1].enclosure.take();
    plan.revision = publish(&mut a, plan.clone()).unwrap();
    assert!((shot(&mut a).z / steady - 1.).abs() < 0.04);
    let native = points(&mut a);
    assert_eq!(native.len(), 1);
    for i in [0, 1] {
        let mut bad = plan.clone();
        bad.lights[i].flicker = f32::INFINITY;
        assert!(
            matches!(publish(&mut a, bad), Err(LookError::NonFiniteLight(id)) if id == i.to_string())
        );
    }
    let registry = a.world().resource::<AshfoxLookRegistry>();
    assert_eq!(registry.get(&key), Some(&plan));
    assert!((shot(&mut a).z / steady - 1.).abs() < 0.04);
    assert_eq!(points(&mut a), native);
    plan.lights[1].enclosure = bounds;
    plan.lights[1].intensity_lumens *= 0.5;
    assert_eq!(publish(&mut a, plan.clone()).unwrap(), plan.revision + 1);
    assert!((shot(&mut a).z / steady - 1.5).abs() < 0.06);
    assert!(points(&mut a).iter().all(|(_, power)| *power == 0.));
    plan.lights.clear();
    publish(&mut a, plan).unwrap();
    assert!(shot(&mut a).z > 0.);
    assert!(a.world().get::<Ssao>(meter).is_some());
    assert_eq!(a.world().get::<Msaa>(meter), Some(&Msaa::Off));
    assert!((a.world().get::<Exposure>(meter).unwrap().ev100 - base).abs() < 0.001);

    // A fully covering blended surface must hide fog on the wall behind it.
    let w = a.world_mut();
    w.entity_mut(eye).insert((
        Msaa::Sample4,
        Exposure { ev100: 0. },
        Transform::from_xyz(0., 5., 0.),
        post::AshfoxAerialAgxSettings {
            fog_color: Vec4::ONE,
            fog_params: Vec4::new(0.05, 0., 0., 0.),
            view_params: Vec4::new(0., 40., 1., 1.),
            ..default()
        },
    ));
    let mesh = w.get::<Mesh3d>(top).unwrap().clone();
    let at = |d: f32| {
        Transform::from_xyz(0., 5., -d)
            .with_scale(Vec3::splat(d))
            .with_rotation(Quat::from_rotation_x(std::f32::consts::FRAC_PI_2))
    };
    let red: Handle<post::AshfoxAirMaterial> = w.add_asset(post::AshfoxAirMaterial {
        extension: default(),
        base: StandardMaterial {
            base_color: Color::linear_rgb(1., 0., 0.),
            unlit: true,
            alpha_mode: AlphaMode::Blend,
            ..default()
        },
    });
    let pane = w.spawn((mesh.clone(), MeshMaterial3d(red), at(1.))).id();
    let wall = w.spawn((mesh, MeshMaterial3d(wall), at(8.))).id();
    let near = shot(&mut a);
    a.world_mut().entity_mut(wall).insert(at(94.));
    assert_eq!(near, shot(&mut a));
    a.world_mut().entity_mut(pane).insert(at(72.));
    assert!(shot(&mut a).z > near.z);
}

#[test]
fn colour_channels_share_the_law_and_one_instance_tag() {
    let rows: Vec<Value> =
        serde_json::from_str(include_str!("../../../spec/channels.vectors.json")).unwrap();
    let rgb = |hex: &Value| {
        let n = u32::from_str_radix(&hex.as_str().unwrap()[1..], 16).unwrap();
        [(n >> 16) as u8, (n >> 8) as u8, n as u8]
    };
    for row in rows {
        let five = |key: &str| std::array::from_fn(|i| rgb(&row[key][i]));
        assert_eq!(
            channels::recolor(five("from"), rgb(&row["to"])),
            five("tones")
        );
    }
    let tag = AshfoxTag::default().painted(7).coloured(3).sheltered(200);
    assert_eq!(tag.0, 1 << 31 | 3 << 20 | 7 << 8 | 200);
}
