//! Owner of the lamps of regional tiles. Guarantees: a lamp stands with its tile and goes with it,
//! burns as bright as the look would burn the same candela at its stage, a room's lamp only while
//! the camera is in that room, and only the nearest ones cast shadows.
//!
//! Bevy clusters the point lights of a view, so every lamp of a tile stands and none is pooled. A
//! room's lamp casts no shadow of its walls from far off; seen from outside, the windows glow by
//! their material instead.

use super::spawn::{anchor_of, quarter};
use crate::regional::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::regional::{
    RegionalHeader, RegionalLight, RegionalLightWhen, RegionalPlacement,
};
use ashfox_bevy_look::render::AshfoxLookCamera;
use ashfox_bevy_look::{
    AshfoxLookPlan, AshfoxLookRegistry, EnvironmentEnergySource, LookStage, parse_hex_srgb,
    plan_world_look_from_json, srgb_bytes_to_linear,
};
use bevy::camera::visibility::Visibility;
use bevy::color::Color;
use bevy::ecs::component::Component;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::query::With;
use bevy::ecs::system::{Commands, Local, Query, Res};
use bevy::light::PointLight;
use bevy::math::{DVec3, Vec3};
use bevy::time::Time;
use bevy::transform::components::{GlobalTransform, Transform};
use serde_json::{Value, json};

#[derive(Component)]
pub(crate) struct RegionalLamp {
    candela: f32,
    flicker: f32,
    outdoor: bool,
    casts: bool,
    /// Corners of the room, from the lamp.
    room: Option<[Vec3; 2]>,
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
        let Some(lamp) = lamp(light, |blocks| turn * metres(blocks)) else {
            continue;
        };
        let Ok(srgb) = parse_hex_srgb(&light.color, "light.color") else {
            continue;
        };
        let [r, g, b] = srgb_bytes_to_linear(srgb);
        let point = PointLight {
            color: Color::linear_rgb(r, g, b),
            intensity: 0.0,
            range: light.radius,
            radius: 0.0,
            ..Default::default()
        };
        let at = Transform::from_translation(anchor + turn * metres(light.position));
        commands.spawn((lamp, point, at, Visibility::Hidden, ChildOf(root)));
    }
}

fn lamp(light: &RegionalLight, turned: impl Fn([f64; 3]) -> Vec3) -> Option<RegionalLamp> {
    if light.intensity <= 0.0 || light.radius <= 0.0 {
        return None;
    }
    let room = light.enclosure.map(|room| {
        let at = turned(light.position);
        let [a, b] = [room.min, room.max].map(|corner| turned(corner) - at);
        [a.min(b), a.max(b)]
    });
    Some(RegionalLamp {
        candela: light.intensity,
        flicker: light.flicker,
        outdoor: light.when == RegionalLightWhen::Night,
        casts: light.shadow.unwrap_or(true),
        room,
    })
}

/// Lumens of one candela, out of doors and in a room, asked of the look planner for one lamp of
/// each so that regional lamps and the lamps of a manifest are converted by the same rule.
fn lumens(scene: &[u8], plan: &AshfoxLookPlan) -> Option<[f32; 2]> {
    let scene: Value = serde_json::from_slice(scene).ok()?;
    let unit = |id: &str| json!([{ "id": id, "position": [0, 0, 0], "color": "#ffffff", "radius": 1, "intensity": 1 }]);
    let mut state = scene.get("worldState")?.clone();
    state["nightLights"] = unit("out");
    state["interiorLights"] = unit("in");
    let world = json!({ "atmosphere": scene.get("atmosphere")?, "worldState": state });
    let asked = plan_world_look_from_json(
        plan.source_key.clone(),
        world.to_string().as_bytes(),
        Some(plan.stage),
        EnvironmentEnergySource::default(),
    )
    .ok()?;
    Some(["out", "in"].map(|id| {
        let lit = asked.lights.iter().find(|l| l.id == id);
        lit.map_or(0.0, |l| l.intensity_lumens)
    }))
}

/// Lights the lamps for the stage of the look and the place of the camera.
pub(crate) fn light_lamps(
    state: Res<AshfoxRegionalState>,
    registry: Option<Res<AshfoxLookRegistry>>,
    time: Option<Res<Time>>,
    cameras: Query<&GlobalTransform, With<AshfoxLookCamera>>,
    mut lamps: Query<(
        Entity,
        &RegionalLamp,
        &GlobalTransform,
        &mut PointLight,
        &mut Visibility,
    )>,
    mut gains: Local<Option<(String, LookStage, [f32; 2])>>,
) {
    let plan = registry.as_ref().and_then(|r| r.values().next());
    let (Some(plan), Some(scene), Some(camera)) = (plan, state.scene(), cameras.iter().next())
    else {
        return;
    };
    let generation = state.generation().unwrap_or_default();
    let asked = gains
        .as_ref()
        .is_none_or(|(of, stage, _)| of != generation || *stage != plan.stage);
    if asked {
        let lumens = lumens(scene, plan).unwrap_or_default();
        *gains = Some((generation.to_owned(), plan.stage, lumens));
    }
    let [out, inside] = gains.as_ref().map_or([0.0; 2], |g| g.2);
    let seconds = time.map_or(0.0, |t| t.elapsed_secs());
    let mut casting = Vec::new();
    for (entity, lamp, place, mut light, mut visibility) in &mut lamps {
        let from = camera.translation() - place.translation();
        let in_room = lamp
            .room
            .is_none_or(|[low, high]| from.cmpge(low).all() && from.cmple(high).all());
        let gain = if lamp.outdoor {
            out
        } else if in_room {
            inside
        } else {
            0.0
        };
        let wanted = if gain > 0.0 {
            Visibility::Inherited
        } else {
            Visibility::Hidden
        };
        if *visibility != wanted {
            *visibility = wanted;
        }
        // Two sines that never line up, offset by where the lamp stands.
        let phase = seconds * 7.0 + place.translation().x + place.translation().z * 3.0;
        let waver = 0.5 + 0.25 * (phase.sin() + (phase * 2.3).sin());
        let intensity = lamp.candela * gain * (1.0 - lamp.flicker * waver);
        if light.intensity != intensity {
            light.intensity = intensity;
        }
        if gain > 0.0 && lamp.casts {
            casting.push((from.length_squared(), entity));
        }
    }
    casting.sort_by(|a, b| a.0.total_cmp(&b.0));
    casting.truncate(plan.shadowed_point_lights);
    for (entity, _, _, mut light, _) in &mut lamps {
        let shadowed = casting.iter().any(|(_, e)| *e == entity);
        if light.shadow_maps_enabled != shadowed {
            light.shadow_maps_enabled = shadowed;
        }
    }
}
