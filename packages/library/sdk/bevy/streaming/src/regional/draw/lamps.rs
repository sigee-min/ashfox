//! Outdoor points belong to the tile. Enclosed emitters travel with their furnished rooms.

use super::spawn::{anchor_of, quarter};
use ashfox_bevy_look::impact_lights::RegionalLamp;

use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalPlacement};
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::system::Commands;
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
        let Some(mut lamp) = RegionalLamp::outdoor(key, light) else {
            continue;
        };
        let at = Transform::from_translation(anchor + turn * metres(light.position));
        let mut entity = commands.spawn_empty();
        if light.source_kind == "poi" {
            fixture.get_or_insert(entity.id());
        }
        lamp.fixture = fixture;
        entity.insert((
            lamp,
            at,
            bevy::camera::visibility::Visibility::Inherited,
            ChildOf(root),
        ));
    }
    fixture
}
