//! Headless contract tests for `ashfox-bevy-look` (no GPU or window).

use LookDiagnostic::{MissingAtmosphereFallback, UnsupportedField};
use LookStage::{Dawn, GoldenHour, Night, Noon};
use ashfox_bevy_foundation::AssetKey;
use ashfox_bevy_look::*;
use bevy::math::DVec3;
use serde_json::Value;
use std::path::Path;

const ATMO: &str = r##"{"atmosphere":{"preset":"clear_day","sunElevationDeg":52,"sunAzimuthDeg":210,"sunKeyRgb":[1.0,1.01,1.04],"skyBounceRgb":[0.36,0.4,0.46],"groundBounceRgb":[125,128,120],"fogColor":"#d8e2ec","fogDensity":0.0024,"fogHeightFalloff":0.01,"clouds":{"altitude":220,"coverage":0.32,"density":1,"contrast":1},"valleyMist":{"altitude":20,"density":0.2},"weather":{"rain":0,"wetness":0,"puddleLevel":0,"rippleRate":0},"alpenglow":0.04,"mieHalo":0.36,"exposureEv":0.5,"grade":{"warmRgb":[255,220,180],"coolRgb":[160,190,230],"saturation":1.05},"blockLightRgb":[255,194,122],"nightEmissiveGain":1.0},"worldState":{"defaultStage":"noon","timeStages":[{"stage":"dawn","sunElevationDeg":8,"fogDensity":0.004},{"stage":"noon","sunElevationDeg":52},{"stage":"golden_hour","sunElevationDeg":12},{"stage":"night","sunElevationDeg":-16,"fogDensity":0.005}]}}"##;

fn k(s: &str) -> AssetKey {
    AssetKey::new(s).unwrap()
}

fn pl(j: &str, s: Option<LookStage>) -> Result<AshfoxLookPlan, LookError> {
    let e = EnvironmentEnergySource::default();
    plan_world_look_from_json(k("w"), j.as_bytes(), s, e)
}

#[test]
fn plan_math_stages_zero_vs_missing_and_invalid() {
    let d90 = sun_direction_from_angles(90.0, 0.0);
    let dy = sun_direction_from_angles(0.0, 90.0);
    assert!((d90 - DVec3::X).length() < 1e-12 && (dy - DVec3::Y).length() < 1e-12);
    let (lin0, lin128, lin255) = (
        srgb_byte_to_linear(0),
        srgb_byte_to_linear(128),
        srgb_byte_to_linear(255),
    );
    assert!(lin0.abs() < 1e-6 && (lin255 - 1.0).abs() < 1e-6 && lin128 > 0.2 && lin128 < 0.23);
    assert!((exposure_ev_to_ev100(2.0, BASE_EXPOSURE_EV100) - 7.7).abs() < 1e-5);
    let vis = fog_visibility_distance_m(0.0024, 0.05).unwrap();
    assert!(fog_visibility_distance_m(0.0, 0.05).is_none());
    assert!((vis - (-0.05_f32.ln() / 0.0024)).abs() < 1e-3);
    let [dawn, noon, gold, night] =
        [Dawn, Noon, GoldenHour, Night].map(|s| pl(ATMO, Some(s)).unwrap());
    let (dl, gl, nl) = (
        dawn.emissive.stage_gain,
        gold.emissive.stage_gain,
        night.emissive.stage_gain,
    );
    let (ns, gs, ns2) = (
        noon.sun.illuminance_lux,
        gold.sun.illuminance_lux,
        night.sun.illuminance_lux,
    );
    assert!((noon.sun.light_forward + noon.sun.direction_to_sun).length() < 1e-12);
    assert!(ns > gs && gs > ns2 && nl > gl && gl > dl);
    assert_eq!(
        (noon.emissive.stage_gain, noon.tonemapping),
        (0.0, TonemappingPlan::AcesFitted)
    );
    for f in [
        "clouds",
        "valleyMist",
        "weather",
        "alpenglow",
        "mieHalo",
        "grade",
    ] {
        let hit = |d: &LookDiagnostic| matches!(d, UnsupportedField { field, .. } if *field == f);
        assert!(noon.diagnostics.iter().any(hit), "missing diag {f}");
    }
    let sp = pl(&ATMO.replace("\"rain\":0,", "\"rain\":1,"), Some(Noon)).unwrap();
    assert!(sp.fog.density > noon.fog.density && sp.sun.illuminance_lux < ns);
    assert!(
        pl("{}", None)
            .unwrap()
            .diagnostics
            .contains(&MissingAtmosphereFallback)
    );
    let mut z = ATMO
        .replace("[1.0,1.01,1.04]", "[0,0,0]")
        .replace("0.0024", "0");
    z = z.replace("\"exposureEv\":0.5", "\"exposureEv\":0");
    let zp = pl(
        &z.replace("\"nightEmissiveGain\":1.0", "\"nightEmissiveGain\":0"),
        Some(Noon),
    )
    .unwrap();
    assert_eq!(
        (zp.sun.illuminance_lux, zp.fog.density, zp.fog.enabled),
        (0.0, 0.0, false)
    );
    assert_eq!(
        (
            zp.fog.visibility_m_5pct,
            zp.exposure.ev100,
            zp.emissive.stage_gain
        ),
        (None, BASE_EXPOSURE_EV100, 0.0)
    );
    let bad = [
        (
            "\"preset\":\"clear_day\"",
            "\"preset\":\"clear_day\",\"x\":1",
        ),
        ("#d8e2ec", "blue"),
        ("\"coverage\":0.32", "\"coverage\":1.5"),
        ("0.0024", "-0.01"),
        ("\"nightEmissiveGain\":1.0", "\"nightEmissiveGain\":-1"),
        ("\"rain\":0", "\"rain\":2"),
        ("\"defaultStage\":\"noon\"", "\"defaultStage\":\"midnight\""),
        ("[125,128,120]", "[300,0,0]"),
        ("\"exposureEv\":0.5", "\"exposureEv\":200"),
        ("\"sunElevationDeg\":52", "\"sunElevationDeg\":\"NaN\""),
    ];
    for (i, (from, to)) in bad.iter().enumerate() {
        assert!(pl(&ATMO.replace(from, to), None).is_err(), "bad[{i}]");
    }
}

#[cfg(feature = "render")]
#[test]
fn render_bindings_reuse_coexistence_and_cleanup() {
    use AshfoxWorldPhase::{Active, Idle};
    use EnvironmentEnergySource::EnvironmentMap;
    use LookDiagnostic::MissingEnvironmentMap;
    use ashfox_bevy_foundation::AshfoxWorldPhase;
    use ashfox_bevy_look::render::*;
    use bevy::asset::{AssetPlugin, Assets, Handle};
    use bevy::camera::Exposure;
    use bevy::color::{Color, LinearRgba};
    use bevy::core_pipeline::tonemapping::Tonemapping;
    use bevy::ecs::{hierarchy::ChildOf, world::World};
    use bevy::gltf::GltfMaterial;
    use bevy::image::Image;
    use bevy::light::atmosphere::ScatteringMedium;
    use bevy::light::{Atmosphere as Atmo, AtmosphereEnvironmentMapLight as AEnv};
    use bevy::light::{DirectionalLight as Dir, EnvironmentMapLight as EMap, GlobalAmbientLight};
    use bevy::material::AlphaMode;
    use bevy::mesh::UvChannel;
    use bevy::pbr::{DistanceFog, MeshMaterial3d as Mm, StandardMaterial as Sm};
    use bevy::state::{
        app::AppExtStates, app::StatesPlugin, state::NextState, state_scoped::DespawnOnExit,
    };
    use bevy::world_serialization::{
        WorldAsset, WorldAssetRoot, WorldInstanceSpawner, WorldSerializationPlugin,
    };
    use bevy::{
        MinimalPlugins,
        app::{App, SpawnScene},
        transform::components::Transform,
    };

    let mut a = App::new();
    let ps = (
        MinimalPlugins,
        AssetPlugin::default(),
        StatesPlugin,
        WorldSerializationPlugin,
        AshfoxLookPlugin::new(),
    );
    a.add_plugins(ps).init_state::<AshfoxWorldPhase>();
    a.world_mut().resource_mut::<NextState<_>>().set(Active);
    a.update();
    let hk = k("harbor");
    let set_p = |x: &mut App, s, e| {
        let p = plan_world_look_from_json(hk.clone(), ATMO.as_bytes(), Some(s), e).unwrap();
        x.world_mut().resource_mut::<AshfoxLookRegistry>().set(p);
    };
    set_p(&mut a, Noon, EnvironmentEnergySource::default());
    let w = a.world_mut();
    let hcam = w.spawn((Exposure::INDOOR, Tonemapping::None)).id();
    let hsun = w
        .spawn((
            Dir {
                illuminance: 42.0,
                ..Default::default()
            },
            Transform::default(),
        ))
        .id();
    let em0 = LinearRgba::rgb(2.0, 1.0, 0.5);
    let sm0 = Sm {
        base_color: Color::srgb(0.2, 0.4, 0.6),
        emissive: em0,
        ..Default::default()
    };
    let hm = w.resource_mut::<Assets<Sm>>().add(sm0);
    let mut imgs = w.resource_mut::<Assets<Image>>();
    let [tex, norm, mr] = [0, 1, 2].map(|_| imgs.add(Image::default()));
    let g0 = GltfMaterial {
        base_color: Color::srgb(0.8, 0.5, 0.3),
        base_color_channel: UvChannel::Uv1,
        base_color_texture: Some(tex.clone()),
        normal_map_texture: Some(norm.clone()),
        metallic_roughness_texture: Some(mr.clone()),
        alpha_mode: AlphaMode::Mask(0.5),
        emissive: LinearRgba::rgb(1.0, 2.0, 0.0),
        ..Default::default()
    };
    let gm = w.resource_mut::<Assets<GltfMaterial>>().add(g0);
    let wh = w.resource_mut::<Assets<WorldAsset>>().add(WorldAsset {
        world: World::new(),
    });
    let cam = w
        .spawn((AshfoxLookCamera { key: hk.clone() }, DespawnOnExit(Active)))
        .id();
    let sun = w
        .spawn((
            AshfoxLookSun { key: hk.clone() },
            Dir::default(),
            Transform::default(),
            DespawnOnExit(Active),
        ))
        .id();
    let root = w
        .spawn((
            WorldAssetRoot(wh.clone()),
            AshfoxLookSceneRoot { key: hk.clone() },
            DespawnOnExit(Active),
        ))
        .id();
    let (m1, m2, m3) = (
        w.spawn((AshfoxGltfMaterialSource(gm.clone()), ChildOf(root)))
            .id(),
        w.spawn((AshfoxGltfMaterialSource(gm), ChildOf(root))).id(),
        w.spawn((Mm(hm.clone()), ChildOf(root))).id(),
    );
    a.update();
    let w = a.world();
    assert!(w.get::<Atmo>(cam).is_some() && w.get::<DistanceFog>(cam).is_some());
    assert!(w.get::<AEnv>(cam).is_some() && w.get::<EMap>(cam).is_none());
    assert!(matches!(
        w.get::<Tonemapping>(cam),
        Some(Tonemapping::AcesFitted)
    ));
    assert_eq!(w.resource::<GlobalAmbientLight>().brightness, 0.0);
    assert_eq!(
        w.get::<Exposure>(hcam).unwrap().ev100,
        Exposure::INDOOR.ev100
    );
    assert_eq!(w.get::<Dir>(hsun).unwrap().illuminance, 42.0);
    assert!(w.get::<Dir>(sun).unwrap().illuminance > 1000.0);
    let sc0 = w.resource::<AshfoxLookRenderStats>().camera_syncs;
    a.update();
    let st = a.world().resource::<AshfoxLookRenderStats>();
    assert!(st.camera_syncs == sc0 && st.skipped_unchanged >= 2);
    a.world_mut().run_schedule(SpawnScene);
    a.update();
    let mut sp = a.world_mut().resource_mut::<WorldInstanceSpawner>();
    let _ = sp.spawn_as_child(wh, root);
    a.world_mut().run_schedule(SpawnScene);
    a.update();
    let w = a.world();
    let h1 = &w.get::<Mm<Sm>>(m1).unwrap().0;
    let h2 = &w.get::<Mm<Sm>>(m2).unwrap().0;
    let h3 = &w.get::<Mm<Sm>>(m3).unwrap().0;
    let mats = w.resource::<Assets<Sm>>();
    let sm = mats.get(h1).unwrap();
    let uv = sm.base_color_channel.clone();
    let (nt, mrt) = (
        sm.normal_map_texture.as_ref().map(Handle::id),
        sm.metallic_roughness_texture.as_ref().map(Handle::id),
    );
    assert!(h1.id() == h2.id() && h3.id() != hm.id());
    assert_eq!(
        (uv, sm.alpha_mode, sm.emissive),
        (UvChannel::Uv1, AlphaMode::Mask(0.5), LinearRgba::BLACK)
    );
    assert_eq!((nt, mrt), (Some(norm.id()), Some(mr.id())));
    assert_eq!(mats.get(&hm).unwrap().emissive, em0);
    let st = w.resource::<AshfoxLookRenderStats>();
    assert!(st.materials_created == 2 && st.materials_reused >= 3 && st.readiness_events == 2);
    set_p(
        &mut a,
        Night,
        EnvironmentMap {
            intensity_cd_m2: None,
        },
    );
    a.update();
    let w = a.world();
    let diag = &w.resource::<AshfoxLookDiagnostics>().entries;
    assert!(
        diag.iter()
            .any(|d| matches!(d, MissingEnvironmentMap { .. }))
    );
    assert!(w.get::<EMap>(cam).is_none() && w.get::<AEnv>(cam).is_none());
    let mats = w.resource::<Assets<Sm>>();
    let h1 = &w.get::<Mm<Sm>>(m1).unwrap().0;
    assert_eq!(
        mats.get(h1).unwrap().emissive,
        LinearRgba::rgb(1.0, 2.0, 0.0)
    );
    assert_eq!(mats.get(&hm).unwrap().emissive, em0);
    let maps = AshfoxLookEnvironmentMaps {
        diffuse: Some(tex),
        specular: Some(norm),
    };
    a.world_mut().entity_mut(cam).insert(maps);
    set_p(
        &mut a,
        Night,
        EnvironmentMap {
            intensity_cd_m2: Some(12.0),
        },
    );
    a.update();
    assert_eq!(a.world().get::<EMap>(cam).unwrap().intensity, 12.0);
    assert!(a.world().get::<AEnv>(cam).is_none());
    let med = a
        .world()
        .resource::<AshfoxMaterialCache>()
        .medium_handle(&hk)
        .unwrap()
        .id();
    a.world_mut().resource_mut::<NextState<_>>().set(Idle);
    a.update();
    a.update();
    let c = a.world().resource::<AshfoxMaterialCache>();
    assert_eq!((c.material_count(), c.medium_count()), (0, 0));
    assert!(
        a.world()
            .resource::<Assets<ScatteringMedium>>()
            .get(med)
            .is_none()
    );
}

#[test]
#[ignore = "requires ASHFOX_REAL_EXPORT_DIR pointing at a CLI-exported game-assets pack"]
fn real_cli_export() {
    let env = std::env::var("ASHFOX_REAL_EXPORT_DIR").expect("ASHFOX_REAL_EXPORT_DIR must be set");
    let dir = Path::new(&env);
    let raw = std::fs::read(dir.join("manifest.json")).unwrap();
    let m: Value = serde_json::from_slice(&raw).unwrap();
    let assets = m["assets"].as_array().unwrap();
    let worlds: Vec<_> = assets.iter().filter(|a| a["kind"] == "world").collect();
    assert!(!worlds.is_empty(), "expected at least one exported world");
    for w in worlds {
        let id = k(w["id"].as_str().unwrap());
        let bytes = std::fs::read(dir.join(w["meta"].as_str().unwrap())).unwrap();
        for s in [Dawn, Noon, GoldenHour, Night] {
            let e = EnvironmentEnergySource::default();
            let p = plan_world_look_from_json(id.clone(), &bytes, Some(s), e).unwrap();
            assert!(p.sun.illuminance_lux.is_finite() && p.exposure.linear_scale.is_finite());
            println!(
                "REAL_LOOK {id} {} lux={:.1} fog={:.5} ev100={:.2}",
                s.as_str(),
                p.sun.illuminance_lux,
                p.fog.density,
                p.exposure.ev100
            );
        }
    }
}
