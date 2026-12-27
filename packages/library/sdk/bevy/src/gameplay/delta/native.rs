use super::*;
use crate::gameplay::entities::{self, EntityAction, EntityPose, EntityTick};
use crate::{
    ActorLayer, AshfoxAnimationActor, AshfoxInstance, AshfoxInstanceMap, AshfoxOriginConfig,
    AshfoxSocketAttachment, AssetKey, CapsuleMotor, OriginAnchor, SocketId,
};
use DeltaError::{Busy, Invalid};
use bevy::{
    math::{DMat3, DVec3},
    prelude::*,
};

fn origin(world: &World) -> DVec3 {
    world.resource::<OriginAnchor>().cell.0.as_dvec3()
        * world.resource::<AshfoxOriginConfig>().cell_size_m
}

fn read_entity(world: &World, id: Entity, asset: String) -> Check<DeltaEntity> {
    let instance = world.get::<AshfoxInstance>(id).ok_or(Busy)?;
    let pose = world.get::<EntityPose>(id).ok_or(Busy)?;
    let mut frame = entities::absolute(pose.current.into(), origin(world));
    let action = if let Some(a) = &pose.action {
        let actor = world.get::<AshfoxAnimationActor>(id).ok_or(Busy)?;
        let (time, cycle, consumed) = actor.action_position().ok_or(Busy)?;
        Some(DeltaAction {
            clip: a.clip.clone(),
            priority: a.priority,
            looping: actor.layer_state(ActorLayer::FULL).looping,
            extract_travel: a.extract_travel,
            interruptible: a.interruptible,
            time,
            cycle,
            consumed: consumed as u64,
        })
    } else {
        None
    };
    let link = if let Some(a) = world.get::<AshfoxSocketAttachment>(id) {
        Some(DeltaLink {
            parent: world
                .get::<AshfoxInstance>(a.host)
                .ok_or(Busy)?
                .key
                .to_string(),
            socket: a.socket.as_str().to_owned(),
            role: DeltaRole::Equipment,
            velocity: [0.; 3],
        })
    } else {
        None
    };
    let motion = world
        .get::<CapsuleMotor>(id)
        .and_then(CapsuleMotor::motion)
        .map(|m| {
            frame.pos = m.position.into();
            DeltaMotion {
                velocity: m.velocity.into(),
                yaw: m.yaw_radians,
            }
        });
    Ok(DeltaEntity {
        id: instance.key.to_string(),
        asset,
        frame,
        action,
        link,
        motion,
    })
}

/// Runtime-only handles allocated in the isolated world.
#[derive(Default)]
pub struct DeltaBindings {
    /// New owner tokens by stable ID.
    pub actors: BTreeMap<String, AshfoxInstance>,
    /// Fresh play generations for live combat windows.
    pub plays: BTreeMap<String, u64>,
}
impl DeltaDocument {
    /// Capture live SDK owners after fixed dispatch. Supply the verified host asset
    /// binding and consume all outstanding edit receipts before calling.
    pub fn capture(
        world: &World,
        base: &impl DeltaBase,
        blocks: &DeltaBlocks,
        host: &impl crate::MountHost,
        asset: impl Fn(&AssetKey) -> String,
    ) -> Check<Self> {
        if blocks.pending
            || world
                .get_resource::<crate::AshfoxRegionalState>()
                .and_then(|s| s.revision())
                .is_some_and(|r| r != &blocks.revision)
        {
            return Err(Busy);
        }
        let (bindings, rows) = DeltaBindings::settled(world, asset)?;
        let tick = world.resource::<EntityTick>().0;
        let period = world.resource::<Time<Fixed>>().timestep().as_secs_f64();
        let mut links = world
            .resource::<crate::Mounts>()
            .settled(host)
            .ok_or(Busy)?;
        let (interactions, sequences) = world
            .resource::<crate::Interactions>()
            .settled(bindings.actors.values())
            .ok_or(Busy)?;
        let windows = match world.get_resource::<crate::Combat>() {
            Some(c) => c.settled(tick as f64 * period, &bindings).ok_or(Busy)?,
            None => Vec::new(),
        };
        let removed = base
            .entities()
            .keys()
            .filter(|id| !bindings.actors.contains_key(*id))
            .cloned()
            .collect();
        let mut entities = Vec::new();
        for mut row in rows {
            if let Some(link) = links.remove(&row.id) {
                require(row.link.is_none())?;
                row.link = Some(link);
            }
            if let Some(initial) = base.entities().get(&row.id)
                && codec::same_actor(initial, &row)?
            {
                continue;
            }
            entities.push(row)
        }
        require(links.is_empty())?;
        let r = &blocks.revision;
        Ok(Self {
            world: r.world.clone(),
            base_digest: r.base_digest.clone(),
            revision: blocks.cut,
            tick,
            period,
            cells: blocks.cells(),
            removed,
            entities,
            interactions,
            sequences,
            windows,
        })
    }
}
impl DeltaBindings {
    /// Read after EntityStep::Dispatch. The game supplies the original asset binding.
    pub fn settled(
        world: &World,
        asset: impl Fn(&AssetKey) -> String,
    ) -> Check<(Self, Vec<DeltaEntity>)> {
        let map = world.resource::<AshfoxInstanceMap>();
        if !map.pending.is_empty() {
            return Err(Busy);
        }
        let mut bindings = Self::default();
        let mut rows = Vec::new();
        for (key, e) in &map.entries {
            if !e.ready {
                return Err(Busy);
            }
            let row = read_entity(world, e.entity, asset(key))?;
            bindings.actors.insert(
                row.id.clone(),
                AshfoxInstance {
                    key: key.clone(),
                    owner: e.owner,
                },
            );
            rows.push(row);
        }
        Ok((bindings, rows))
    }

    /// Bind a loaded root in a fresh candidate without emitting a ready event.
    pub fn spawn(&mut self, world: &mut World, id: Entity, row: &DeltaEntity) -> Check<()> {
        let key = AssetKey::new(row.id.clone()).map_err(|_| Invalid)?;
        let pos = DVec3::from(row.frame.pos) - origin(world);
        let basis = DMat3::from_cols_array_2d(&row.frame.basis);
        let t = Transform::from_matrix(
            bevy::math::DMat4::from_cols(
                basis.x_axis.extend(0.),
                basis.y_axis.extend(0.),
                basis.z_axis.extend(0.),
                pos.extend(1.),
            )
            .as_mat4(),
        );
        require(t.translation.is_finite() && t.rotation.is_finite() && t.scale.is_finite())?;
        let mut map = world.resource_mut::<AshfoxInstanceMap>();
        require(map.entity(&key).is_none())?;
        let owner = map.reserve_owner(&key);
        map.bind(key.clone(), owner, id);
        map.mark_ready(&key, owner);
        let instance = AshfoxInstance { key, owner };
        self.actors.insert(row.id.clone(), instance.clone());
        let mut pose = EntityPose::default();
        pose.previous = t;
        pose.current = t;
        world.get_entity_mut(id).map_err(|_| Invalid)?.insert((
            instance,
            pose,
            t,
            GlobalTransform::from(t),
            DespawnOnExit(crate::AshfoxWorldPhase::Active),
        ));
        if let Some(m) = &row.motion {
            world
                .get_mut::<CapsuleMotor>(id)
                .ok_or(Invalid)?
                .resume_motion(row.frame.pos.into(), t.rotation, m);
        }
        if let Some(a) = &row.action {
            entities::action(
                world,
                id,
                Some(EntityAction {
                    clip: a.clip.clone(),
                    priority: a.priority,
                    looping: Some(a.looping),
                    extract_travel: a.extract_travel,
                    interruptible: a.interruptible,
                }),
            );
            let (mut actor, mut player) = world
                .query::<(&mut AshfoxAnimationActor, &mut AnimationPlayer)>()
                .get_mut(world, id)
                .map_err(|_| Invalid)?;
            require(actor.layer_state(ActorLayer::FULL).clip.as_ref() == Some(&a.clip))?;
            let generation = actor
                .resume_position(
                    (a.time, a.cycle, a.consumed.try_into().map_err(|_| Invalid)?),
                    &mut player,
                )
                .ok_or(Invalid)?;
            self.plays.insert(row.id.clone(), generation);
        }
        Ok(())
    }

    /// Resolve equipment through the fixed simulation's socket checks.
    pub fn equip(&self, world: &mut World, row: &DeltaEntity) -> Check<()> {
        let link = row.link.as_ref().ok_or(Invalid)?;
        require(link.role == DeltaRole::Equipment)?;
        let parent = self.actors.get(&link.parent).ok_or(Invalid)?;
        let child = self.actors.get(&row.id).ok_or(Invalid)?;
        let id = world
            .resource::<AshfoxInstanceMap>()
            .entity(&child.key)
            .ok_or(Invalid)?;
        entities::equip(
            world,
            id,
            parent.clone(),
            SocketId::new(link.socket.clone()).map_err(|_| Invalid)?,
        );
        require(world.get::<AshfoxSocketAttachment>(id).is_some())
    }

    /// Set the first resumed interval after all owners have been hydrated.
    pub fn resume_clock(world: &mut World, doc: &DeltaDocument) -> Check<()> {
        require(world.resource::<Time<Fixed>>().timestep().as_secs_f64() == doc.period)?;
        world.resource_mut::<EntityTick>().0 = doc.tick;
        Ok(())
    }
}
