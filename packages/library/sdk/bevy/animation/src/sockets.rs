use crate::{AnimationError, AshfoxAnimationActor, evaluation};
use ashfox_bevy_foundation::{
    SocketId,
    assets::game::{GameArmor, GameRig},
};
use bevy::platform::collections::HashMap;
use bevy::prelude::{
    ChildOf, Commands, Component, DetectChanges, Entity, On, Query, Ref, Remove, Transform,
};
use std::sync::Arc;

/// Authored socket contract. Both boxes are in unscaled socket-local metres.
#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AshfoxSocketMetadata {
    /// Nominal socket contract.
    pub contract: String,
    /// Allowed occupancy.
    pub capacity: String,
    /// Declared function, if any.
    pub role: Option<String>,
    /// Lower clearance corner.
    pub clearance_min: Option<[f64; 3]>,
    /// Upper clearance corner.
    pub clearance_max: Option<[f64; 3]>,
    /// Equipment extent about the alignment frame.
    pub bounds_min: Option<[f64; 3]>,
    /// Upper equipment extent.
    pub bounds_max: Option<[f64; 3]>,
}
impl AshfoxSocketMetadata {
    fn valid(&self) -> bool {
        let ordered = |lo: Option<[f64; 3]>, hi: Option<[f64; 3]>, strict: bool| match (lo, hi) {
            (None, None) => true,
            (Some(a), Some(b)) => a
                .into_iter()
                .zip(b)
                .all(|(l, h)| l.is_finite() && h.is_finite() && (l < h || !strict && l == h)),
            _ => false,
        };
        !self.contract.trim().is_empty()
            && matches!(self.capacity.as_str(), "one" | "many")
            && matches!(
                self.role.as_deref(),
                None | Some("grip" | "support" | "armor" | "effect")
            )
            && ordered(self.clearance_min, self.clearance_max, true)
            && ordered(self.bounds_min, self.bounds_max, false)
    }
    fn accepts(&self, child: Option<&Self>, qualified: bool) -> bool {
        if matches!(self.role.as_deref(), Some("effect" | "support")) {
            return false;
        }
        let Some(child) = child else {
            return !qualified && self.clearance_min.is_none();
        };
        if self.contract != child.contract {
            return false;
        }
        let (Some(min), Some(max)) = (self.clearance_min, self.clearance_max) else {
            return true;
        };
        let (Some(lo), Some(hi)) = (child.bounds_min, child.bounds_max) else {
            return false;
        };
        (0..3).all(|i| lo[i] >= min[i] - 1e-9 && hi[i] <= max[i] + 1e-9)
    }
}

/// Mapping from validated [`SocketId`] names to bone entities on an actor rig.
#[derive(Component, Debug, Default, Clone)]
pub struct AshfoxSocketMap {
    contract: Option<String>,
    armor: Option<GameArmor>,
    metadata: Arc<HashMap<String, AshfoxSocketMetadata>>,
    pub(crate) pose: Arc<evaluation::Rig>,
    pub(crate) sockets: HashMap<String, Entity>,
    pub(crate) joints: HashMap<String, Entity>,
}

impl AshfoxSocketMap {
    /// Bind all exported anchors by original glTF node index, including empty providers.
    pub fn from_rig(
        pose: Arc<evaluation::Rig>,
        entity: impl Fn(usize) -> Option<Entity>,
    ) -> Result<Self, AnimationError> {
        let mut map = Self {
            pose,
            ..Default::default()
        };
        for joint in &map.pose.joints {
            if let Some(raw) = joint.data.get("rig") {
                let rig: GameRig = serde_json::from_value(raw.clone())
                    .map_err(|e| AnimationError::Binding(e.to_string()))?;
                if map.contract.is_some()
                    || !rig.valid()
                    || rig.slots.iter().any(|k| !map.pose.sockets.contains_key(k))
                {
                    return Err(AnimationError::Binding("Invalid rig slots".into()));
                }
                map.contract = Some(rig.contract);
            }
            if let Some(raw) = joint.data.get("armor") {
                let armor: GameArmor = serde_json::from_value(raw.clone())
                    .map_err(|e| AnimationError::Binding(e.to_string()))?;
                if map.armor.is_some() || !armor.valid() {
                    return Err(AnimationError::Binding("Invalid armor metadata".into()));
                }
                map.armor = Some(armor);
            }
        }
        let mut metadata = HashMap::new();
        for (id, &index) in &map.pose.sockets {
            let j = &map.pose.joints[index];
            let node = entity(j.node)
                .ok_or_else(|| AnimationError::Binding(format!("Missing anchor {id}")))?;
            let hook = &j.data["hook"];
            if hook["schema"] == "rig.socket" {
                let props: AshfoxSocketMetadata = serde_json::from_value(hook["props"].clone())
                    .map_err(|e| AnimationError::Binding(e.to_string()))?;
                let bone = j.parent.and_then(|i| map.pose.joints[i].id.as_deref());
                if !props.valid()
                    || bone.is_none()
                    || bone != hook["bone"].as_str()
                    || hook["props"]
                        .as_object()
                        .is_some_and(|p| p.values().any(serde_json::Value::is_null))
                {
                    return Err(AnimationError::Binding(format!("Invalid socket {id}")));
                }
                metadata.insert(id.clone(), props);
            }
            let socket = SocketId::new(id).map_err(|e| AnimationError::Binding(e.to_string()))?;
            map.sockets.insert(socket.into(), node);
        }
        map.metadata = Arc::new(metadata);
        Ok(map)
    }
    /// Attachment data of a declared provider. Plain anchors have no contract.
    pub fn metadata(&self, id: &str) -> Option<&AshfoxSocketMetadata> {
        self.metadata.get(id)
    }

    /// Use the authored equipment origin, then the grip for held tools.
    pub fn alignment(&self) -> Option<(&str, Entity)> {
        ["mount", "grip"]
            .into_iter()
            .find_map(|key| self.sockets.get(key).map(|&node| (key, node)))
    }
    /// Validate the declared rig, slot and attachment before reparenting.
    pub fn accepts(&self, socket: &SocketId, item: Option<&Self>) -> bool {
        let id = socket.as_str();
        if let Some(armor) = item.and_then(|m| m.armor.as_ref())
            && (armor.slot != id || self.contract.as_ref() != Some(&armor.rig))
        {
            return false;
        }
        let alignment = item.and_then(|m| m.alignment().and_then(|(key, _)| m.metadata(key)));
        self.metadata(id)
            .is_none_or(|p| p.accepts(alignment, id.contains('.')))
    }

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
        let item = hosts.get(entity).ok();
        if !socket_map.accepts(&attachment.socket, item.as_deref()) {
            continue;
        }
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
        && map
            .metadata(item.socket.as_str())
            .is_some_and(|p| p.role.as_deref() == Some("grip"))
    {
        actor.controls.grip = false;
        actor.controls.reactions.remove("recoil");
    }
    commands.entity(removed.entity).try_remove::<ChildOf>();
}
