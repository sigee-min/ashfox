//! Owner of the lamps of regional tiles. Guarantees: a lamp stands with its tile and goes with it
//! and burns as bright as the look would burn the same candela, wherever the camera is, so that
//! nothing jumps as it passes a door. A lamp under the ground burns at every stage.
//!
//! Bevy clusters the point lights of a view, so every lamp of a tile stands and none is pooled.
//! Shadows go by the look's own ranking, outdoor lamps first and then the nearest. A lamp without
//! one shines through its walls; a shadow map for every room costs more than the frame has.

use super::look::AshfoxRegionalLook;
use super::spawn::{anchor_of, quarter};
use crate::regional::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::regional::{RegionalHeader, RegionalLightWhen, RegionalPlacement};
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
use bevy::math::DVec3;
use bevy::time::Time;
use bevy::transform::components::{GlobalTransform, Transform};
use serde_json::{Value, json};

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
        if light.intensity <= 0.0 || light.radius <= 0.0 {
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

/// Lumens of one candela, out of doors and in a room, asked of the look planner for one lamp of
/// each so that regional lamps and the lamps of a manifest are converted by the same rule.
fn lumens(scene: &[u8], plan: &AshfoxLookPlan, stage: LookStage) -> Option<[f32; 2]> {
    let scene: Value = serde_json::from_slice(scene).ok()?;
    let unit = |id: &str| json!([{ "id": id, "position": [0, 0, 0], "color": "#ffffff", "radius": 1, "intensity": 1 }]);
    let mut state = scene.get("worldState")?.clone();
    state["nightLights"] = unit("out");
    state["interiorLights"] = unit("in");
    let world = json!({ "atmosphere": scene.get("atmosphere")?, "worldState": state });
    let asked = plan_world_look_from_json(
        plan.source_key.clone(),
        world.to_string().as_bytes(),
        Some(stage),
        EnvironmentEnergySource::default(),
    )
    .ok()?;
    Some(["out", "in"].map(|id| {
        let lit = asked.lights.iter().find(|l| l.id == id);
        lit.map_or(0.0, |l| l.intensity_lumens)
    }))
}

/// Lights the lamps for the stage of the look and gives the shadows to the ones that count.
pub(crate) fn light_lamps(
    state: Res<AshfoxRegionalState>,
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
    mut gains: Local<Option<(String, LookStage, [f32; 3])>>,
) {
    let plan = registry.as_ref().and_then(|r| r.get(&look.key));
    let (Some(plan), Some(scene), Some(camera)) = (plan, state.scene(), cameras.iter().next())
    else {
        return;
    };
    let generation = state.generation().unwrap_or_default();
    let asked = gains
        .as_ref()
        .is_none_or(|(of, stage, _)| of != generation || *stage != plan.stage);
    if asked {
        let [out, room] = lumens(scene, plan, plan.stage).unwrap_or_default();
        // Under the ground it is night at any hour.
        let [_, cellar] = lumens(scene, plan, LookStage::Night).unwrap_or_default();
        *gains = Some((generation.to_owned(), plan.stage, [out, room, cellar]));
    }
    let [out, room, cellar] = gains.as_ref().map_or([0.0; 3], |g| g.2);
    let seconds = time.map_or(0.0, |t| t.elapsed_secs());
    let mut casting = Vec::new();
    for (entity, lamp, place, mut light, mut visibility) in &mut lamps {
        let gain = match lamp.when {
            RegionalLightWhen::Night => out,
            RegionalLightWhen::Interior => room,
            RegionalLightWhen::Basement => cellar,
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
        let at = place.translation();
        let phase = seconds * 7.0 + at.x + at.z * 3.0;
        let waver = 0.5 + 0.25 * (phase.sin() + (phase * 2.3).sin());
        let intensity = lamp.candela * gain * (1.0 - lamp.flicker * waver);
        if light.intensity != intensity {
            light.intensity = intensity;
        }
        if gain > 0.0 && lamp.casts {
            let indoors = lamp.when != RegionalLightWhen::Night;
            casting.push((indoors, camera.translation().distance_squared(at), entity));
        }
    }
    casting.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    casting.truncate(plan.shadowed_point_lights);
    for (entity, _, _, mut light, _) in &mut lamps {
        let shadowed = casting.iter().any(|c| c.2 == entity);
        if light.shadow_maps_enabled != shadowed {
            light.shadow_maps_enabled = shadowed;
        }
    }
}
