//! The look of a regional world is planned from its scene file and registered under one key, so a
//! host binds its camera and sun to that key and names a stage.

use super::super::plugin::AshfoxRegionalState;
use ashfox_bevy_foundation::AssetKey;
use ashfox_bevy_look::{AshfoxLookRegistry, EnvironmentEnergySource, LookStage, plan_world_look};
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
    pub stage: Option<LookStage>,
    /// Fraction of the interval to the next anchor in clock order.
    pub fraction: f64,
}

impl Default for AshfoxRegionalLook {
    fn default() -> Self {
        Self {
            key: AssetKey::new("regional").expect("a plain key"),
            stage: None,
            fraction: 0.,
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
        let plan = if look.fraction == 0. {
            plan_world_look(key.clone(), scene, look.stage, source)
        } else {
            let mut section = scene.clone();
            let stage = look
                .stage
                .or(section.world_state.default_stage)
                .unwrap_or_default();
            section
                .sample_time(stage, look.fraction)
                .and_then(|()| plan_world_look(key.clone(), &section, look.stage, source))
        };
        if let Err(e) = plan.and_then(|plan| registry.set(plan)) {
            error!("[ashfox-bevy] the scene file has no look: {e}");
        }
    }
    *planned = open;
}
