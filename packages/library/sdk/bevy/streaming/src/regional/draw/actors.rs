//! Owner of who moves in a regional world: the residents and animals placed on the shown tiles,
//! each walking its loop from home by the shared rule, and the flocks of its header. Guarantees:
//! where one stands follows from its id, the loaded ground and the time, so a tile may leave and
//! return without a second actor; each keeps one clip cursor across changes of detail, and
//! one under a roof or the ground stays dry.

pub(super) mod bat;
mod gpu;
use super::look::AshfoxRegionalLook;
use super::models::Dress;
use super::spawn::{Origin, place, quarter};
use crate::regional::plugin::AshfoxRegionalState;
use crate::regional::query::AshfoxRegionalGround;
use crate::regional::world::OpenWorld;
use ashfox_bevy_animation::{AshfoxAnimationActor, AshfoxGraphCache, gltf::ActorScene};
use ashfox_bevy_animation::{AshfoxSocketAttachment, CrowdMember, PlayOptions, PlaybackCursor};
use ashfox_bevy_foundation::FloatingOriginObserver;
use ashfox_bevy_foundation::regional::{
    REGIONAL_WALK_RADIUS, RegionalCell, RegionalHeader, RegionalPlacement, plan_regional_walk,
    regional_flight_at, regional_life_share, regional_pose_at,
};
use ashfox_bevy_foundation::{AshfoxWorldPhase, FloatingOriginRoot};
use ashfox_bevy_look::{ASHFOX_SHELTER_TAG, AshfoxLookRegistry, LookStage};
use bevy::animation::AnimationPlayer;
use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::Children;
use bevy::ecs::query::With;
use bevy::ecs::system::{Commands, Query, Res, ResMut, SystemParam};
use bevy::math::{DVec3, Quat, Vec3};
use bevy::mesh::{Mesh3d, MeshTag};
use bevy::prelude::DetectChanges;
use bevy::prelude::Transform;
use bevy::state::state_scoped::DespawnOnExit;
use bevy::time::Time;
use bevy::world_serialization::WorldAssetRoot;
use bevy::world_serialization::WorldInstance;
pub(super) use gpu::install;
use std::collections::HashMap;

#[derive(Clone, PartialEq, Eq, Hash)]
enum Who {
    Placed(String),
    /// A member of the flight of that number.
    Flying(usize, u32),
}

/// Where one of them is now: the pivot of its model in metres, its turn and what it does.
struct Now {
    who: Who,
    archetype: usize,
    at: DVec3,
    turn: Quat,
    action: &'static str,
    /// Seconds into the clip it starts at, so no two move in step.
    phase: f32,
    /// How far a roof or the ground shelters it, 255 for wholly.
    shelter: u8,
}

struct Actor {
    cursor: Option<PlaybackCursor>,
    frame: Option<f32>,
    mounted: bool,
    crowd: Vec<Entity>,
    root: Entity,
    action: Option<String>,
    revision: u64,
    /// Its meshes and the shelter they are tagged with.
    meshes: Vec<Entity>,
    shelter: u8,
}

impl Actor {
    fn retire(self, commands: &mut Commands) {
        if let Some(cursor) = self.cursor {
            let mut cues = Vec::new();
            cursor.cancel(self.root, &mut cues);
            for cue in cues {
                commands.trigger(cue);
            }
        }
        commands.entity(self.root).try_despawn();
    }
}

/// Those of one open world.
#[derive(Default)]
pub(crate) struct Actors {
    // Each index is generation-local. Distinct behaviours can share every
    // render file (e.g. two occupations wearing the same uniform).
    products: HashMap<usize, usize>,
    batches: HashMap<usize, Result<gpu::Batch, String>>,
    living: HashMap<Who, Actor>,
    /// `None` for a home that nobody can stand on.
    walks: HashMap<String, Option<Vec<Vec<RegionalCell>>>>,
    seconds: f64,
}

impl Actors {
    fn register(
        &mut self,
        header: &RegionalHeader,
        at: usize,
        upload: &mut gpu::Upload,
        scene: &bevy::asset::Handle<bevy::world_serialization::WorldAsset>,
        bat: bat::Bat,
    ) {
        let design = &header.archetypes[at];
        let owner = self
            .batches
            .keys()
            .copied()
            .find(|&id| {
                let other = &header.archetypes[id];
                let maps = |m: &ashfox_bevy_foundation::regional::RegionalMaps| {
                    [Some(&m.base), m.mr.as_ref(), m.normal.as_ref()]
                        .map(|v| v.map(|file| file.sha256.clone()))
                };
                design.maps.iter().map(maps).eq(other.maps.iter().map(maps))
                    && design
                        .files
                        .iter()
                        .map(|f| (&f.role, &f.sha256))
                        .eq(other.files.iter().map(|f| (&f.role, &f.sha256)))
            })
            .unwrap_or(at);
        self.products.insert(at, owner);
        self.batches.entry(owner).or_insert_with(|| {
            upload
                .build(scene, bat)
                .inspect_err(|e| bevy::log::error!("regional BAT {owner}: {e}"))
        });
    }
    pub(crate) fn clear(&mut self, commands: &mut Commands) {
        for (_, actor) in self.living.drain() {
            actor.retire(commands);
        }
        *self = Self::default();
    }
}

/// What the actors are read from and shown with.
#[derive(SystemParam)]
pub(crate) struct Stage<'w, 's> {
    pending: ResMut<'w, ashfox_bevy_animation::PendingCues>,
    instances: Query<'w, 's, &'static WorldInstance>,
    spawner: Res<'w, bevy::world_serialization::WorldInstanceSpawner>,
    upload: gpu::Upload<'w>,
    observer: Query<'w, 's, &'static Transform, With<FloatingOriginObserver>>,
    members: Query<'w, 's, &'static mut CrowdMember>,
    attachments: Query<'w, 's, &'static AshfoxSocketAttachment>,
    ground: Res<'w, AshfoxRegionalGround>,
    time: Option<Res<'w, Time>>,
    look: Res<'w, AshfoxRegionalLook>,
    registry: Option<Res<'w, AshfoxLookRegistry>>,
    cache: Res<'w, AshfoxGraphCache>,
    origin: Origin<'w>,
    children: Query<'w, 's, &'static Children>,
    players: Query<
        'w,
        's,
        (
            &'static mut AshfoxAnimationActor,
            &'static mut AnimationPlayer,
        ),
    >,
    shapes: Query<'w, 's, (), With<Mesh3d>>,
}

/// Puts everyone of the world on screen where they are now.
pub(crate) fn move_actors(
    mut commands: Commands,
    mut state: ResMut<AshfoxRegionalState>,
    mut stage: Stage,
) {
    let Some(open) = state.open.as_mut().filter(|o| o.covers()) else {
        return;
    };
    let step = stage.time.as_ref().map_or(0.0, |t| t.delta_secs_f64());
    open.picture.actors.seconds += step;
    let plan = stage.registry.as_ref().and_then(|r| r.get(&stage.look.key));
    let night = plan.is_some_and(|p| p.stage == LookStage::Night);
    let everyone = where_now(open, &stage.ground, night);
    let header = &open.index.header;
    let picture = &mut open.picture;
    let look = Dress {
        key: stage.look.key.clone(),
        arrays: picture.arrays.clone(),
    };
    let anchor = stage.origin.anchor_cell();
    let mut living = std::mem::take(&mut picture.actors.living);
    let mut next = HashMap::with_capacity(everyone.len());
    for batch in picture.actors.batches.values_mut().flatten() {
        batch.begin();
    }
    let eye = stage.observer.iter().next().map(|t| t.translation);
    let mut cues = Vec::new();
    for now in everyone {
        picture
            .models
            .request(&open.source, &header.archetypes, now.archetype);
        let Some((scene, bat)) = picture.models.actor(now.archetype) else {
            continue;
        };
        if let Some(bat) = bat {
            picture
                .actors
                .register(header, now.archetype, &mut stage.upload, scene, bat);
        }
        let Some(owner) = picture.actors.products.get(&now.archetype) else {
            continue;
        };
        let Some(Ok(batch)) = picture.actors.batches.get_mut(owner) else {
            continue;
        };
        let pivot = header.archetypes[now.archetype].pivot;
        let pivot = DVec3::new(pivot[0], 0.0, pivot[1]) * header.block_meters;
        // A flyer turns about its own pivot, a walker stands its pivot on the anchor.
        let shift = match now.who {
            Who::Placed(_) => (now.turn * pivot.as_vec3()).as_dvec3(),
            Who::Flying(..) => DVec3::ZERO,
        };
        let Some((cell, local, at)) = place(now.at - shift, stage.origin.config(), anchor) else {
            continue;
        };
        let mut actor = living.remove(&now.who).unwrap_or_else(|| {
            let scope = DespawnOnExit(AshfoxWorldPhase::Active);
            let root = commands
                .spawn((
                    FloatingOriginRoot,
                    Visibility::Inherited,
                    scope,
                    CrowdMember::new(now.archetype),
                ))
                .id();
            Actor {
                root,
                action: None,
                revision: 0,
                meshes: Vec::new(),
                shelter: 0,
                cursor: None,
                frame: None,
                mounted: false,
                crowd: Vec::new(),
            }
        });
        let transform = at.with_rotation(now.turn);
        commands.entity(actor.root).insert((cell, local, transform));
        // Give the individual scene one metre of hysteresis as the eye moves.
        let close = eye.is_some_and(|eye| {
            eye.distance(transform.translation) < if actor.mounted { 5. } else { 4. }
        });
        let member = stage.members.get(actor.root).ok();
        let (revision, request) = member.map_or((0, None), CrowdMember::request);
        let action = request.map_or(now.action, |r| r.action.as_str());
        let options = request.map(|r| &r.options);
        let phase = request.map_or(now.phase, |r| r.phase);
        if batch.rig.clip(action).is_none() {
            bevy::log::error!("regional actor {}: missing action {action}", actor.root);
            next.insert(now.who, actor);
            continue;
        }
        let eligible = batch.can_draw(action)
            && !request.is_some_and(|r| r.contacts || r.options.needs_individual());
        let individual = close
            || member.is_some_and(|m| m.individual)
            || stage.attachments.iter().any(|a| a.host == actor.root)
            || !eligible;
        let changed = actor.revision != revision || actor.action.as_deref() != Some(action);
        let previous = actor.action.as_deref();
        let first = previous.is_none();
        let clip = |name: &str| batch.rig.clip(name).map_or("", |(c, _)| c.id.as_str());
        if let Ok((mut controller, mut player)) = stage.players.get_mut(actor.root) {
            let entering = controller.is_added();
            if entering && let Some((old, cursor)) = previous.zip(actor.cursor.take()) {
                if let Err(e) = controller.follow(
                    None,
                    (old, clip(old)),
                    (0., None),
                    &stage.cache,
                    &mut player,
                ) {
                    bevy::log::error!("regional actor {}: {e}", actor.root);
                }
                controller.resume_action(old, cursor, &mut player);
            }
            if (changed || (entering && actor.frame.is_none()))
                && let Err(e) = controller.follow(
                    previous,
                    (action, clip(action)),
                    (phase, options),
                    &stage.cache,
                    &mut player,
                )
            {
                bevy::log::error!("regional actor {}: {e}", actor.root);
            }
            if changed {
                actor.action = Some(action.to_owned());
                actor.revision = revision;
            }
            if entering {
                actor.frame = None;
                commands.entity(actor.root).insert(Visibility::Inherited);
                for &mesh in &actor.crowd {
                    commands.entity(mesh).try_despawn();
                }
            }
            if !entering
                && !individual
                && let Some(cursor) = controller.crowd_cursor(action)
            {
                actor.cursor = Some(cursor);
                actor.frame = None;
                actor.mounted = false;
                actor.meshes.clear();
                if let Ok(instance) = stage.instances.get(actor.root) {
                    for e in stage.spawner.iter_instance_entities(**instance) {
                        commands.entity(e).try_despawn();
                    }
                }
                commands
                    .entity(actor.root)
                    .remove::<AshfoxAnimationActor>()
                    .remove::<WorldAssetRoot>()
                    .remove::<(
                        ActorScene,
                        WorldInstance,
                        ashfox_bevy_look::render::AshfoxLookSceneRoot,
                        ashfox_bevy_look::layers::AshfoxLayerArrays,
                    )>();
            } else {
                stage.shelter(&mut commands, &mut actor, now.shelter);
                actor.crowd.clear();
                next.insert(now.who, actor);
                continue;
            }
        }
        if individual && !actor.mounted {
            let mut root = commands.entity(actor.root);
            root.insert((
                WorldAssetRoot(scene.clone()),
                ActorScene,
                Visibility::Hidden,
            ));
            look.apply(&mut root);
            actor.mounted = true;
        }
        // Loading a graph may span ticks. Keep the outgoing batch alive and
        // advancing until the graph can accept the new action.
        if eligible || actor.cursor.is_some() {
            if eligible && (actor.cursor.is_none() || (changed && actor.frame.is_some())) {
                let offset = if first || request.is_some() {
                    phase
                } else {
                    0.
                };
                match batch.rig.start(
                    actor.cursor.take(),
                    action,
                    offset,
                    options.unwrap_or(&PlayOptions::default()),
                    actor.root,
                    &mut cues,
                ) {
                    Ok(cursor) => actor.cursor = Some(cursor),
                    Err(error) => {
                        bevy::log::error!("regional actor {}: {error}", actor.root);
                        next.insert(now.who, actor);
                        continue;
                    }
                }
                actor.action = Some(action.to_owned());
                actor.revision = revision;
            }
            let cursor = actor.cursor.as_mut().expect("started crowd action");
            cursor.advance(actor.root, step as f32, &mut cues);
            let frame = batch.meta.clips[actor.action.as_deref().expect("active crowd action")]
                .frame(cursor.seconds());
            if let Some(delta) = cursor.take_travel()
                && let Ok(mut member) = stage.members.get_mut(actor.root)
            {
                member.accumulate(delta);
            }
            let last = actor.frame.replace(frame).unwrap_or(frame);
            batch.draw(
                &mut commands,
                actor.root,
                &mut actor.crowd,
                [frame, last],
                now.shelter,
            );
            for cue in cues.drain(..) {
                let position = cue
                    .anchor
                    .as_deref()
                    .map(|name| batch.anchor(&stage.upload, name, frame));
                stage.pending.queue_crowd(&mut commands, cue, position);
            }
        }
        next.insert(now.who, actor);
    }
    for gone in living.into_values() {
        gone.retire(&mut commands);
    }
    for batch in picture.actors.batches.values().flatten() {
        batch.commit(
            &mut stage.upload,
            stage.registry.as_ref().and_then(|r| r.get(&stage.look.key)),
            picture.actors.seconds as f32,
        );
    }
    picture.actors.living = next;
}

impl Stage<'_, '_> {
    /// Tags the meshes of an actor when what shelters it changes.
    fn shelter(&mut self, commands: &mut Commands, actor: &mut Actor, shelter: u8) {
        if actor.meshes.is_empty() {
            actor.meshes = self
                .children
                .iter_descendants(actor.root)
                .filter(|&e| self.shapes.contains(e) && !actor.crowd.contains(&e))
                .collect();
        } else if actor.shelter == shelter {
            return;
        }
        actor.shelter = shelter;
        let tag = MeshTag::new(ASHFOX_SHELTER_TAG | u32::from(shelter));
        for &mesh in &actor.meshes {
            commands.entity(mesh).insert(tag.clone());
        }
    }
}

/// Everyone placed on the ground that is shown, then every member of the flocks.
fn where_now(open: &mut OpenWorld, ground: &AshfoxRegionalGround, night: bool) -> Vec<Now> {
    let header = &open.index.header;
    let actors = &mut open.picture.actors;
    let roofs = roofs(header, ground);
    let mut everyone = Vec::new();
    for placement in ground.placements() {
        let Some(behaviour) = &header.archetypes[placement.archetype].behaviour else {
            continue;
        };
        if night && behaviour["daylight"].as_bool() == Some(true) {
            continue;
        }
        let pace = (
            behaviour["speed"].as_f64().unwrap_or_default(),
            behaviour["dwell"].as_f64().unwrap_or_default(),
        );
        let mut now = walker(header, ground, actors, placement, pace);
        now.shelter = shelter(header, ground, &roofs, now.at);
        everyone.push(now);
    }
    for (at, flight) in header.flights.iter().enumerate() {
        let behaviour = header.archetypes[flight.archetype].behaviour.as_ref();
        let speed = behaviour.and_then(|b| b["speed"].as_f64());
        for member in 0..flight.count {
            let pose = regional_flight_at(
                flight,
                member,
                speed.unwrap_or_default(),
                header.block_meters,
                actors.seconds,
            );
            let share = regional_life_share(&flight.id, member.cast_signed() * 3);
            everyone.push(Now {
                who: Who::Flying(at, member),
                archetype: flight.archetype,
                at: DVec3::from_array(pose.at),
                turn: Quat::from_rotation_y(pose.yaw as f32),
                action: if pose.flapping { "flap" } else { "glide" },
                phase: share as f32 * 2.0,
                shelter: 0,
            });
        }
    }
    everyone
}

/// Where a placed actor stands now; at home and idle while it has no walk.
fn walker(
    header: &RegionalHeader,
    ground: &AshfoxRegionalGround,
    actors: &mut Actors,
    placement: &RegionalPlacement,
    (speed, dwell): (f64, f64),
) -> Now {
    let tick = |x: i64, z: i64| ground.walk_tick(x, z);
    let radius = REGIONAL_WALK_RADIUS;
    let [x, z] = [placement.x, placement.z].map(|v| v.floor() as i64);
    // The square of a walk is far smaller than a tile, so its corners tell whether it is loaded.
    let covered = [-radius, radius].iter().all(|dx| {
        [-radius, radius]
            .iter()
            .all(|dz| tick(x + dx, z + dz).is_some())
    });
    let walking = speed > 0.0 && covered;
    if walking && !actors.walks.contains_key(&placement.id) {
        let home = [placement.x, placement.z];
        let legs = plan_regional_walk(tick, &placement.id, home);
        actors.walks.insert(placement.id.clone(), legs);
    }
    let legs = actors.walks.get(&placement.id).and_then(Option::as_ref);
    let pose = legs.filter(|_| walking).and_then(|legs| {
        regional_pose_at(legs, speed / header.block_meters, dwell, actors.seconds)
    });
    let (at, turn, action) = match pose {
        Some(p) if p.walking => ([p.x, p.tick, p.z], p.turn, "walk"),
        Some(p) => (
            [p.x, p.tick, p.z],
            placement.turn,
            if dwell > 0.0
                && header.archetypes[placement.archetype]
                    .behaviour
                    .as_ref()
                    .is_some_and(|b| b["actor"] == "animal")
            {
                "feed"
            } else {
                "idle"
            },
        ),
        None => (
            [placement.x, f64::from(placement.y), placement.z],
            placement.turn,
            "idle",
        ),
    };
    Now {
        who: Who::Placed(placement.id.clone()),
        archetype: placement.archetype,
        at: DVec3::new(at[0], at[1] * 0.5, at[2]) * header.block_meters,
        turn: quarter(turn),
        action,
        phase: regional_life_share(&placement.id, 7) as f32 * 4.0,
        shelter: 0,
    }
}

/// The ground that each placed design that stands still covers, in blocks of X and Z, and the
/// height of its top.
fn roofs(header: &RegionalHeader, ground: &AshfoxRegionalGround) -> Vec<([f64; 4], f64)> {
    let still = ground.placements().filter_map(|p| {
        let design = &header.archetypes[p.archetype];
        design.behaviour.is_none().then_some((p, design.bounds))
    });
    still
        .map(|(p, b)| {
            let turned = quarter(p.turn);
            let [low, high] =
                [b.min, b.max].map(|c| turned * Vec3::new(c[0] as f32, 0.0, c[2] as f32));
            let (low, high) = (low.min(high).as_dvec3(), low.max(high).as_dvec3());
            let covered = [p.x + low.x, p.z + low.z, p.x + high.x, p.z + high.z];
            (covered, f64::from(p.y) * 0.5 + b.max[1])
        })
        .collect()
}

/// How far a point in metres is sheltered: wholly half a metre under a roof, else as far as the
/// ground above it keeps the sky out.
fn shelter(
    header: &RegionalHeader,
    ground: &AshfoxRegionalGround,
    roofs: &[([f64; 4], f64)],
    at: DVec3,
) -> u8 {
    let [x, z] = [at.x, at.z].map(|v| v / header.block_meters);
    let under = roofs.iter().any(|&([x0, z0, x1, z1], top)| {
        x >= x0 && x <= x1 && z >= z0 && z <= z1 && at.y < top * header.block_meters - 0.5
    });
    if under {
        u8::MAX
    } else {
        (ground.subterranean_factor(at) * 255.0).round() as u8
    }
}
