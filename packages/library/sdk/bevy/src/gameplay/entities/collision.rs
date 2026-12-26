//! One dynamic set in the same SpatialWorld as the resident leaves.
use super::*;
use crate::foundation::regional::spatial::{Instance, SpatialBody};
use std::{collections::HashMap, sync::Arc};

/// Shared decoded geometry and world-space contact velocity in metres per second.
#[derive(Component)]
pub struct EntityCollider {
    /// Immutable geometry, shared across actors.
    pub body: Arc<SpatialBody>,
    /// Linear velocity at the root.
    pub velocity: DVec3,
}

#[derive(Default, Resource)]
pub(super) struct Members(HashMap<String, (Entity, Arc<SpatialBody>)>);

type ColliderRoot = (
    Entity,
    &'static AshfoxInstance,
    &'static EntityCollider,
    &'static Transform,
    &'static GlobalTransform,
    Option<&'static AshfoxSocketMap>,
    Option<&'static ChildOf>,
);

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Collision<'w, 's> {
    members: ResMut<'w, Members>,
    map: Res<'w, AshfoxInstanceMap>,
    roots: Query<'w, 's, ColliderRoot, With<EntityPose>>,
    globals: Query<'w, 's, &'static GlobalTransform>,
    origin: Res<'w, crate::OriginAnchor>,
    config: Res<'w, crate::AshfoxOriginConfig>,
}
impl Collision<'_, '_> {
    fn sync(&mut self, world: &mut SpatialWorld) {
        let members = &mut self.members.0;
        let active = |instance: &AshfoxInstance| {
            self.map.is_ready(&instance.key) && self.map.resident(instance)
        };
        if members.is_empty() && self.roots.is_empty() {
            return;
        }
        let mut changed = false;
        let mut count = 0;
        for (id, key, collider, ..) in &self.roots {
            if active(key) {
                count += 1;
                changed |= members
                    .get(key.key.as_str())
                    .is_none_or(|(e, body)| *e != id || !Arc::ptr_eq(body, &collider.body));
            }
        }
        if changed || members.len() != count {
            members.clear();
            let mut items = Vec::with_capacity(count);
            for (id, key, body, ..) in &self.roots {
                if active(key) {
                    let name = key.key.as_str().to_owned();
                    members.insert(name.clone(), (id, body.body.clone()));
                    items.push(Instance::new(name, &body.body, Frame::IDENTITY));
                }
            }
            world.pose(&items, 0., |_, _| DVec3::ZERO);
        }
        if members.is_empty() {
            return;
        }
        let origin = self.origin.cell.0.as_dvec3() * self.config.cell_size_m;
        world.refit(0., |name, key| {
            let (_, _, body, local, g, sockets, parent) = self.roots.get(members[name].0).unwrap();
            // Build root axes in query precision. Expanding a unit f32 quaternion
            // into a matrix first can shrink a turning deck at its edges.
            let frame = if parent.is_none() {
                let q = local.rotation.as_dquat().normalize();
                Frame {
                    pos: (origin + local.translation.as_dvec3()).into(),
                    basis: [DVec3::X, DVec3::Y, DVec3::Z]
                        .map(|v| (q * (local.scale.as_dvec3() * v)).into()),
                }
            } else {
                absolute(*g, origin)
            };
            let resolved = key.map_or(frame, |k| {
                sockets
                    .and_then(|m| m.cue_target(k).ok())
                    .and_then(|id| self.globals.get(id).ok())
                    .map_or_else(
                        || frame.compose(body.body.frames[k]),
                        |g| absolute(*g, origin),
                    )
            });
            (resolved, body.velocity)
        });
    }
}
pub(super) fn prepare(world: Option<ResMut<SpatialWorld>>, mut collision: Collision) {
    if let Some(mut world) = world {
        world.frame();
        collision.sync(&mut world);
    }
}
pub(super) fn publish(world: Option<ResMut<SpatialWorld>>, mut collision: Collision) {
    if let Some(mut world) = world {
        collision.sync(&mut world);
    }
}
