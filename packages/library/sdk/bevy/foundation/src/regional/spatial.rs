//! ECS resources and floating origin for the shared collision index.
use crate::{AshfoxOriginConfig, AshfoxSet, OriginAnchor};
use ashfox_spatial::spatial as sdk;
pub use ashfox_spatial::spatial::*;
use bevy::math::DVec3 as V;
use bevy::prelude::{
    App, Commands, First, IntoScheduleConfigs, Plugin, Res, ResMut, Resource, Update,
};
use bevy::prelude::{Deref, DerefMut};

/// Rigid placement in the shared block grid. One positive turn carries +Z to +X.
#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct GridPlacement {
    /// Offset in whole blocks of this region.
    pub blocks: [i32; 3],
    /// Yaw in quarter turns, modulo four.
    pub turns: u8,
}
impl GridPlacement {
    /// Rotate a region-local direction into presentation space.
    pub fn rotate(self, mut v: V) -> V {
        for _ in 0..self.turns % 4 {
            v = V::new(v.z, v.y, -v.x);
        }
        v
    }
    /// Inverse rotation for directions.
    pub fn inverse(self, v: V) -> V {
        Self {
            turns: self.turns.wrapping_neg(),
            ..self
        }
        .rotate(v)
    }
    /// Map local metres to absolute presentation metres.
    pub fn present(self, at: V, block_meters: f64) -> V {
        self.rotate(at) + V::from_array(self.blocks.map(f64::from)) * block_meters
    }
    /// Map absolute presentation metres to local query metres.
    pub fn local(self, at: V, block_meters: f64) -> V {
        self.inverse(at - self.present(V::ZERO, block_meters))
    }
}

/// Collision trees with the presentation origin of this ECS world.
#[derive(Resource, Deref, DerefMut)]
pub struct SpatialWorld {
    #[deref]
    inner: sdk::SpatialWorld,
    origin: V,
    frame: (GridPlacement, f64),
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
                frame: Default::default(),
            },
            SpatialAllowance(credit),
        ))
    }
    /// Bind the presentation transform before publishing a generation.
    pub fn place(&mut self, placement: GridPlacement, meters: f64) {
        self.frame = (placement, meters);
    }
    /// Convert a camera-relative pose after OriginShift to region-local metres.
    pub fn world_point(&self, local: V) -> V {
        self.frame.0.local(self.origin + local, self.frame.1)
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
        app.add_systems(Update, sync_origin.after(AshfoxSet::StreamDiff));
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
