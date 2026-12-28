//! Set ASHFOX_REAL_EXPORT_DIR to the skins game-assets directory and pass an optional theme ID.
mod image_node;
use ashfox_bevy::{
    AshfoxAssetsPlugin, UiProduct,
    foundation::assets::game::sprite::{SpriteDraw, SpriteView},
};
use bevy::{asset::AssetPlugin, prelude::*};

fn main() {
    App::new()
        .add_plugins(
            DefaultPlugins
                .set(AssetPlugin {
                    file_path: std::env::var("ASHFOX_REAL_EXPORT_DIR")
                        .expect("Set ASHFOX_REAL_EXPORT_DIR to the game-assets path"),
                    ..default()
                })
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        resolution: bevy::window::WindowResolution::new(768, 784)
                            .with_scale_factor_override(1.),
                        ..default()
                    }),
                    ..default()
                }),
        )
        .add_plugins(AshfoxAssetsPlugin)
        .insert_resource(ClearColor(Color::srgb_u8(36, 41, 50)))
        .add_systems(
            Startup,
            |mut commands: Commands, assets: Res<AssetServer>| {
                commands.spawn((
                    Camera2d,
                    Msaa::Off,
                    bevy::core_pipeline::tonemapping::Tonemapping::None,
                ));
                commands.insert_resource(Skin(assets.load("manifest.json")));
            },
        )
        .add_systems(Update, setup.run_if(resource_exists::<Skin>))
        .run();
}
#[derive(Resource)]
struct Skin(Handle<UiProduct>);
fn setup(
    mut commands: Commands,
    skin: Res<Skin>,
    assets: Res<Assets<UiProduct>>,
    server: Res<AssetServer>,
) {
    let Some(product) = assets.get(&skin.0) else {
        if let bevy::asset::LoadState::Failed(error) = server.load_state(&skin.0) {
            panic!("{error}");
        }
        return;
    };
    let ui = product.0.as_ref().expect("skins requires UI");
    commands.remove_resource::<Skin>();
    let name = std::env::args()
        .nth(1)
        .unwrap_or_else(|| ui.tokens.default_theme.clone());
    let theme = &ui.tokens.themes[&name];
    let roles = &theme.roles;
    let button = &roles["button"];
    let sample: Vec<(&str, &str)> = serde_json::from_str(include_str!("skins.json")).unwrap();

    let mut labels = Vec::new();
    for (scale, x0) in [(1, 16), (2, 272)] {
        let mut draw = |id: &str, x: u32, y: u32, w: u32, h: u32| {
            let view = SpriteView {
                origin: IVec2::new((x0 + x * scale) as i32, (16 + y * scale) as i32),
                size: UVec2::new(w, h),
                scale,
                clip: None,
                layer: if x == 0 { 0 } else { 1 },
            };
            let Some(SpriteDraw::Sprite(sprite, pose)) = view.draw(&ui.atlas, id).unwrap() else {
                panic!("expected a visible panel")
            };
            commands.spawn(image_node::panel_node(sprite, pose));
        };
        let panel = &roles["panel"];
        draw(&panel.states["normal"], 0, 0, 240, 376);
        let [top, right, _, left] = panel.padding;
        let width = 240 - left - right;
        draw(&roles["slot"].states["normal"], left, top, 36, 36);
        draw(
            &roles["gauge"].states["normal"],
            left + 44,
            top + 12,
            128,
            12,
        );
        let [t, r, b, l] = button.padding;
        for (row, state) in ["normal", "hover", "pressed", "focused", "disabled"]
            .iter()
            .enumerate()
        {
            let y = top + 40 + row as u32 * (32 + theme.spacing["gap"]);
            draw(&button.states[*state], left, y, width, 32);
            labels.push((
                scale,
                x0,
                button.font.as_str(),
                "장비 EQUIP",
                left + (width + l - r) / 2,
                y + (32 + t - b) / 2,
                true,
            ));
        }
        let mut y = 230;
        for &(id, line) in &sample {
            labels.push((scale, x0, id, line, left, y, false));
            let face = &ui.tokens.fonts[id];
            if id == "damage" {
                let size = Vec2::new(
                    (width / 2) as f32,
                    (face.baseline + face.descent + 4) as f32,
                ) * scale as f32;
                commands.spawn((
                    GlobalZIndex(1),
                    BackgroundColor(Color::srgb_u8(228, 221, 207)),
                    Node {
                        position_type: PositionType::Absolute,
                        left: px((x0 + 120 * scale) as f32),
                        top: px((16 + (y - 2) * scale) as f32),
                        width: px(size.x),
                        height: px(size.y),
                        ..default()
                    },
                ));
                labels.push((scale, x0, id, line, 122, y, false));
            }
            y += face.line_advance;
        }
    }
    labels.push((3, 15, "body", "장비 To LY", 3, 133, false));
    labels.push((3, 15, "body", "장비 To LY", 3, 151, false));
    for (scale, x0, id, line, x, y, center) in labels {
        let run = ui.tokens.fonts[id].measure(line).unwrap();
        let mut origin = Vec2::new((x0 + x * scale) as f32, (16 + y * scale) as f32);
        if center {
            origin -= (Vec2::new(run.width as f32, run.height as f32) * 0.5).ceil() * scale as f32;
        }
        let (tint, clip) = match (scale, y) {
            (3, 133) => (Color::srgb_u8(131, 223, 253), None),
            (3, 151) => (
                Color::srgb_u8(255, 207, 128),
                Some(Rect::new(32., 469., 149., 508.)),
            ),
            _ => (Color::WHITE, None),
        };
        for (sprite, at) in ui.draw(&run, origin, scale, tint, clip).unwrap() {
            commands.spawn((GlobalZIndex(2), image_node::image_node(sprite, at)));
        }
    }
}
