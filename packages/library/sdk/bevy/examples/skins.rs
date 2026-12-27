//! Set ASHFOX_REAL_EXPORT_DIR to the skins game-assets directory and pass an optional theme ID.
use bevy::{asset::AssetPlugin, prelude::*, ui::widget::NodeImageMode};
use serde_json::Value;

fn main() {
    App::new()
        .add_plugins(
            DefaultPlugins
                .set(AssetPlugin {
                    file_path: pack_root(),
                    ..default()
                })
                .set(ImagePlugin::default_nearest())
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        resolution: bevy::window::WindowResolution::new(768, 784)
                            .with_scale_factor_override(1.),
                        ..default()
                    }),
                    ..default()
                }),
        )
        .insert_resource(ClearColor(Color::srgb_u8(36, 41, 50)))
        .add_systems(Startup, setup)
        .run();
}

fn pack_root() -> String {
    std::env::var("ASHFOX_REAL_EXPORT_DIR")
        .expect("Set ASHFOX_REAL_EXPORT_DIR to the absolute game-assets path")
}

fn n(v: &Value) -> f32 {
    v.as_u64().unwrap() as f32
}

fn setup(mut commands: Commands, assets: Res<AssetServer>) {
    commands.spawn((
        Camera2d,
        Msaa::Off,
        bevy::core_pipeline::tonemapping::Tonemapping::None,
    ));
    let root = std::path::PathBuf::from(pack_root());
    let read = |path: &str| -> Value {
        serde_json::from_slice(&std::fs::read(root.join(path)).unwrap()).unwrap()
    };
    let tokens = read(read("manifest.json")["uiTokens"]["path"].as_str().unwrap());
    let atlas = read(tokens["atlas"].as_str().unwrap());
    let image = assets.load::<Image>(atlas["image"].as_str().unwrap().to_owned());
    let name = std::env::args()
        .nth(1)
        .unwrap_or_else(|| tokens["defaultTheme"].as_str().unwrap().into());
    let theme = &tokens["themes"][name];
    let roles = &theme["roles"];
    let button = &roles["button"];
    let fonts = &tokens["fonts"];
    let font = button["font"].as_str().unwrap();
    for (scale, x0) in [(1., 16.), (2., 272.)] {
        let mut draw = |id: &Value, x: f32, y: f32, w: f32, h: f32| {
            let f = &atlas["sprites"][id.as_str().unwrap()];
            let p = &f["packed"];
            let s = &f["nineSlice"];
            let origin = Vec2::new(n(&p["x"]), n(&p["y"]));
            let size = Vec2::new(n(&p["w"]), n(&p["h"]));
            let mode = if s.is_null() {
                NodeImageMode::Stretch
            } else {
                NodeImageMode::Sliced(TextureSlicer {
                    border: BorderRect {
                        min_inset: Vec2::new(n(&s["left"]), n(&s["top"])),
                        max_inset: Vec2::new(n(&s["right"]), n(&s["bottom"])),
                    },
                    max_corner_scale: scale,
                    ..default()
                })
            };
            let trim = &f["trim"];
            let sx = scale * w / n(&f["width"]);
            let sy = scale * h / n(&f["height"]);
            commands.spawn((
                ImageNode {
                    image: image.clone(),
                    rect: Some(Rect::from_corners(origin, origin + size)),
                    image_mode: mode,
                    ..default()
                },
                Node {
                    position_type: PositionType::Absolute,
                    left: px(x0 + x * scale + n(&trim["x"]) * sx),
                    top: px(16. + y * scale + n(&trim["y"]) * sy),
                    width: px(size.x * sx),
                    height: px(size.y * sy),
                    ..default()
                },
            ));
        };
        let panel = &roles["panel"];
        draw(&panel["states"]["normal"], 0., 0., 240., 376.);
        let left = n(&panel["padding"][3]);
        let top = n(&panel["padding"][0]);
        let width = 240. - left - n(&panel["padding"][1]);
        draw(&roles["slot"]["states"]["normal"], left, top, 36., 36.);
        draw(
            &roles["gauge"]["states"]["normal"],
            left + 44.,
            top + 12.,
            128.,
            12.,
        );
        let padding = &button["padding"];
        let mut labels = Vec::new();
        for (row, state) in ["normal", "hover", "pressed", "focused", "disabled"]
            .iter()
            .enumerate()
        {
            let y = top + 40. + row as f32 * (32. + n(&theme["spacing"]["gap"]));
            draw(&button["states"][*state], left, y, width, 32.);
            labels.push((
                font,
                "장비 EQUIP",
                left + ((width + n(&padding[3]) - n(&padding[1])) / 2.).floor(),
                y + ((32. + n(&padding[0]) - n(&padding[2])) / 2.).floor(),
                true,
            ));
        }
        let mut y = 230.;
        let sample: Vec<(&str, &str)> = serde_json::from_str(include_str!("skins.json")).unwrap();
        for (id, content) in sample {
            labels.push((id, content, left, y, false));
            if id == "damage" {
                let face = &fonts[id];
                commands.spawn((
                    GlobalZIndex(1),
                    BackgroundColor(Color::srgb_u8(228, 221, 207)),
                    Node {
                        position_type: PositionType::Absolute,
                        left: px(x0 + 120. * scale),
                        top: px(16. + (y - 2.) * scale),
                        width: px(width / 2. * scale),
                        height: px((n(&face["baseline"]) + n(&face["descent"]) + 4.) * scale),
                        ..default()
                    },
                ));
                labels.push((id, content, 122., y, false));
            }
            y += n(&fonts[id]["lineAdvance"]);
        }
        for (id, line, mut x, mut y, center) in labels {
            let face = &fonts[id];
            let mut prev = None;
            let mut pen = 0.;
            let mut run = Vec::new();
            for c in line.chars() {
                let g = face["glyphs"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|g| g["scalar"] == c as u32)
                    .unwrap();
                if let Some(k) = face["kerning"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|k| k["left"].as_u64() == prev && k["right"] == g["scalar"])
                {
                    pen += k["adjust"].as_i64().unwrap() as f32;
                }
                prev = g["scalar"].as_u64();
                if !g["rect"].is_null() {
                    let dx = pen + n(&g["bearing"]["x"]);
                    let dy = n(&face["baseline"]) - g["bearing"]["y"].as_i64().unwrap() as f32;
                    run.push((
                        Rect::new(dx, dy, dx + n(&g["rect"]["w"]), dy + n(&g["rect"]["h"])),
                        g,
                    ));
                }
                pen += n(&g["advance"]);
            }
            if center {
                let ink = run
                    .iter()
                    .fold(Rect::EMPTY, |bounds, (rect, _)| bounds.union(*rect));
                x -= ink.center().x.ceil();
                y -= ink.center().y.ceil();
            }
            for (rect, g) in run {
                let p = &g["rect"];
                let path = face["pages"][n(&g["page"]) as usize].as_str().unwrap();
                let origin = Vec2::new(n(&p["x"]), n(&p["y"]));
                let size = Vec2::new(n(&p["w"]), n(&p["h"]));
                commands.spawn((
                    GlobalZIndex(2),
                    ImageNode {
                        image: assets.load(path.to_owned()),
                        rect: Some(Rect::from_corners(origin, origin + size)),
                        ..default()
                    },
                    Node {
                        position_type: PositionType::Absolute,
                        left: px(x0 + (x + rect.min.x) * scale),
                        top: px(16. + (y + rect.min.y) * scale),
                        width: px(size.x * scale),
                        height: px(size.y * scale),
                        ..default()
                    },
                ));
            }
        }
    }
}
