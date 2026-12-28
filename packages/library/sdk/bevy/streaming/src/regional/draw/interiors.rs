//! Interior props follow room admission. Shell fragments share the placement cover.
use super::clusters::{CellBatches, ClusterAssets, Submission, TileRows};
use super::models::Scenes;
use super::spawn::quarter;
use crate::regional::plugin::{AshfoxRegionalState, AshfoxTileFailed};
use crate::regional::spatial::Cells;
use crate::regional::stream::RegionalStream;
use crate::regional::voxels::Cover;
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalHeader, RegionalPlacement, TileKey,
};
use ashfox_bevy_look::interiors::{RoomLighting, WindowOpacity};

use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::system::{Commands, ResMut};
use bevy::math::DVec3;
use std::collections::{HashMap, HashSet};

/// One furnished placement.
struct Room {
    key: TileKey,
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
    }
}

fn weight(header: &RegionalHeader, at: usize) -> u64 {
    let design = &header.archetypes[at];
    let glb: u64 = design.fragments.as_ref().map_or_else(
        || {
            design
                .files
                .iter()
                .filter(|f| f.role == "exterior.glb")
                .map(|f| f.bytes)
                .sum()
        },
        |fs| fs.distant.iter().map(|f| f.file.bytes).sum(),
    );
    glb + design
        .maps
        .iter()
        .flat_map(|m| [Some(&m.base), m.mr.as_ref(), m.normal.as_ref()])
        .flatten()
        .map(|f| f.bytes)
        .sum::<u64>()
}

/// Those of one open world, by placement id.
#[derive(Default)]
pub(crate) struct Interiors {
    rooms: HashMap<(Entity, String), Room>,
    cover: Option<Cover>,
    revision: Option<u64>,
    batches: HashMap<(TileKey, String), CellBatches>,
    rows: HashMap<(Entity, String), TileRows>,
    /// Bytes held for what the rooms need.
    held: HashMap<usize, u64>,
    /// Placements that were told to have no room in the budget.
    crowded: HashSet<String>,
    pub(crate) failed: HashMap<String, String>,
    pub(crate) inside_pending: bool,
    pub(crate) pending: bool,
}

impl Interiors {
    pub(super) fn uses(&self, at: usize) -> bool {
        self.held.contains_key(&at)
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
    }

    /// Gives back what no room needs any more.
    fn release(&mut self, stream: &mut RegionalStream) {
        let used: HashSet<usize> = self
            .rooms
            .iter()
            .filter_map(|((_, name), room)| self.batches.get(&(room.key, name.clone())))
            .flat_map(|batch| batch.keys().copied())
            .collect();
        self.held.retain(|&part, &mut bytes| {
            let stays = used.contains(&part);
            if !stays {
                stream.free(bytes);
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

fn committed_batches(
    cells: &Cells,
    header: &RegionalHeader,
) -> HashMap<(TileKey, String), CellBatches> {
    let live = cells.live.read().unwrap();
    let world = live.borrow_world();
    let linked = live.borrow_linked();
    let mut out = HashMap::new();
    let mut keys = HashMap::new();
    for block in linked.data.blocks {
        if let Some(id) = world.block_id(&block.name)
            && let Some(at) = header.archetypes.iter().position(|a| a.id == block.name)
        {
            keys.insert(
                id,
                (
                    at,
                    block.states.as_ref().is_some_and(|s| s.parts.is_empty()),
                ),
            );
        }
    }
    for n in 0..world.tile_count() {
        let Some(page) = world.model_page(n) else {
            continue;
        };
        let tile = world.tile(n).unwrap();
        let frame = tile.placement;
        let key = if let Some((key, name, _)) = linked.owners.get(&frame.id) {
            (*key, name.clone())
        } else {
            (
                super::voxel::terrain_owner(tile, header.tile_blocks as i32 / 16),
                String::new(),
            )
        };
        let batch = out.entry(key).or_insert_with(CellBatches::new);
        let [a, b, c] = tile.key.map(|v| 16 * v);
        for (i, &raw) in page.iter().enumerate() {
            if raw == 0 {
                continue;
            }
            let v = world.value(raw).unwrap();
            let Some(&(at, switch)) = keys.get(&v.block_id) else {
                continue;
            };
            let i = i as i32;
            let [x, y, z] = frame
                .world_cell([a + (i & 15), b + (i >> 8), c + ((i >> 4) & 15)])
                .unwrap();
            let bits = (v.facing + frame.yaw()) & 3 | (v.state << 2) | (u8::from(switch) << 6);
            batch.entry(at).or_default().push([x, y, z, bits as i32]);
        }
    }
    out
}

/// Furnishes the buildings near the eye of each open world.
pub(crate) fn furnish(
    mut commands: Commands,
    scenes: Scenes,
    mut state: ResMut<AshfoxRegionalState>,
    mut assets: ClusterAssets,
) {
    let state = &mut *state;
    for (world, staged) in [(&mut state.open, false), (&mut state.next, true)] {
        let Some(open) = world else { continue };
        for (key, message) in furnish_world(open, staged, &mut commands, &scenes, &mut assets) {
            if staged {
                open.failure = Some(message.clone());
            }
            commands.trigger(AshfoxTileFailed { key, message });
        }
    }
}

fn furnish_world(
    open: &mut OpenWorld,
    staged: bool,
    commands: &mut Commands,
    scenes: &Scenes,
    assets: &mut ClusterAssets,
) -> Vec<(TileKey, String)> {
    let index = &open.index;
    let source = &open.source;
    let header = &index.header;
    let inside = &mut open.picture.interiors;
    let clusters = &mut open.picture.clusters;
    if let Some(cells) = open.voxels.as_deref()
        && (inside.revision != Some(open.base.revision) || inside.cover != open.cover)
    {
        inside.revision = Some(open.base.revision);
        inside.cover.clone_from(&open.cover);
        let next = committed_batches(cells, header);
        let mut changed = HashSet::new();
        for (key, group) in inside.batches.iter().chain(next.iter()) {
            if inside.batches.get(key) != Some(group) || next.get(key) != Some(group) {
                changed.insert(key.1.as_str());
            }
        }
        for id in inside
            .rows
            .keys()
            .filter(|(_, name)| changed.contains(name.as_str()))
            .cloned()
            .collect::<Vec<_>>()
        {
            clusters.release(inside.rows.remove(&id), &assets.changes, commands);
        }
        inside.batches = next;
    }
    let mut near = Vec::new();
    inside.pending = false;
    inside.inside_pending = false;
    // A large room may be in reach while its placement anchor is still on a coarser tile.
    // A replacement furnishes its hidden entry tiles before publishing them.
    let tiles = if staged {
        &open.stream.entry
    } else {
        &open.picture.shown
    };
    for &key in tiles {
        let current = open.tiles.get(&key).zip(open.picture.resident.get(&key));
        if let Some((tile, resident)) = current {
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
                if matches!(open.picture.models.settled(p.archetype), Some(Err(_))) {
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
                    inside.pending |= !ready && !inside.failed.contains_key(&p.id);
                    if metres == 0. && !ready {
                        inside.inside_pending = true;
                        if inside.failed.contains_key(&p.id) || inside.crowded.contains(&p.id) {
                            open.failure =
                                Some(format!("required interior {} unavailable in {key:?}", p.id));
                        }
                    }
                    near.push((metres, key, root, origin, p, id));
                }
            }
        }
    }
    near.sort_by(|a, b| a.0.total_cmp(&b.0));
    let ids: HashSet<&str> = near.iter().map(|n| n.4.id.as_str()).collect();
    let live: HashSet<_> = near.iter().map(|n| &n.5).collect();
    let gone = inside.rooms.keys().filter(|id| !live.contains(*id));
    for id in gone.cloned().collect::<Vec<_>>() {
        clusters.release(inside.rows.remove(&id), &assets.changes, commands);
        inside.empty(&id, commands);
    }
    inside.failed.retain(|id, _| ids.contains(id.as_str()));
    inside.crowded.retain(|id| ids.contains(id.as_str()));
    let (stream, models) = (&mut open.stream, &mut open.picture.models);
    inside.release(stream);
    let mut failed = Vec::new();
    for (metres, key, root, origin, p, id) in near {
        let at = p.archetype;
        let Some(_) = &header.archetypes[at].interior else {
            continue;
        };
        if inside.failed.contains_key(&p.id) {
            continue;
        }
        if let Some(batch) = inside.batches.get(&(key, p.id.clone())) {
            let need = batch
                .keys()
                .copied()
                .filter(|part| !inside.held.contains_key(part));
            let need: HashSet<usize> = need.collect();
            let bytes = need.iter().map(|&part| weight(header, part)).sum();
            if bytes > 0 && !stream.hold(bytes) {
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
            key,
            progress: None,
            backing: None,
        });
        if let Some(batch) = inside.batches.get(&(key, p.id.clone())) {
            if !inside.rows.contains_key(&id) {
                let mut ready = true;
                for &part in batch.keys() {
                    models.request(source, &header.archetypes, part);
                    ready &= clusters.contains(part) && models.dressed.contains(&part);
                    if let Some(Err(why)) = models.settled(part) {
                        let message = format!("interior of {}: {why}", p.id);
                        inside.failed.insert(p.id.clone(), message.clone());
                        failed.push((key, message));
                        break;
                    }
                }
                if !ready {
                    continue;
                }
                let Some(rows) = clusters.prepare(
                    Submission::Cells(root, batch, header.block_meters),
                    commands,
                    origin,
                    assets,
                    None,
                    false,
                ) else {
                    continue;
                };
                inside.rows.insert(id.clone(), rows);
            }
        }
        let Some((building, pane)) = room.backing.or_else(|| scenes.backing(root, &p.id)) else {
            continue;
        };
        if room.backing.is_none() {
            room.backing = Some((building, pane));
            enable_room_light(commands, building);
        }
        room.reveal(commands, building, pane, metres);
        clusters.visibility(
            inside.rows.get_mut(&id),
            room.progress.is_some_and(|t| t > 0.),
            commands,
            models,
            &assets.changes,
        );
    }
    if !failed.is_empty() {
        inside.release(stream);
    }
    failed
}
