//! Ordered lifetime changes in the native fixed schedule.
use crate::foundation::regional::spatial::{Frame, SpatialWorld};
use crate::{AshfoxInstance, AshfoxInstanceMap, AshfoxWorldPhase, AssetKey};
use crate::{
    AshfoxInstanceReady, SocketId,
    animation::{self, *},
};
use bevy::{math::DVec3, prelude::*};
mod collision;
pub use collision::{ColliderSpin, EntityCollider};

/// Order shared by movement, animation, spatial queries and gameplay consumers.
#[derive(SystemSet, Debug, Clone, Copy, Hash, PartialEq, Eq)]
pub enum EntityStep {
    /// Commit the previous batch and loading completions.
    Commands,
    /// Resolve motion in the committed regional revision.
    Movement,
    /// Sample and propagate the accepted pose.
    Pose,
    /// Publish final dynamic collision.
    Publish,
    /// Read outcomes and enqueue commands for the next tick.
    Dispatch,
}

/// Fixed step number within this application.
#[derive(Resource, Default)]
pub struct EntityTick(pub u64);

/// Observable generation state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntityStatus {
    /// Reserved, awaiting load.
    Loading,
    /// Ready, including while suspended.
    Active,
    /// Cancelled, failed, superseded or despawned.
    Removed,
}

/// One transition. Read in [`EntityStep::Dispatch`].
#[derive(Message)]
pub struct EntityOutcome {
    /// Fixed simulation tick.
    pub tick: u64,
    /// Logical ID and generation.
    pub instance: AshfoxInstance,
    /// State immediately after this command.
    pub status: EntityStatus,
    /// False during eviction and after removal.
    pub resident: bool,
}

/// Mutations are committed in submission order.
pub enum EntityCommand {
    /// Accept a loading completion.
    Ready,
    /// Suspend or resume this owner.
    Resident(bool),
    /// Cancel loading or remove an active instance.
    Remove,
    /// Replace the current action if its owner permits it.
    Play(EntityAction),
    /// Stop even a locked action.
    Cancel,
    /// Set a free root in origin-relative coordinates.
    Place(Transform),
    /// Attach to the live socket of this generation.
    Equip(AshfoxInstance, SocketId),
    /// Preserve the last world pose.
    Detach,
}

pub(crate) enum Pending {
    Spawn(Option<Entity>),
    Change(EntityCommand, bool),
}

impl AshfoxInstanceMap {
    /// Reserve a generation and queue a new headless root.
    pub fn spawn(&mut self, key: AssetKey) -> AshfoxInstance {
        self.reserve(key, None)
    }

    /// Transfer a loaded or loading ECS root into fixed ownership.
    pub fn adopt(&mut self, key: AssetKey, entity: Entity) -> AshfoxInstance {
        self.reserve(key, Some(entity))
    }

    fn reserve(&mut self, key: AssetKey, entity: Option<Entity>) -> AshfoxInstance {
        let instance = AshfoxInstance {
            owner: self.reserve_owner(&key),
            key,
        };
        self.pending
            .push((instance.clone(), Pending::Spawn(entity)));
        instance
    }

    /// Stage a generation-checked mutation.
    pub fn command(&mut self, instance: &AshfoxInstance, command: EntityCommand) {
        self.pending
            .push((instance.clone(), Pending::Change(command, false)));
    }

    /// Read the committed state, including stale handles.
    pub fn status(&self, instance: &AshfoxInstance) -> EntityStatus {
        match self.entries.get(&instance.key) {
            Some(e) if e.owner == instance.owner && e.ready => EntityStatus::Active,
            Some(e) if e.owner == instance.owner => EntityStatus::Loading,
            _ => EntityStatus::Removed,
        }
    }

    /// An evicted entity keeps its owner and component state.
    pub fn resident(&self, instance: &AshfoxInstance) -> bool {
        self.entries
            .get(&instance.key)
            .is_some_and(|e| e.owner == instance.owner && e.resident)
    }
}

/// Host-selected full body action.
#[derive(Clone)]
pub struct EntityAction {
    /// Authored action name.
    pub clip: String,
    /// Higher priority wins, with ties going to the new request.
    pub priority: i32,
    /// Inherit the authored loop by default.
    pub looping: Option<bool>,
    /// Propose local displacement to Movement.
    pub extract_travel: bool,
    /// Permit replacement without explicit cancellation.
    pub interruptible: bool,
}
impl EntityAction {
    /// An interruptible action at priority zero.
    pub fn new(clip: impl Into<String>) -> Self {
        Self {
            clip: clip.into(),
            priority: 0,
            looping: None,
            extract_travel: false,
            interruptible: true,
        }
    }
}

/// Fixed snapshots independent of any interpolated render copy.
#[derive(Component, Default)]
#[require(Transform, FixedActor)]
pub struct EntityPose {
    /// Last two resolved world transforms, relative to the renderer origin.
    pub previous: Transform,
    /// Current world transform.
    pub current: Transform,
    /// Proposed displacement, consumed by Movement.
    pub travel: Option<LocalTravel>,
    /// The live action, including during suspension.
    pub action: Option<EntityAction>,
    /// Only free, active roots accept movement.
    pub movable: bool,
    suspended: bool,
    finished: bool,
}

impl EntityPose {
    /// Sample into a presentation copy using Time<Fixed>::overstep_fraction().
    pub fn view(&self, alpha: f32) -> Transform {
        let (a, b) = (self.previous, self.current);
        Transform {
            translation: a.translation.lerp(b.translation, alpha),
            rotation: a.rotation.slerp(b.rotation, alpha),
            scale: a.scale.lerp(b.scale, alpha),
        }
    }
}

/// An authored crossing resolved against this tick's final pose.
#[derive(Message)]
pub struct EntityCue {
    /// Stable logical handle.
    pub instance: AshfoxInstance,
    /// Fixed tick.
    pub tick: u64,
    /// Simulation interval in seconds.
    pub interval: [f64; 2],
    /// Native clip, play generation, event, cycle, phase, edge and payload.
    pub event: AshfoxAnimationCue,
    /// Absolute posed frame in metres.
    pub transform: Frame,
}

#[derive(Resource, Default)]
struct Crossings(Vec<EntityCue>);

/// Convert a posed transform into an absolute frame.
pub fn absolute(t: GlobalTransform, origin: DVec3) -> Frame {
    let affine = t.affine();
    Frame {
        pos: (origin + t.translation().as_dvec3()).into(),
        basis: affine.matrix3.to_cols_array_2d().map(|a| a.map(f64::from)),
    }
}

fn capture(
    event: On<AshfoxAnimationCue>,
    instances: Query<&AshfoxInstance, With<EntityPose>>,
    tick: Res<EntityTick>,
    dt: Res<Time<Fixed>>,
    mut queue: ResMut<Crossings>,
    origin: Res<crate::OriginAnchor>,
    config: Res<crate::AshfoxOriginConfig>,
) {
    let (Ok(instance), Some(transform)) = (instances.get(event.instance), event.world_transform)
    else {
        return;
    };
    let seconds = dt.timestep().as_secs_f64();
    queue.0.push(EntityCue {
        instance: instance.clone(),
        event: event.event().clone(),
        tick: tick.0,
        interval: [
            tick.0.saturating_sub(1) as f64 * seconds,
            tick.0 as f64 * seconds,
        ],
        transform: absolute(transform, origin.cell.0.as_dvec3() * config.cell_size_m),
    });
}

fn dispatch(mut queue: ResMut<Crossings>, mut writer: MessageWriter<EntityCue>) {
    if queue.0.is_empty() {
        return;
    }
    queue.0.sort_by_key(|e| e.instance.owner);
    writer.write_batch(queue.0.drain(..));
}

fn suspend(world: &mut World, id: Entity) {
    if let Some(mut actor) = world.get_mut::<AshfoxAnimationActor>(id) {
        let closes: Vec<_> = actor.suspend(id).collect();
        for cue in closes {
            world.trigger(cue);
        }
    }
}

fn detach(world: &mut World, id: Entity) {
    if world.get::<AshfoxSocketAttachment>(id).is_none() {
        return;
    }
    let t = world
        .get::<GlobalTransform>(id)
        .unwrap()
        .compute_transform();
    world
        .entity_mut(id)
        .remove::<(AshfoxSocketAttachment, ChildOf)>()
        .insert(t);
}

/// Bind a child to a validated socket.
pub fn equip(world: &mut World, id: Entity, parent: AshfoxInstance, socket: SocketId) {
    let map = world.resource::<AshfoxInstanceMap>();
    if map.status(&parent) != EntityStatus::Active {
        return;
    }
    let host = map.entity(&parent.key).unwrap();
    let Some(host_map) = world.get::<AshfoxSocketMap>(host) else {
        return;
    };
    let Ok(bone) = host_map.resolve(&socket) else {
        return;
    };
    let provider = host_map.metadata(socket.as_str());
    let item = world.get::<AshfoxSocketMap>(id);
    if !host_map.accepts(&socket, item) {
        return;
    }
    let grip = provider.is_none_or(|p| p.role.as_deref() == Some("grip"));
    // A headless socket can be an independent entity outside the host's hierarchy.
    if std::iter::successors(Some(host), |e| {
        world.get::<AshfoxSocketAttachment>(*e).map(|a| a.host)
    })
    .any(|e| e == id)
    {
        return;
    }
    let mut cursor = bone;
    loop {
        if cursor == id {
            return;
        }
        let Some(link) = world.get::<ChildOf>(cursor) else {
            break;
        };
        cursor = link.parent();
    }
    let previous = world.get::<Children>(bone).and_then(|children| {
        children
            .iter()
            .find(|&c| world.get::<AshfoxSocketAttachment>(c).is_some())
    });
    let local_transform = if let Some((_, node)) = item.and_then(AshfoxSocketMap::alignment) {
        let (Some(mount), Some(root)) = (
            world.get::<GlobalTransform>(node),
            world.get::<GlobalTransform>(id),
        ) else {
            return;
        };
        let transform = root.reparented_to(mount);
        if !transform.is_finite() {
            return;
        }
        transform
    } else {
        Transform::IDENTITY
    };
    if let Some(old) = previous {
        if provider.is_none() || old == id {
            return;
        }
        if provider.is_some_and(|p| p.capacity == "one") {
            detach(world, old);
        }
    }
    detach(world, id);
    world.entity_mut(id).insert((
        ChildOf(bone),
        local_transform,
        AshfoxSocketAttachment {
            host,
            socket,
            local_transform,
        },
    ));
    if grip && let Some(mut actor) = world.get_mut::<AshfoxAnimationActor>(host) {
        actor.controls.grip = true;
    }
}

/// Apply an animation action to a bound root.
pub fn action(world: &mut World, id: Entity, next: Option<EntityAction>) {
    if let Some(request) = &next
        && world
            .get::<EntityPose>(id)
            .unwrap()
            .action
            .as_ref()
            .is_some_and(|a| !a.interruptible || a.priority > request.priority)
    {
        return;
    }
    world.resource_scope(|world, cache: Mut<AshfoxGraphCache>| {
        let Ok((mut actor, mut player, mut pose)) = world
            .query::<(
                &mut AshfoxAnimationActor,
                &mut AnimationPlayer,
                &mut EntityPose,
            )>()
            .get_mut(world, id)
        else {
            return;
        };
        let result = if let Some(a) = &next {
            let options = PlayOptions {
                priority: a.priority,
                looping: a.looping,
                extract_travel: a.extract_travel,
                allow: LiveChannels {
                    grip: true,
                    ..default()
                },
                ..default()
            };
            actor.play(&a.clip, options, &cache, &mut player)
        } else {
            actor.stop_layer(ActorLayer::FULL, 0., &mut player)
        };
        if result.is_ok() {
            pose.action = next;
        }
    });
}

fn report(world: &mut World, instance: AshfoxInstance) {
    let tick = world.resource::<EntityTick>().0;
    let map = world.resource::<AshfoxInstanceMap>();
    world.write_message(EntityOutcome {
        tick,
        status: map.status(&instance),
        resident: map.resident(&instance),
        instance,
    });
}

fn remove(world: &mut World, id: Entity) {
    let children: Vec<_> = world
        .query::<(Entity, &AshfoxSocketAttachment)>()
        .iter(world)
        .filter_map(|(e, a)| (a.host == id).then_some(e))
        .collect();
    for child in children {
        detach(world, child)
    }
    suspend(world, id);
    let Some(instance) = world.get::<AshfoxInstance>(id).cloned() else {
        return;
    };
    world.despawn(id);
    report(world, instance);
}

fn apply(world: &mut World, instance: AshfoxInstance, change: Pending) {
    let key = &instance.key;
    let map = world.resource::<AshfoxInstanceMap>();
    let current = map.entity(key);
    let status = map.status(&instance);
    if let Pending::Spawn(root) = change {
        if let Some(old) = current {
            remove(world, old);
        }
        let id = root.unwrap_or_else(|| world.spawn_empty().id());
        let Ok(mut entity) = world.get_entity_mut(id) else {
            return;
        };
        entity.insert((
            instance.clone(),
            EntityPose::default(),
            DespawnOnExit(AshfoxWorldPhase::Active),
        ));
        world
            .resource_mut::<AshfoxInstanceMap>()
            .bind(key.clone(), instance.owner, id);
        report(world, instance);
        return;
    }
    let (Some(id), Pending::Change(cmd, completed)) = (current, change) else {
        return;
    };
    if status == EntityStatus::Removed || world.get::<EntityPose>(id).is_none() {
        return;
    }
    match cmd {
        EntityCommand::Remove => remove(world, id),
        EntityCommand::Ready if status == EntityStatus::Loading => {
            world
                .resource_mut::<AshfoxInstanceMap>()
                .mark_ready(key, instance.owner);
            world.trigger(AshfoxInstanceReady {
                key: key.clone(),
                entity: id,
            });
            report(world, instance);
        }
        EntityCommand::Resident(value) => {
            world.get_mut::<EntityPose>(id).unwrap().suspended = !value;
            residency(world, id);
        }
        _ if status != EntityStatus::Active => (),
        EntityCommand::Play(a) if map.resident(&instance) => action(world, id, Some(a)),
        EntityCommand::Cancel => {
            if !completed {
                super::feedback::stop(world, id);
            }
            action(world, id, None)
        }
        EntityCommand::Equip(parent, socket) => equip(world, id, parent, socket),
        EntityCommand::Detach => detach(world, id),
        EntityCommand::Place(t) if world.get::<ChildOf>(id).is_none() => {
            world.entity_mut(id).insert(t);
        }
        _ => (),
    }
}

fn residency(world: &mut World, id: Entity) {
    let mut cursor = id;
    let mut active = true;
    loop {
        if world.get::<EntityPose>(cursor).unwrap().suspended {
            active = false;
            break;
        }
        let Some(parent) = world.get::<AshfoxSocketAttachment>(cursor) else {
            break;
        };
        cursor = parent.host;
    }
    let instance = world.get::<AshfoxInstance>(id).unwrap();
    let changed = world.resource::<AshfoxInstanceMap>().resident(instance) != active;
    if changed {
        let instance = instance.clone();
        world
            .resource_mut::<AshfoxInstanceMap>()
            .entries
            .get_mut(&instance.key)
            .unwrap()
            .resident = active;
        if !active {
            super::feedback::stop(world, id);
            suspend(world, id)
        }
        report(world, instance);
    }
    #[cfg(feature = "client")]
    {
        let instance = world.get::<AshfoxInstance>(id).unwrap();
        let visible = active
            && world
                .resource::<AshfoxInstanceMap>()
                .is_ready(&instance.key);
        if let Some(mut v) = world.get_mut::<Visibility>(id) {
            v.set_if_neq(if visible {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            });
        }
    }
}

fn commit(
    world: &mut World,
    mut order: Local<Vec<Entity>>,
    mut batch: Local<Vec<(AshfoxInstance, Pending)>>,
) {
    world.resource_mut::<EntityTick>().0 += 1;
    if world.resource::<AshfoxInstanceMap>().pending.is_empty() {
        return;
    }
    std::mem::swap(
        &mut *batch,
        &mut world.resource_mut::<AshfoxInstanceMap>().pending,
    );
    for (instance, change) in batch.drain(..) {
        apply(world, instance, change);
    }
    order.clear();
    order.extend(
        world
            .query_filtered::<Entity, With<EntityPose>>()
            .iter(world),
    );
    for &id in order.iter() {
        residency(world, id);
    }
}

fn advance(
    time: Res<Time<Fixed>>,
    map: Res<AshfoxInstanceMap>,
    mut queue: ResMut<PendingCues>,
    mut roots: Query<(
        Entity,
        &AshfoxInstance,
        &Transform,
        &mut EntityPose,
        Option<&ChildOf>,
    )>,
    mut players: Query<(&mut AshfoxAnimationActor, &mut AnimationPlayer)>,
) {
    for (id, instance, transform, mut pose, parent) in &mut roots {
        let active = map.resident(instance) && map.is_ready(&instance.key);
        let movable = active && parent.is_none();
        if pose.movable != movable {
            pose.movable = movable
        }
        if !active {
            continue;
        }
        let previous = if movable { *transform } else { pose.current };
        if pose.previous != previous {
            pose.previous = previous;
        }
        if let Ok((mut actor, mut player)) = players.get_mut(id) {
            pose.finished =
                actor.advance_fixed(id, time.timestep().as_secs_f32(), &mut player, &mut queue);
            pose.travel = actor.take_travel();
        }
    }
}

type UpdatedPose = Or<(Added<EntityPose>, Changed<GlobalTransform>)>;
fn publish(mut roots: Query<(&GlobalTransform, &mut EntityPose), UpdatedPose>) {
    for (global, mut pose) in &mut roots {
        let t = global.compute_transform();
        if pose.current != t {
            pose.current = t;
        }
    }
}

fn complete(
    mut map: ResMut<AshfoxInstanceMap>,
    mut players: Query<(&AshfoxInstance, &mut EntityPose)>,
) {
    for (instance, mut pose) in &mut players {
        if pose.finished {
            pose.action = None;
            pose.finished = false;
            map.pending.push((
                instance.clone(),
                Pending::Change(EntityCommand::Cancel, true),
            ));
        }
    }
}

pub(crate) fn install(app: &mut App) {
    use EntityStep::*;
    animation::install_fixed(app);
    app.init_resource::<collision::Members>()
        .init_resource::<EntityTick>()
        .init_resource::<Crossings>()
        .add_message::<EntityOutcome>()
        .add_message::<EntityCue>()
        .add_observer(capture)
        .configure_sets(
            FixedUpdate,
            (Commands, Movement, Pose, Publish, FixedCues, Dispatch).chain(),
        )
        .configure_sets(FixedUpdate, FixedPose.in_set(Pose))
        .add_systems(
            FixedUpdate,
            (commit, collision::publish, advance)
                .chain()
                .in_set(Commands),
        )
        .add_systems(
            FixedUpdate,
            (publish, collision::publish).chain().in_set(Publish),
        )
        .add_systems(
            FixedUpdate,
            (complete, dispatch)
                .chain()
                .after(FixedCues)
                .before(Dispatch),
        );
}
