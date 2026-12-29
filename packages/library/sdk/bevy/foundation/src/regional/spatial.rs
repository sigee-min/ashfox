//! ECS resources and floating origin for the shared collision index.
use crate::{AshfoxOriginConfig, AshfoxSet, OriginAnchor};
use ashfox_spatial::spatial as sdk;
pub use ashfox_spatial::spatial::*;
use bevy::math::DVec3 as V;
use bevy::prelude::{
    App, Commands, First, IntoScheduleConfigs, Plugin, Res, ResMut, Resource, Update,
};
use bevy::prelude::{Deref, DerefMut};

/// Collision trees with the presentation origin of this ECS world.
#[derive(Resource, Deref, DerefMut)]
pub struct SpatialWorld {
    #[deref]
    inner: sdk::SpatialWorld,
    origin: V,
}
/// Work credit for the current ECS frame.
#[derive(Resource, Deref, DerefMut)]
pub struct SpatialAllowance(
    /// Credit owned by this resource.
    pub sdk::SpatialAllowance,
);
impl SpatialWorld {
    /// Allocate a collision resource with initial frame credit.
    pub fn new(
        revision: super::RegionalRevision,
        block_meters: f64,
        tile_blocks: u32,
        budget: SpatialBudget,
        layers: SpatialLayers,
    ) -> Result<(Self, SpatialAllowance), super::RegionalError> {
        let (inner, credit) =
            sdk::SpatialWorld::new(revision, block_meters, tile_blocks, budget, layers)?;
        Ok((
            Self {
                inner,
                origin: V::ZERO,
            },
            SpatialAllowance(credit),
        ))
    }
    /// Convert a local probe or pose after OriginShift to absolute metres.
    pub fn world_point(&self, local: V) -> V {
        self.origin + local
    }
}
/// Replenish a shared frame budget on both server and client.
pub struct SpatialPlugin;
impl Plugin for SpatialPlugin {
    fn build(&self, app: &mut App) {
        app.add_systems(
            First,
            |world: Option<ResMut<SpatialWorld>>, mut commands: Commands| {
                if let Some(mut world) = world {
                    commands.insert_resource(SpatialAllowance(world.next_frame()));
                }
            },
        );
        app.add_systems(
            Update,
            sync_origin
                .after(AshfoxSet::OriginShift)
                .before(AshfoxSet::StreamDiff),
        );
    }
}
fn sync_origin(
    anchor: Option<Res<OriginAnchor>>,
    config: Option<Res<AshfoxOriginConfig>>,
    world: Option<ResMut<SpatialWorld>>,
) {
    if let (Some(anchor), Some(config), Some(mut world)) = (anchor, config, world) {
        world.origin = anchor.cell.0.as_dvec3() * config.cell_size_m;
    }
}
