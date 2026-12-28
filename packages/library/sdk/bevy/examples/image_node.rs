//! Present the samples' native sprites in a Bevy UI hierarchy.
use bevy::{prelude::*, sprite::SpriteImageMode, ui::widget::NodeImageMode};

pub fn image_node(sprite: Sprite, at: Vec2) -> (Node, ImageNode) {
    let size = sprite.custom_size.unwrap();
    let image_mode = match sprite.image_mode {
        SpriteImageMode::Sliced(slice) => NodeImageMode::Sliced(slice),
        _ => NodeImageMode::Stretch,
    };
    (
        Node {
            position_type: PositionType::Absolute,
            left: px(at.x),
            top: px(at.y),
            width: px(size.x),
            height: px(size.y),
            ..default()
        },
        ImageNode {
            image: sprite.image,
            rect: sprite.rect,
            color: sprite.color,
            image_mode,
            ..default()
        },
    )
}

pub fn panel_node(sprite: Sprite, pose: Transform) -> (Node, ImageNode) {
    let at = Vec2::new(pose.translation.x, -pose.translation.y) - sprite.custom_size.unwrap() / 2.;
    image_node(sprite, at)
}
