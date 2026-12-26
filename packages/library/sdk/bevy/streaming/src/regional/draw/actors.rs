//! Owner of who moves in a regional world: the residents and animals placed on the shown tiles,
//! each walking its loop from home by the shared rule, and the flocks of its header. Guarantees:
//! where one stands follows from its id, the loaded ground and the time, so a tile may leave and
//! return without a second actor; each plays a clip of its own model on its own skeleton, and
//! one under a roof or the ground stays dry.

use super::look::AshfoxRegionalLook;
use super::models::Dress;
use super::spawn::{Origin, place, quarter};
use crate::regional::plugin::AshfoxRegionalState;
use crate::regional::query::AshfoxRegionalGround;
use crate::regional::world::OpenWorld;
use ashfox_bevy_animation::{AshfoxAnimationActor, AshfoxGraphCache, gltf::ActorScene};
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
use bevy::state::state_scoped::DespawnOnExit;
use bevy::time::Time;
use bevy::world_serialization::WorldAssetRoot;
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
    root: Entity,
    action: Option<&'static str>,
    /// Its meshes and the shelter they are tagged with.
    meshes: Vec<Entity>,
    shelter: u8,
}

/// Those of one open world.
#[derive(Default)]
pub(crate) struct Actors {
    living: HashMap<Who, Actor>,
    /// `None` for a home that nobody can stand on.
    walks: HashMap<String, Option<Vec<Vec<RegionalCell>>>>,
    seconds: f64,
}

impl Actors {
    pub(crate) fn clear(&mut self, commands: &mut Commands) {
        for actor in self.living.values() {
            commands.entity(actor.root).try_despawn();
        }
        *self = Self::default();
    }
}

/// What the actors are read from and shown with.
#[derive(SystemParam)]
pub(crate) struct Stage<'w, 's> {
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
    for now in everyone {
        picture
            .models
            .request(&open.source, &header.archetypes, now.archetype);
        let Some(Ok(scene)) = picture.models.settled(now.archetype) else {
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
            let held = (
                WorldAssetRoot(scene.clone()),
                ActorScene,
                Visibility::Inherited,
            );
            let scope = DespawnOnExit(AshfoxWorldPhase::Active);
            let mut root = commands.spawn((held, FloatingOriginRoot, scope));
            look.apply(&mut root);
            Actor {
                root: root.id(),
                action: None,
                meshes: Vec::new(),
                shelter: 0,
            }
        });
        let transform = at.with_rotation(now.turn);
        commands.entity(actor.root).insert((cell, local, transform));
        if let Ok((mut controller, mut player)) = stage.players.get_mut(actor.root)
            && (actor.action != Some(now.action) || controller.is_added())
        {
            let previous = actor.action.replace(now.action);
            let clip = header.archetypes[now.archetype]
                .behaviour
                .as_ref()
                .and_then(|b| b["actions"][now.action].as_str())
                .unwrap_or_default();
            if let Err(error) = controller.follow(
                previous,
                (now.action, clip),
                now.phase,
                &stage.cache,
                &mut player,
            ) {
                bevy::log::error!("regional actor {}: {error}", actor.root);
            }
        }
        stage.shelter(&mut commands, &mut actor, now.shelter);
        next.insert(now.who, actor);
    }
    for gone in living.into_values() {
        commands.entity(gone.root).try_despawn();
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
                .filter(|&e| self.shapes.contains(e))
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
