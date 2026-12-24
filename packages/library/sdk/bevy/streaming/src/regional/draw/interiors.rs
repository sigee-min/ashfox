//! The insides of buildings. Guarantees: a placement whose box comes within the load distance of the
//! eye gets its `interior.glb` and its props under its tile, and keeps them until it is past the
//! hysteresis or the tile leaves. An `interior.glb` is read once per archetype, counted in the
//! resident bytes of the world and released when no placement keeps it. What cannot be stood is told
//! once, with its reason; the exterior stays.

use super::models::{Dress, Scenes};
use super::spawn::{anchor_of, quarter, stand};
use crate::regional::plugin::{AshfoxRegionalState, AshfoxTileFailed};
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalHeader, RegionalPlacement, RegionalProp, TileKey,
};
use bevy::ecs::entity::Entity;
use bevy::ecs::hierarchy::ChildOf;
use bevy::ecs::system::{Commands, ResMut};
use bevy::math::{DVec3, Quat, Vec3};
use bevy::transform::components::Transform;
use bevy::world_serialization::WorldAssetRoot;
use std::collections::{HashMap, HashSet};

/// One furnished placement.
struct Room {
    archetype: usize,
    /// Empty while its models are on their way.
    entities: Vec<Entity>,
    stood: bool,
}

/// Those of one open world, by placement id.
#[derive(Default)]
pub(crate) struct Interiors {
    rooms: HashMap<String, Room>,
    /// Bytes held for the `interior.glb` of an archetype.
    held: HashMap<usize, u64>,
    /// Placements that were told to have no room in the budget.
    crowded: HashSet<String>,
}

/// Blocks from the eye to the box of a placement.
fn away(archetype: &RegionalArchetype, p: &RegionalPlacement, eye: DVec3) -> f64 {
    let turn = quarter(p.turn);
    let [a, b] = [archetype.bounds.min, archetype.bounds.max]
        .map(|c| (turn * DVec3::from(c).as_vec3()).as_dvec3());
    let anchor = DVec3::new(p.x, f64::from(p.y) * 0.5, p.z);
    eye.distance(eye.clamp(anchor + a.min(b), anchor + a.max(b)))
}

/// The place of a prop from the origin of the tile: its pivot lands on its spot in the building.
fn spot(header: &RegionalHeader, prop: &RegionalProp, anchor: Vec3, turn: u8) -> Transform {
    let building = quarter(turn);
    let yaw = building * Quat::from_rotation_y(prop.rotation.to_radians() as f32);
    let metres = |v: [f64; 3]| (DVec3::from(v) * header.block_meters).as_vec3();
    let [x, z] = header.archetypes[prop.archetype].pivot;
    let at = anchor + building * metres(prop.position) - yaw * metres([x, 0.0, z]);
    Transform::from_translation(at).with_rotation(yaw)
}

/// Furnishes the buildings near the eye of each open world.
pub(crate) fn furnish(
    mut commands: Commands,
    scenes: Scenes,
    mut state: ResMut<AshfoxRegionalState>,
) {
    let state = &mut *state;
    for open in state.open.iter_mut().chain(&mut state.next) {
        // A scene is dressed once, so it waits for the arrays.
        if open.picture.surfaces().is_none() {
            continue;
        }
        let look = Dress {
            key: scenes.look.key.clone(),
            arrays: open.picture.arrays.clone(),
        };
        for (key, message) in furnish_world(open, &mut commands, &scenes, &look) {
            commands.trigger(AshfoxTileFailed { key, message });
        }
    }
}

fn furnish_world(
    open: &mut OpenWorld,
    commands: &mut Commands,
    scenes: &Scenes,
    look: &Dress,
) -> Vec<(TileKey, String)> {
    let index = open.index.clone();
    let header = &index.header;
    let inside = &mut open.picture.interiors;
    let mut near = Vec::new();
    // Only the finest tiles own placements a room can be entered at.
    for &key in open.picture.shown.iter().filter(|key| key.level == 0) {
        let (Some(tile), Some(&root), Some(&origin)) = (
            open.tiles.get(&key),
            open.entities.get(&key),
            open.picture.origins.get(&key),
        ) else {
            continue;
        };
        for p in &tile.ground.placements {
            let archetype = &header.archetypes[p.archetype];
            if archetype.interior.is_none() {
                continue;
            }
            let kept = inside.rooms.contains_key(&p.id);
            let slack = if kept {
                REGIONAL_INTERIOR_HYSTERESIS_METERS
            } else {
                0.0
            };
            let metres = away(archetype, p, open.eye) * header.block_meters;
            if metres <= REGIONAL_INTERIOR_LOAD_METERS + slack {
                near.push((key, root, origin, p));
            }
        }
    }
    let ids: HashSet<&str> = near.iter().map(|n| n.3.id.as_str()).collect();
    inside.rooms.retain(|id, room| {
        let stays = ids.contains(id.as_str());
        if !stays {
            for &entity in &room.entities {
                commands.entity(entity).try_despawn();
            }
        }
        stays
    });
    inside.crowded.retain(|id| ids.contains(id.as_str()));
    let used: HashSet<usize> = inside.rooms.values().map(|r| r.archetype).collect();
    inside.held.retain(|&at, &mut bytes| {
        let stays = used.contains(&at);
        if !stays {
            open.stream.free(bytes);
            open.picture.models.drop_inside(at, &scenes.memory);
        }
        stays
    });
    let mut failed = Vec::new();
    for (key, root, origin, p) in near {
        let at = p.archetype;
        let Some(interior) = &header.archetypes[at].interior else {
            continue;
        };
        if !inside.held.contains_key(&at) {
            let files = header.archetypes[at].files.iter();
            let glb = files.filter(|f| f.role == "interior.glb");
            let bytes = glb.map(|f| f.bytes).sum();
            if !open.stream.hold(bytes) {
                if inside.crowded.insert(p.id.clone()) {
                    let why = "the memory budget has no room for it";
                    failed.push((key, format!("interior of {}: {why}", p.id)));
                }
                continue;
            }
            inside.held.insert(at, bytes);
        }
        inside.crowded.remove(&p.id);
        let room = inside.rooms.entry(p.id.clone()).or_insert(Room {
            archetype: at,
            entities: Vec::new(),
            stood: false,
        });
        if room.stood {
            continue;
        }
        let models = &mut open.picture.models;
        models.request_inside(&open.source, &header.archetypes, at);
        for prop in &interior.props {
            models.request(&open.source, &header.archetypes, prop.archetype);
        }
        let anchor = anchor_of(header, p, origin);
        let batches = models.settled_inside(at);
        let shell = batches.map(|model| (model, stand(header, at, anchor, p.turn)));
        let props = interior.props.iter().map(|prop| {
            let model = models.settled(prop.archetype);
            model.map(|model| (model, spot(header, prop, anchor, p.turn)))
        });
        let Some(parts) = std::iter::once(shell)
            .chain(props)
            .collect::<Option<Vec<_>>>()
        else {
            continue;
        };
        let mut why = None;
        for (model, place) in parts {
            match model {
                Ok(model) => {
                    let held = WorldAssetRoot(model.clone());
                    let mut entity = commands.spawn((held, place, ChildOf(root)));
                    look.apply(&mut entity);
                    room.entities.push(entity.id());
                }
                Err(message) => why = Some(message),
            }
        }
        room.stood = true;
        if let Some(why) = why {
            failed.push((key, format!("interior of {}: {why}", p.id)));
        }
    }
    failed
}
