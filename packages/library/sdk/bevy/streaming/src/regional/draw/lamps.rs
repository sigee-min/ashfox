//! Outdoor points belong to the tile. Enclosed emitters travel with their furnished rooms.

use super::spawn::{anchor_of, quarter};
use ashfox_bevy_look::impact_lights::RegionalLamp;

use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement};
use ashfox_bevy_look::{parse_hex_srgb, srgb_bytes_to_linear};
use bevy::color::Color;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::system::Commands;
use bevy::light::PointLight;
use bevy::math::DVec3;
use bevy::transform::components::Transform;

/// Hangs the lamps of one placement under the root of its tile.
pub(crate) fn hang(
    commands: &mut Commands,
    root: Entity,
    key: &ashfox_bevy_foundation::AssetKey,
    header: &RegionalHeader,
    placement: &RegionalPlacement,
    origin: DVec3,
) -> Option<Entity> {
    let mut fixture = None;
    let turn = quarter(placement.turn);
    let anchor = anchor_of(header, placement, origin);
    let metres = |blocks: [f64; 3]| (DVec3::from(blocks) * header.block_meters).as_vec3();
    for light in &header.archetypes[placement.archetype].lights {
        let Ok(srgb) = parse_hex_srgb(&light.color, "light.color") else {
            continue;
        };
        if light.room.is_some()
            || light.enclosure.is_some()
            || light.intensity <= 0.0
            || light.radius <= 0.0
        {
            continue;
        }
        let [r, g, b] = ashfox_bevy_look::lamp_chromaticity(srgb_bytes_to_linear(srgb));
        let point = PointLight {
            color: Color::linear_rgb(r, g, b),
            intensity: light.intensity * 4. * std::f32::consts::PI,
            shadow_maps_enabled: light.shadow.unwrap_or(true),
            range: light.radius,
            radius: 0.0,
            ..Default::default()
        };
        let at = Transform::from_translation(anchor + turn * metres(light.position));
        let mut entity = commands.spawn_empty();
        if light.source_kind == "poi" {
            fixture.get_or_insert(entity.id());
        }
        entity.insert((
            RegionalLamp {
                fixture,
                key: key.clone(),
                point,
                flicker: light.flicker,
                when: light.when,
            },
            at,
            bevy::camera::visibility::Visibility::Inherited,
            ChildOf(root),
        ));
    }
    fixture
}
