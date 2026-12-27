//! The insides of buildings. Guarantees: a placement whose box comes within the load distance of the
//! eye gets its `interior.glb` and its props under its tile, and keeps them until it is past the
//! hysteresis or the tile leaves. The files of an `interior.glb` and of a prop model are counted
//! once per archetype in the resident bytes of the world while a furnished placement needs them,
//! and released with the last one.
//! What cannot be stood is told once, with its reason; the exterior stays.

use super::models::{Dress, Models, Scenes};
use super::spawn::{anchor_of, quarter, stand};
use crate::regional::plugin::{AshfoxRegionalState, AshfoxTileFailed};
use crate::regional::stream::RegionalStream;
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalHeader, RegionalPlacement, RegionalProp, TileKey,
};
use ashfox_bevy_look::interiors::{RoomLighting, WindowOpacity};
use bevy::asset::io::embedded::EmbeddedAssetRegistry;
use bevy::camera::visibility::Visibility;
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
    /// A room carried by the exterior needs no additional entities.
    entities: Vec<Entity>,
    progress: Option<f64>,
    backing: Option<(Entity, Option<Entity>)>,
}

fn enable_room_light(commands: &mut Commands, building: Entity) {
    commands
        .entity(building)
        .entry::<RoomLighting>()
        .and_modify(|mut light| light.furnished = true);
}

impl Room {
    fn reveal(
        &mut self,
        commands: &mut Commands,
        building: Entity,
        pane: Option<Entity>,
        metres: f64,
    ) {
        // The outer hysteresis band holds files only. Inside the admission radius
        // use the same smooth curve in both directions, before pane transmission.
        let target = ((REGIONAL_INTERIOR_LOAD_METERS - metres)
            / REGIONAL_INTERIOR_HYSTERESIS_METERS)
            .clamp(0., 1.);
        // Limit catch-up on a late arrival. A camera starting inside needs no fade.
        let start = self.progress.unwrap_or(if target == 1. { 1. } else { 0. });
        let t = if pane.is_some() {
            target.min(start + 0.5 / REGIONAL_INTERIOR_HYSTERESIS_METERS)
        } else {
            1.
        };
        if self.progress == Some(t) {
            return;
        }
        let previous = self.progress.replace(t).unwrap_or(0.);
        let visibility = |hidden| {
            if hidden {
                Visibility::Hidden
            } else {
                Visibility::Inherited
            }
        };
        if let Some(backing) = pane {
            let opacity = (1. - t * t * (3. - 2. * t)) as f32;
            commands.entity(building).insert(WindowOpacity(opacity));
            if (previous == 1.) != (t == 1.) {
                commands.entity(backing).insert(visibility(t == 1.));
            }
        }
        if (previous == 0.) != (t == 0.) {
            for &entity in &self.entities {
                commands.entity(entity).insert(visibility(t == 0.));
            }
        }
    }
}

/// Something of an interior that takes bytes.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Part {
    /// The `interior.glb` of a building.
    Shell(usize),
    /// A model standing in buildings.
    Prop(usize),
}

fn parts(header: &RegionalHeader, at: usize) -> impl Iterator<Item = Part> {
    let inside = header.archetypes[at].interior.as_ref().unwrap();
    inside
        .shell
        .then_some(Part::Shell(at))
        .into_iter()
        .chain(inside.props.iter().map(|p| Part::Prop(p.archetype)))
}

/// Bytes of the files a part reads.
fn weight(header: &RegionalHeader, part: Part) -> u64 {
    let (at, role) = match part {
        Part::Shell(at) => (at, "interior.glb"),
        Part::Prop(at) => (at, "exterior.glb"),
    };
    let archetype = &header.archetypes[at];
    let glb = archetype.files.iter().filter(|f| f.role == role);
    let glb: u64 = glb.map(|f| f.bytes).sum();
    let maps = match part {
        Part::Shell(_) => &[][..],
        Part::Prop(_) => &archetype.maps,
    };
    let maps = maps
        .iter()
        .flat_map(|m| [Some(&m.base), m.mr.as_ref(), m.normal.as_ref()]);
    glb + maps.flatten().map(|f| f.bytes).sum::<u64>()
}

/// Those of one open world, by placement id.
#[derive(Default)]
pub(crate) struct Interiors {
    rooms: HashMap<(Entity, String), Room>,
    /// Bytes held for what the rooms need.
    held: HashMap<Part, u64>,
    /// Placements that were told to have no room in the budget.
    crowded: HashSet<String>,
    failed: HashSet<String>,
    pub(super) inside_pending: bool,
    pub(super) pending: bool,
}

impl Interiors {
    pub(super) fn uses(&self, at: usize) -> bool {
        self.held.contains_key(&Part::Prop(at))
    }

    fn empty(&mut self, id: &(Entity, String), commands: &mut Commands) {
        let Some(room) = self.rooms.remove(id) else {
            return;
        };
        if let Some((building, pane)) = room.backing {
            commands
                .entity(building)
                .queue_silenced(|mut e: bevy::ecs::world::EntityWorldMut| {
                    if let Some(mut light) = e.get_mut::<RoomLighting>() {
                        light.furnished = false;
                    }
                });
            if let Some(backing) = pane {
                commands.entity(building).try_insert(WindowOpacity(1.));
                commands.entity(backing).try_insert(Visibility::Inherited);
            }
        }
        for entity in room.entities {
            commands.entity(entity).try_despawn();
        }
    }

    /// Gives back what no room needs any more.
    fn release(
        &mut self,
        header: &RegionalHeader,
        stream: &mut RegionalStream,
        models: &mut Models,
        memory: &EmbeddedAssetRegistry,
    ) {
        let rooms = self.rooms.values();
        let used: HashSet<Part> = rooms.flat_map(|r| parts(header, r.archetype)).collect();
        self.held.retain(|&part, &mut bytes| {
            let stays = used.contains(&part);
            if !stays {
                stream.free(bytes);
                if let Part::Shell(at) = part {
                    models.drop_inside(at, memory);
                }
            }
            stays
        });
    }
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
    let index = open
        .pending
        .as_ref()
        .map_or(&open.index, |p| &p.index)
        .clone();
    let source = open.pending.as_ref().map_or(&open.source, |p| &p.source);
    let mut waiting = false;
    let mut error = None;
    let header = &index.header;
    let inside = &mut open.picture.interiors;
    let mut near = Vec::new();
    inside.pending = false;
    inside.inside_pending = false;
    // Only the finest tiles own placements a room can be entered at.
    for &key in open.picture.shown.iter().filter(|key| key.level == 0) {
        let current = open.tiles.get(&key).zip(open.picture.resident.get(&key));
        let next = open
            .pending
            .as_ref()
            .and_then(|p| p.tiles.get(&key))
            .zip(open.picture.staged.get(&key));
        for (staged, (tile, resident)) in [(false, current), (true, next)]
            .into_iter()
            .filter_map(|(s, pair)| pair.map(|v| (s, v)))
        {
            let origin = resident.origin;
            let Some(root) = resident.root else {
                continue;
            };
            for p in &tile.ground.placements {
                let archetype = &header.archetypes[p.archetype];
                if archetype
                    .interior
                    .as_ref()
                    .is_none_or(|i| i.rooms.is_empty() && !i.shell && i.props.is_empty())
                {
                    continue;
                }
                // No exterior entity will ever arrive. Excluding this placement before
                // release also returns any parts that no surviving room still needs.
                if matches!(
                    open.picture.models.settled(source.authored(p.archetype)),
                    Some(Err(_))
                ) {
                    continue;
                }
                let id = (root, p.id.clone());
                let kept = inside.rooms.contains_key(&id);
                let slack = if kept {
                    REGIONAL_INTERIOR_HYSTERESIS_METERS
                } else {
                    0.0
                };
                let metres = away(archetype, p, open.eye) * header.block_meters;
                if metres <= REGIONAL_INTERIOR_LOAD_METERS + slack {
                    let ready = inside
                        .rooms
                        .get(&id)
                        .is_some_and(|room| room.progress.is_some());
                    if staged {
                        waiting |= !ready;
                    } else {
                        inside.pending |= !ready;
                        if metres == 0. && !ready {
                            inside.inside_pending = true;
                            if inside.failed.contains(&p.id) || inside.crowded.contains(&p.id) {
                                open.failure = Some(format!(
                                    "required interior {} unavailable in {key:?}",
                                    p.id
                                ));
                            }
                        }
                    }
                    near.push((metres, key, root, origin, p, id, staged));
                }
            }
        }
    }
    near.sort_by(|a, b| a.0.total_cmp(&b.0));
    let ids: HashSet<&str> = near.iter().map(|n| n.4.id.as_str()).collect();
    let live: HashSet<_> = near.iter().map(|n| &n.5).collect();
    let gone = inside.rooms.keys().filter(|id| !live.contains(*id));
    for id in gone.cloned().collect::<Vec<_>>() {
        inside.empty(&id, commands);
    }
    inside.failed.retain(|id| ids.contains(id.as_str()));
    inside.crowded.retain(|id| ids.contains(id.as_str()));
    let (stream, models) = (&mut open.stream, &mut open.picture.models);
    inside.release(header, stream, models, &scenes.memory);
    let mut failed = Vec::new();
    for (metres, key, root, origin, p, id, staged) in near {
        let at = source.authored(p.archetype);
        let Some(interior) = &header.archetypes[at].interior else {
            continue;
        };
        if !staged && inside.failed.contains(&p.id) {
            continue;
        }
        if !inside.rooms.contains_key(&id) {
            let need = parts(header, at).filter(|part| !inside.held.contains_key(part));
            let need: HashSet<Part> = need.collect();
            let bytes = need.iter().map(|&part| weight(header, part)).sum();
            if bytes > 0 && !stream.hold(bytes) {
                if staged {
                    error = Some("interior budget exceeded".into());
                    continue;
                }
                if inside.crowded.insert(p.id.clone()) {
                    let why = "the memory budget has no room for it";
                    failed.push((key, format!("interior of {}: {why}", p.id)));
                }
                continue;
            }
            let need = need.into_iter().map(|part| (part, weight(header, part)));
            inside.held.extend(need);
        }
        inside.crowded.remove(&p.id);
        let room = inside.rooms.entry(id.clone()).or_insert(Room {
            archetype: at,
            entities: Vec::new(),
            progress: None,
            backing: None,
        });
        // Until every scene is ready the backing alone covers the opening.
        if let Some((building, pane)) = room.backing {
            // Hidden replacement geometry must not illuminate the live room.
            if !staged && open.replaced.contains(&key) {
                enable_room_light(commands, building);
            }
            if room.progress.is_some() || room.entities.iter().all(|&e| scenes.stands(e)) {
                room.reveal(commands, building, pane, metres);
            }
            continue;
        }
        if interior.shell {
            models.request_inside(source, &header.archetypes, at);
        }
        for prop in &interior.props {
            models.request(source, &header.archetypes, prop.archetype);
        }
        let anchor = anchor_of(header, p, origin);
        let shell = interior.shell.then(|| {
            models
                .settled_inside(at)
                .map(|m| (m, stand(header, at, anchor, p.turn)))
        });
        let props = interior.props.iter().map(|prop| {
            let model = models.settled(prop.archetype);
            model.map(|model| (model, spot(header, prop, anchor, p.turn)))
        });
        let parts = shell.into_iter().chain(props).collect::<Vec<_>>();
        if let Some(message) = parts.iter().flatten().find_map(|(m, _)| m.err()) {
            if staged {
                error = Some(message.to_string());
                continue;
            }
            failed.push((key, format!("interior of {}: {message}", p.id)));
            inside.failed.insert(p.id.clone());
            inside.empty(&id, commands);
            continue;
        }
        if parts.iter().any(Option::is_none) {
            continue;
        }
        // Prepare receiver data while the hidden shell and props spawn. The backing stays
        // visible until their first lit frame.
        let Some((building, pane)) = scenes.backing(root, &p.id) else {
            continue;
        };
        room.backing = Some((building, pane));
        if !staged {
            enable_room_light(commands, building);
        }
        for (slot, (model, place)) in parts.into_iter().flatten().enumerate() {
            let held = WorldAssetRoot(model.unwrap().clone());
            let mut entity = commands.spawn((held, place, ChildOf(root), Visibility::Hidden));
            look.apply(&mut entity);
            if let Some(prop) = interior
                .props
                .get(slot.wrapping_sub(usize::from(interior.shell)))
            {
                let index = slot - usize::from(interior.shell);
                if !header.archetypes[prop.archetype].leaves.is_empty() {
                    let id = serde_json::json!([p.id, index]).to_string();
                    entity.insert(super::models::LeafRig::new(
                        &id,
                        prop.archetype,
                        open.serial,
                    ));
                }
                models.play(prop.archetype, &mut entity, &p.id, slot);
                models.fixtures(
                    &mut entity,
                    &header.archetypes[prop.archetype],
                    prop.archetype,
                    building,
                    Some(index),
                    false,
                );
            } else {
                entity.insert(super::live::Placement::new(&p.id, open.serial, true));
                if !header.archetypes[at].leaves.is_empty() {
                    entity.insert(super::models::LeafRig::new(&p.id, at, open.serial));
                }
                models.fixtures(
                    &mut entity,
                    &header.archetypes[at],
                    at,
                    building,
                    None,
                    true,
                );
            }
            room.entities.push(entity.id());
        }
    }
    if let Some(p) = open.pending.as_mut() {
        p.rooms_waiting = waiting;
        if error.is_some() {
            p.failure = error;
        }
    }
    if !failed.is_empty() {
        inside.release(header, stream, models, &scenes.memory);
    }
    failed
}
