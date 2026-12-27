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
                        resolution: bevy::window::WindowResolution::new(640, 480)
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
    let tokens = read("ui/tokens.json");
    let atlas = read(tokens["atlas"].as_str().unwrap());
    let image = assets.load::<Image>(atlas["image"].as_str().unwrap().to_owned());
    let name = std::env::args()
        .nth(1)
        .unwrap_or_else(|| tokens["defaultTheme"].as_str().unwrap().into());
    let theme = &tokens["themes"][name];
    let roles = &theme["roles"];
    let button = &roles["button"];
    let font = &theme["fonts"][button["font"].as_str().unwrap()];
    for (scale, x0) in [(1., 16.), (2., 228.)] {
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
        draw(&panel["states"]["normal"], 0., 0., 196., 224.);
        let left = n(&panel["padding"][3]);
        let top = n(&panel["padding"][0]);
        let width = 196. - left - n(&panel["padding"][1]);
        draw(&roles["slot"]["states"]["normal"], left, top, 36., 36.);
        draw(
            &roles["gauge"]["states"]["normal"],
            left + 44.,
            top + 12.,
            128.,
            12.,
        );
        let padding = &button["padding"];
        let label = &atlas["sprites"][font["sprite"].as_str().unwrap()];
        let h = n(&font["size"]);
        let w = n(&label["width"]) * h / n(&label["height"]);
        for (row, state) in ["normal", "hover", "pressed", "focused", "disabled"]
            .iter()
            .enumerate()
        {
            let y = top + 40. + row as f32 * (28. + n(&theme["spacing"]["gap"]));
            draw(&button["states"][*state], left, y, width, 28.);
            draw(
                &font["sprite"],
                left + ((width - w + n(&padding[3]) - n(&padding[1])) / 2.).floor(),
                y + ((28. - h + n(&padding[0]) - n(&padding[2])) / 2.).floor(),
                w,
                h,
            );
        }
    }
}
