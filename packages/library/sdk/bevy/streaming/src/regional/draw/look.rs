//! The look of a regional world is planned from its scene file and registered under one key, so a
//! host binds its camera and sun to that key and names a stage.

use super::super::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::AssetKey;
use ashfox_bevy_look::{AshfoxLookRegistry, EnvironmentEnergySource, plan_world_time};
use bevy::ecs::change_detection::DetectChanges;
use bevy::ecs::resource::Resource;
use bevy::ecs::system::{Local, Res, ResMut};
use bevy::log::error;

/// The look of the regional world.
#[derive(Resource, Debug, Clone)]
pub struct AshfoxRegionalLook {
    /// The key the plan of the scene file is registered under.
    pub key: AssetKey,
    /// The stage of the day; `None` is the default stage of the scene file.
    pub stage: Option<String>,
    /// Elapsed seconds from the selected key. Negative times wrap.
    pub seconds: f64,
}

impl Default for AshfoxRegionalLook {
    fn default() -> Self {
        Self {
            key: AssetKey::new("regional").expect("a plain key"),
            stage: None,
            seconds: 0.,
        }
    }
}

/// Plans when a world opens or the host asks for another stage, and takes the plan down with the
/// world.
pub(crate) fn bind_look(
    state: Res<AshfoxRegionalState>,
    look: Res<AshfoxRegionalLook>,
    registry: Option<ResMut<AshfoxLookRegistry>>,
    mut planned: Local<Option<(String, AssetKey)>>,
) {
    let Some(mut registry) = registry else {
        return;
    };
    let open = state
        .generation()
        .map(|of| (of.to_owned(), look.key.clone()));
    if open == *planned && !look.is_changed() {
        return;
    }
    if let Some((_, old)) = planned.as_ref()
        && open.as_ref().is_none_or(|(_, key)| key != old)
    {
        registry.remove(old);
    }
    if let (Some((_, key)), Some(scene)) = (&open, state.open.as_ref().map(|o| &o.look)) {
        let source = EnvironmentEnergySource::default();
        let plan = plan_world_time(
            key.clone(),
            scene,
            look.stage.as_deref(),
            look.seconds,
            source,
        );
        if let Err(e) = plan.and_then(|plan| registry.set(plan)) {
            registry.remove(key);
            error!("[ashfox-bevy] the scene file has no look: {e}");
        }
    }
    *planned = open;
}

/// Read the propagated eye in the same world frame as the committed spans.
pub(crate) fn meter_terrain(
    state: Res<AshfoxRegionalState>,
    look: Res<AshfoxRegionalLook>,
    ground: Res<crate::regional::AshfoxRegionalGround>,
    anchor: super::spawn::Origin,
    mut commands: bevy::prelude::Commands,
    cameras: bevy::prelude::Query<(
        bevy::prelude::Entity,
        &ashfox_bevy_look::render::AshfoxLookCamera,
        &bevy::prelude::GlobalTransform,
        Option<&ashfox_bevy_look::interiors::ShelteredEye>,
    )>,
) {
    use ashfox_bevy_look::interiors::ShelteredEye;
    let floor = state.open.as_ref().map(|o| o.look.world_state.min_ev100);
    let origin = anchor.anchor_cell().0.as_dvec3() * anchor.config().cell_size_m;
    for (entity, camera, at, prior) in &cameras {
        let limit = floor.filter(|_| {
            camera.key == look.key && ground.sheltered(origin + at.translation().as_dvec3())
        });
        if prior.map(|p| p.0) == limit {
            continue;
        }
        if let Some(value) = limit {
            commands.entity(entity).insert(ShelteredEye(value));
        } else {
            commands.entity(entity).remove::<ShelteredEye>();
        }
    }
}
