//! One dynamic set in the same SpatialWorld as the resident leaves.
use super::*;
use crate::foundation::regional::spatial::{Instance, RigidVelocity, SpatialBody};
use std::{collections::HashMap, sync::Arc};

/// Optional world-space spin in radians per second about the current entity root.
/// Omit for pure translation. Socket poses locate geometry, never the rotation pivot.
#[derive(Component, Default)]
pub struct ColliderSpin(pub DVec3);

/// Shared geometry and root motion. Non-finite linear or angular velocities exclude
/// the collider until corrected. Add [`ColliderSpin`] for rotating contacts.
#[derive(Component)]
pub struct EntityCollider {
    /// Immutable geometry, shared across actors.
    pub body: Arc<SpatialBody>,
    /// World-space linear velocity at the root in metres per second.
    pub velocity: DVec3,
}

#[derive(Default, Resource)]
pub(super) struct Members(HashMap<String, (Entity, Arc<SpatialBody>)>);

type ColliderRoot = (
    Entity,
    &'static AshfoxInstance,
    &'static EntityCollider,
    Option<&'static ColliderSpin>,
    &'static Transform,
    Option<&'static AshfoxSocketMap>,
    Option<&'static ChildOf>,
);

#[derive(bevy::ecs::system::SystemParam)]
pub(super) struct Collision<'w, 's> {
    members: ResMut<'w, Members>,
    map: Res<'w, AshfoxInstanceMap>,
    roots: Query<'w, 's, ColliderRoot, With<EntityPose>>,
    transforms: bevy::transform::helper::TransformHelper<'w, 's>,
    origin: Res<'w, crate::OriginAnchor>,
    config: Res<'w, crate::AshfoxOriginConfig>,
}
impl Collision<'_, '_> {
    fn sync(&mut self, world: &mut SpatialWorld) {
        let members = &mut self.members.0;
        let active = || {
            self.roots.iter().filter(|(_, instance, body, spin, ..)| {
                body.velocity.is_finite()
                    && spin.is_none_or(|s| s.0.is_finite())
                    && self.map.is_ready(&instance.key)
                    && self.map.resident(instance)
            })
        };
        if members.is_empty() && self.roots.is_empty() {
            return;
        }
        let mut changed = false;
        let mut count = 0;
        for (id, key, collider, ..) in active() {
            count += 1;
            changed |= members
                .get(key.key.as_str())
                .is_none_or(|(e, body)| *e != id || !Arc::ptr_eq(body, &collider.body));
        }
        if changed || members.len() != count {
            members.clear();
            let mut items = Vec::with_capacity(count);
            for (id, key, body, ..) in active() {
                let name = key.key.as_str().to_owned();
                members.insert(name.clone(), (id, body.body.clone()));
                items.push(Instance::new(name, &body.body, Frame::IDENTITY));
            }
            world.pose(&items, 0., |_, _| DVec3::ZERO);
        }
        if members.is_empty() {
            return;
        }
        let origin = self.origin.cell.0.as_dvec3() * self.config.cell_size_m;
        world.refit(0., |name, key| {
            let (id, _, body, spin, local, sockets, parent) =
                self.roots.get(members[name].0).unwrap();
            // Placement commits precede propagation. Sample the same local hierarchy as FixedPose.
            let current = |node| {
                self.transforms
                    .compute_global_transform(node)
                    .ok()
                    .map(|t| absolute(t, origin))
            };
            // Build root axes in query precision. Expanding a unit f32 quaternion
            // into a matrix first can shrink a turning deck at its edges.
            let frame = parent.and_then(|_| current(id)).unwrap_or_else(|| {
                let q = local.rotation.as_dquat().normalize();
                Frame {
                    pos: (origin + local.translation.as_dvec3()).into(),
                    basis: [DVec3::X, DVec3::Y, DVec3::Z]
                        .map(|v| (q * (local.scale.as_dvec3() * v)).into()),
                }
            });
            let resolved = key.map_or(frame, |k| {
                sockets
                    .and_then(|map| map.cue_target(k).ok())
                    .and_then(current)
                    .unwrap_or_else(|| frame.compose(body.body.frames[k]))
            });
            (
                resolved,
                RigidVelocity {
                    linear: body.velocity,
                    angular_velocity: spin.map_or(DVec3::ZERO, |s| s.0),
                    pivot: frame.pos.into(),
                },
            )
        });
    }
}
pub(super) fn publish(world: Option<ResMut<SpatialWorld>>, mut collision: Collision) {
    if let Some(mut world) = world {
        collision.sync(&mut world);
    }
}
