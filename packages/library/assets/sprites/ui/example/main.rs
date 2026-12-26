//! Play the installed example, or use --replay to feed the shared input trace.
pub mod screen;
use ashfox_bevy_foundation::{AshfoxAssetsPlugin, SpriteAtlas};
use bevy::{asset::AssetPlugin, prelude::*, window::PrimaryWindow};
use screen::Quay;
use serde_json::Value;

#[derive(Resource, Default)]
struct Replay {
    rows: Vec<Value>,
    index: usize,
}

fn main() {
    let replay = std::env::args().any(|arg| arg == "--replay");
    App::new()
        .add_plugins(
            DefaultPlugins
                .set(AssetPlugin {
                    file_path: format!("{}/dist/game", env!("CARGO_MANIFEST_DIR")),
                    ..default()
                })
                .set(WindowPlugin {
                    primary_window: Some(Window {
                        title: "Quay".into(),
                        resolution: (1280, 720).into(),
                        ..default()
                    }),
                    ..default()
                }),
        )
        .add_plugins(AshfoxAssetsPlugin)
        .insert_resource(Replay {
            rows: if replay {
                serde_json::from_str(include_str!("trace.json")).unwrap()
            } else {
                vec![]
            },
            ..default()
        })
        .insert_resource(ClearColor(Color::srgb_u8(54, 64, 74)))
        .add_systems(
            Startup,
            |mut commands: Commands, server: Res<AssetServer>| {
                commands.spawn((
                    Camera2d,
                    Msaa::Off,
                    bevy::core_pipeline::tonemapping::Tonemapping::None,
                ));
                commands.insert_resource(Quay::new(server.load("manifest.json")));
            },
        )
        .add_systems(Update, update)
        .run();
}

fn update(w: &mut World) {
    w.resource_scope(|w, mut ui: Mut<Quay>| {
        w.resource_scope(|w, atlases: Mut<Assets<SpriteAtlas>>| {
            let Some(a) = atlases.get(&ui.atlas) else {
                return;
            };
            let window = w
                .query_filtered::<&Window, With<PrimaryWindow>>()
                .single(w)
                .unwrap();
            let size = window.physical_size();
            let center = size.as_ivec2() / 2;
            let mouse = window
                .physical_cursor_position()
                .map(|p| p.as_ivec2() - center);
            let dpi = window.scale_factor();
            let dt = w.resource::<Time>().delta_secs_f64();
            if !w.resource::<Replay>().rows.is_empty() {
                let mut replay = w.resource_mut::<Replay>();
                while let Some(row) = replay.rows.get(replay.index) {
                    if row[0].as_f64().unwrap() > ui.elapsed * 24. {
                        break;
                    }
                    ui.command(
                        a,
                        row[1].as_str().unwrap(),
                        row[2].as_str().unwrap(),
                        row[3].as_f64().unwrap_or(0.),
                    );
                    replay.index += 1;
                }
            } else {
                let pad = w.query::<&Gamepad>().iter(w).next();
                let keys = w.resource::<ButtonInput<KeyCode>>();
                for (key, button, action) in [
                    (KeyCode::Enter, GamepadButton::South, "accept"),
                    (KeyCode::Escape, GamepadButton::East, "back"),
                    (KeyCode::ArrowUp, GamepadButton::DPadUp, "up"),
                    (KeyCode::ArrowDown, GamepadButton::DPadDown, "down"),
                    (KeyCode::ArrowLeft, GamepadButton::DPadLeft, "left"),
                    (KeyCode::ArrowRight, GamepadButton::DPadRight, "right"),
                ] {
                    if keys.just_pressed(key) || pad.is_some_and(|p| p.just_pressed(button)) {
                        ui.navigate(a, action)
                    }
                }
                if keys.just_pressed(KeyCode::KeyM) {
                    let mode = if ui.game.reduced { "on" } else { "off" };
                    ui.command(a, "motion", mode, 0.);
                }
                let touches = w.resource::<Touches>();
                if let Some(t) = touches.iter_just_canceled().next() {
                    ui.pointer(a, "cancel", (t.position() * dpi).as_ivec2() - center, true)
                } else if let Some(t) = touches.iter_just_released().next() {
                    ui.pointer(a, "release", (t.position() * dpi).as_ivec2() - center, true)
                } else if let Some(t) = touches.iter().next() {
                    let kind = if touches.just_pressed(t.id()) {
                        "press"
                    } else {
                        "move"
                    };
                    ui.pointer(a, kind, (t.position() * dpi).as_ivec2() - center, true)
                } else {
                    let buttons = w.resource::<ButtonInput<MouseButton>>();
                    let kind = if buttons.just_pressed(MouseButton::Left) {
                        "press"
                    } else if buttons.just_released(MouseButton::Left) {
                        "release"
                    } else {
                        "move"
                    };
                    ui.pointer(a, kind, mouse.unwrap_or(IVec2::splat(-10000)), false);
                }
            }
            ui.tick(w, a, dt, size);
            ui.elapsed += dt;
            ui.events.clear();
        });
    });
}
