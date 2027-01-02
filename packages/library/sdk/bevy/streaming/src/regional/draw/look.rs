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
    mut planned: Local<Option<(u64, AssetKey)>>,
    mut sky: Local<Option<(AssetKey, ashfox_bevy_look::LookManifestSection)>>,
) {
    let Some(mut registry) = registry else {
        return;
    };
    // Query ownership can change without replacing the sky. Keep the last plan inputs
    // when the original placement retires, until the presentation closes.
    if state.slots.iter().all(|s| s.key().is_none()) {
        *sky = None;
    }
    let owner = sky
        .as_ref()
        .and_then(|(key, _)| state.get(key))
        .or_else(|| sky.is_none().then_some(&state.slots[0]));
    if let Some(slot) = owner
        && let Some(region) = &slot.open
        && planned.as_ref().map(|p| p.0) != slot.serial()
    {
        *sky = Some((slot.key().unwrap().clone(), region.look.clone()));
    }
    let open = sky
        .as_ref()
        .and_then(|_| {
            owner
                .and_then(|s| s.serial())
                .or_else(|| planned.as_ref().map(|p| p.0))
        })
        .map(|serial| (serial, look.key.clone()));
    if open == *planned && !look.is_changed() {
        return;
    }
    if let Some((_, old)) = planned.as_ref()
        && open.as_ref().is_none_or(|(_, key)| key != old)
    {
        registry.remove(old);
    }
    if let (Some((_, key)), Some((_, scene))) = (&open, sky.as_ref()) {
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

use ashfox_bevy_foundation::regional::{
    acoustics::{Observation, RoomProbe, RoomProgram},
    spatial::{SpatialAllowance, SpatialWorld},
};
use ashfox_bevy_look::interiors::ShelteredEye;

#[derive(Default)]
pub(crate) struct Observer {
    generation: Option<String>,
    program: RoomProgram,
    probe: Option<RoomProbe>,
    measured: Option<(u64, Observation)>,
}

type View = (
    bevy::prelude::Entity,
    bevy::prelude::Ref<'static, ashfox_bevy_look::render::AshfoxLookCamera>,
    &'static bevy::prelude::GlobalTransform,
    Option<&'static Observation>,
    Option<&'static ShelteredEye>,
);

type RegionalView<'w> = (
    Res<'w, AshfoxRegionalState>,
    Res<'w, AshfoxRegionalLook>,
    Res<'w, crate::regional::AshfoxRegionalGround>,
);

/// Sample after propagation, before metering and the sound intake.
pub(crate) fn observe(
    (state, look, ground): RegionalView,
    spatial: Option<Res<SpatialWorld>>,
    mut allowance: Option<ResMut<SpatialAllowance>>,
    mut observer: Local<Observer>,
    time: Res<bevy::prelude::Time>,
    mut commands: bevy::prelude::Commands,
    cameras: bevy::prelude::Query<View>,
) {
    let observer = &mut *observer;
    if observer.generation.as_deref() != state.generation() {
        observer.generation = state.generation().map(str::to_owned);
        observer.program = state
            .scene()
            .and_then(|bytes| RoomProgram::read(bytes).ok())
            .unwrap_or_default();
        observer.probe = None;
        observer.measured = None;
    }
    for (entity, camera, at, prior, limit) in &cameras {
        let Some(((world, credit), open)) = spatial
            .as_deref()
            .zip(allowance.as_deref_mut())
            .zip(state.open.as_ref())
            .filter(|_| camera.key == look.key)
        else {
            if prior.is_some() {
                commands
                    .entity(entity)
                    .remove::<(Observation, ShelteredEye)>();
            }
            continue;
        };
        let at = world.world_point(at.translation().as_dvec3());
        let field = ground.field(at, true, None);
        // Reuse only a complete measurement. Blending still advances every frame.
        let mut sample = if let Some((epoch, last)) = &observer.measured
            && *epoch == world.epoch()
            && last.at == at
            && Some(last.field) == field
            && &last.revision == world.revision()
        {
            last.clone()
        } else {
            let probe = observer.probe.get_or_insert_with(|| RoomProbe::new(world));
            let sample = probe.observe_light(
                world,
                credit,
                at,
                &observer.program,
                state.index().map(|i| &i.header),
                |p| {
                    if p == at {
                        field
                    } else {
                        ground.field(p, true, None)
                    }
                },
            );
            observer.measured = sample
                .room
                .measured_at
                .map(|_| (world.epoch(), sample.clone()));
            sample
        };
        sample.blend(
            prior.filter(|_| !camera.is_changed()),
            time.delta_secs_f64(),
        );
        let floor = (!sample.field.rain).then_some(open.look.world_state.min_ev100);
        if limit.map(|l| l.0) != floor {
            if let Some(value) = floor {
                commands.entity(entity).insert(ShelteredEye(value));
            } else {
                commands.entity(entity).remove::<ShelteredEye>();
            }
        }
        commands.entity(entity).insert(sample);
    }
}
