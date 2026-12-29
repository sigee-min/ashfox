use crate::{AnimationError, AshfoxAnimationActor, evaluation};
use ashfox_bevy_foundation::SocketId;
use bevy::platform::collections::HashMap;
use bevy::prelude::{
    ChildOf, Commands, Component, DetectChanges, Entity, On, Query, Ref, Remove, Transform,
};
use std::sync::Arc;

/// Mapping from validated [`SocketId`] names to bone entities on an actor rig.
#[derive(Component, Debug, Default, Clone)]
pub struct AshfoxSocketMap {
    pub(crate) pose: Arc<evaluation::Rig>,
    pub(crate) sockets: HashMap<String, Entity>,
    pub(crate) joints: HashMap<String, Entity>,
}

impl AshfoxSocketMap {
    /// Creates an empty socket map.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a bone entity for a typed [`SocketId`].
    pub fn insert(&mut self, socket: SocketId, bone_entity: Entity) {
        self.sockets.insert(socket.into(), bone_entity);
    }

    /// Resolve a joint or socket on this instance.
    pub fn cue_target(&self, anchor: &str) -> Result<Entity, AnimationError> {
        match (self.joints.get(anchor), self.sockets.get(anchor)) {
            (Some(e), None) | (None, Some(e)) => Ok(*e),
            (None, None) => Err(AnimationError::Binding(format!(
                "missing cue target '{anchor}'"
            ))),
            _ => Err(AnimationError::Binding(format!(
                "ambiguous cue target '{anchor}'"
            ))),
        }
    }

    /// Resolves the bone entity for `socket`.
    pub fn resolve(&self, socket: &SocketId) -> Result<Entity, AnimationError> {
        self.sockets
            .get(socket.as_str())
            .copied()
            .ok_or_else(|| AnimationError::UnknownSocket {
                socket: socket.as_str().to_owned(),
            })
    }
}

/// Attaches an entity to a host actor's typed socket via Bevy [`ChildOf`].
#[derive(Component, Debug, Clone)]
pub struct AshfoxSocketAttachment {
    /// Host actor entity carrying [`AshfoxSocketMap`].
    pub host: Entity,
    /// Target socket identifier on the host rig.
    pub socket: SocketId,
    /// Local transform offset relative to the socket bone.
    pub local_transform: Transform,
}

pub(crate) fn sync_actor_sockets(
    mut commands: Commands,
    hosts: Query<Ref<AshfoxSocketMap>>,
    attachments: Query<(Entity, Ref<AshfoxSocketAttachment>, Option<&ChildOf>)>,
) {
    for (entity, attachment, current_parent) in &attachments {
        let Ok(socket_map) = hosts.get(attachment.host) else {
            continue;
        };
        if current_parent.is_some() && !attachment.is_changed() && !socket_map.is_changed() {
            continue;
        }
        let Ok(bone) = socket_map.resolve(&attachment.socket) else {
            continue;
        };
        let already_bound = current_parent.is_some_and(|c| c.parent() == bone);
        if !already_bound || attachment.is_changed() {
            commands
                .entity(entity)
                .insert((ChildOf(bone), attachment.local_transform));
        }
    }
}

pub(crate) fn detach(
    removed: On<Remove<AshfoxSocketAttachment>>,
    items: Query<&AshfoxSocketAttachment>,
    mut actors: Query<(&mut AshfoxAnimationActor, &AshfoxSocketMap)>,
    mut commands: Commands,
) {
    if let Ok(item) = items.get(removed.entity)
        && let Ok((mut actor, map)) = actors.get_mut(item.host)
        && map.pose.sockets.contains_key(item.socket.as_str())
    {
        actor.controls.grip = false;
        actor.controls.reactions.remove("recoil");
    }
    commands.entity(removed.entity).try_remove::<ChildOf>();
}
