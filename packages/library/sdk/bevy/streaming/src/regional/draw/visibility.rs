//! Clip the primary observer's drawn page ranges, in the same grid as its committed cells.
use crate::regional::AshfoxRegionalState;
use ashfox_bevy_foundation::{AshfoxOriginConfig, OriginAnchor};
use ashfox_voxel_core::{Bounds, RoomView};
use bevy::{camera::primitives::Aabb, math::DVec3, prelude::*};

use super::{
    material::RegionalTerrainMaterial,
    trim::Detail,
    voxel_material::{Ground, Shell},
};

type RegionalMeshes = Or<(
    With<MeshMaterial3d<Ground>>,
    With<MeshMaterial3d<Shell>>,
    With<MeshMaterial3d<RegionalTerrainMaterial>>,
    With<MeshMaterial3d<Detail>>,
)>;

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Primary<'w, 's> {
    bounds: Query<'w, 's, (&'static GlobalTransform, &'static Aabb), RegionalMeshes>,
    state: Res<'w, AshfoxRegionalState>,
    config: Res<'w, AshfoxOriginConfig>,
    anchor: Option<Res<'w, OriginAnchor>>,
}

pub(super) struct Aperture {
    view: RoomView,
    placement: crate::regional::GridPlacement,
    offset: DVec3,
    meters: f64,
}

impl Primary<'_, '_> {
    pub(super) fn clip(&self, view: &Aperture, meshes: &mut Vec<Entity>) {
        meshes.retain(|&id| {
            self.bounds
                .get(id)
                .ok()
                .is_none_or(|(tf, bounds)| view.sees(tf, bounds))
        });
    }

    pub(super) fn room_view(
        &self,
        camera: &GlobalTransform,
        projection: &Projection,
    ) -> Option<Aperture> {
        let Projection::Perspective(p) = projection else {
            return None;
        };
        let open = self.state.open.as_ref()?;
        let meters = open.index.header.block_meters;
        let offset = self.anchor.as_ref().map_or(DVec3::ZERO, |a| {
            a.cell.0.as_dvec3() * self.config.cell_size_m
        });
        let eye = open
            .placement
            .local(offset + camera.translation().as_dvec3(), meters)
            / meters;
        if p.near_clip_plane.truncate() != Vec3::NEG_Z
            || f64::from(p.near_clip_plane.w.abs().max(p.near)) > meters / 8.
            || p.fov > 100f32.to_radians()
            || p.aspect_ratio > 3.
            || eye.distance(open.eye) > 0.0005
        {
            return None;
        }
        let cell = self
            .state
            .voxel_cell(eye.floor().as_ivec3().to_array())
            .ok()?;
        let view = open
            .voxels
            .as_ref()?
            .live
            .load()
            .snapshot()
            .room_view(cell.0, eye.to_array())?;
        let stats = self.state.stats()?;
        (stats.settled && stats.ready_for_view && stats.failed == 0).then_some(Aperture {
            view,
            placement: open.placement,
            offset,
            meters,
        })
    }
}

impl Aperture {
    fn sees(&self, transform: &GlobalTransform, bounds: &Aabb) -> bool {
        let center = self.offset + transform.transform_point(bounds.center.into()).as_dvec3();
        let radius = Vec3::from(transform.affine().matrix3.abs() * bounds.half_extents).as_dvec3();
        let center = self.placement.local(center, self.meters);
        let radius = self.placement.inverse(radius).abs();
        self.view.intersects(Bounds {
            min: ((center - radius) / self.meters).to_array(),
            max: ((center + radius) / self.meters).to_array(),
        })
    }
}
