//! Outdoor points belong to the tile. Enclosed emitters travel with their furnished rooms.

use super::look::AshfoxRegionalLook;
use super::spawn::{anchor_of, quarter};

use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalLightWhen, RegionalPlacement};
use ashfox_bevy_look::render::AshfoxLookCamera;
use ashfox_bevy_look::{AshfoxLookRegistry, parse_hex_srgb, srgb_bytes_to_linear};
use bevy::camera::visibility::Visibility;
use bevy::color::Color;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::query::With;
use bevy::ecs::system::{Commands, Query, Res};
use bevy::light::PointLight;
use bevy::math::DVec3;
use bevy::time::Time;
use bevy::transform::components::{GlobalTransform, Transform};

/// Half the size of a fitting, in blocks. A lamp sits inside its own, which casts no shadow of it.
const FITTING_BLOCKS: f64 = 0.5;

#[derive(Component)]
pub(crate) struct RegionalLamp {
    candela: f32,
    flicker: f32,
    when: RegionalLightWhen,
    casts: bool,
}

/// Hangs the lamps of one placement under the root of its tile.
pub(crate) fn hang(
    commands: &mut Commands,
    root: Entity,
    header: &RegionalHeader,
    placement: &RegionalPlacement,
    origin: DVec3,
) {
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
        let [r, g, b] = srgb_bytes_to_linear(srgb);
        let lamp = RegionalLamp {
            candela: light.intensity,
            flicker: light.flicker,
            when: light.when,
            casts: light.shadow.unwrap_or(true),
        };
        let point = PointLight {
            color: Color::linear_rgb(r, g, b),
            intensity: 0.0,
            range: light.radius,
            radius: 0.0,
            shadow_map_near_z: (FITTING_BLOCKS * header.block_meters) as f32,
            ..Default::default()
        };
        let at = Transform::from_translation(anchor + turn * metres(light.position));
        commands.spawn((lamp, point, at, Visibility::Hidden, ChildOf(root)));
    }
}

/// Lights the lamps for the stage of the look and gives the shadows to the ones that count.
pub(crate) fn light_lamps(
    registry: Option<Res<AshfoxLookRegistry>>,
    time: Option<Res<Time>>,
    look: Res<AshfoxRegionalLook>,
    cameras: Query<&GlobalTransform, With<AshfoxLookCamera>>,
    mut lamps: Query<(
        Entity,
        &RegionalLamp,
        &GlobalTransform,
        &mut PointLight,
        &mut Visibility,
    )>,
) {
    let plan = registry.as_ref().and_then(|r| r.get(&look.key));
    let (Some(plan), Some(camera)) = (plan, cameras.iter().next()) else {
        return;
    };
    let lumens = 4.0 * std::f32::consts::PI;
    let seconds = time.map_or(0.0, |t| t.elapsed_secs());
    let mut casting = Vec::new();
    for (entity, lamp, place, mut light, mut visibility) in &mut lamps {
        let gain = plan.emissive.candela(lamp.when);
        let wanted = if gain > 0.0 {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        if *visibility != wanted {
            *visibility = wanted;
        }
        // Two sines that never line up, offset by where the lamp stands.
        let at = place.translation();
        let phase = seconds * 7.0 + at.x + at.z * 3.0;
        let waver = 0.5 + 0.25 * (phase.sin() + (phase * 2.3).sin());
        let intensity = lamp.candela * lumens * gain * (1.0 - lamp.flicker * waver);
        if light.intensity != intensity {
            light.intensity = intensity;
        }
        if gain > 0.0 && lamp.casts {
            casting.push((camera.translation().distance_squared(at), entity));
        }
    }
    casting.sort_by(|a, b| a.0.total_cmp(&b.0));
    casting.truncate(plan.shadowed_point_lights);
    for (entity, _, _, mut light, _) in &mut lamps {
        let shadowed = casting.iter().any(|c| c.1 == entity);
        if light.shadow_maps_enabled != shadowed {
            light.shadow_maps_enabled = shadowed;
        }
    }
}
