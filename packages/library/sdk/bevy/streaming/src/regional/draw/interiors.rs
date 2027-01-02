//! Interior props follow room admission. Shell fragments share the placement cover.
use super::clusters::{CellBatches, ClusterAssets, Submission, TileRows};
use super::models::Scenes;
use super::spawn::quarter;
use crate::regional::plugin::{AshfoxRegionalState, AshfoxTileFailed};
use crate::regional::spatial::Cells;
use crate::regional::stream::RegionalStream;
use crate::regional::voxels::{Cover, core::Cell};
use crate::regional::world::OpenWorld;
use ashfox_bevy_foundation::assets::game::PackBlock;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INTERIOR_HYSTERESIS_METERS, REGIONAL_INTERIOR_LOAD_METERS, RegionalArchetype,
    RegionalHeader, RegionalLight, RegionalPlacement, TileKey,
};
use ashfox_bevy_look::interiors::{RoomLighting, WindowOpacity};
use bevy::prelude::Transform;

use bevy::camera::visibility::Visibility;
use bevy::ecs::entity::Entity;
use bevy::ecs::system::{Commands, ResMut};
use bevy::math::DVec3;
use std::collections::{BTreeSet, HashMap, HashSet};

/// One furnished placement.
struct Room {
    key: TileKey,
    progress: Option<f64>,
    backing: Option<(Entity, Option<Entity>)>,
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

pub(super) type Motions = HashMap<[i32; 3], Motion>;
pub(super) struct Motion {
    block: PackBlock,
    start: Vec<f64>,
    end: Vec<f64>,
    shown: Vec<f64>,
    elapsed: f64,
    duration: f64,
    pub(super) parts: Vec<Transform>,
}
impl Motion {
    pub(super) fn finished(&self) -> bool {
        self.elapsed >= self.duration
    }
    fn step(&mut self, dt: f64) {
        self.elapsed = (self.elapsed + dt).min(self.duration);
        let t = self.elapsed / self.duration;
        for (i, value) in self.shown.iter_mut().enumerate() {
            *value = self.start[i] * (1. - t) + self.end[i] * t;
        }
        self.parts = super::cluster_shape::held_parts(&self.block, &self.shown);
    }
}
/// The model and fixture projection of one placement at a committed revision.
#[derive(Default, PartialEq)]
struct Batch {
    models: CellBatches,
    bounds: Vec<[f64; 6]>,
    enclosed: CellBatches,
    removed: HashSet<usize>,
}

/// Those of one open world, by placement id.
#[derive(Default)]
pub(crate) struct Interiors {
    rooms: HashMap<(Entity, String), Room>,
    motions: Motions,
    cover: Option<Cover>,
    revision: Option<u64>,
    edited: HashSet<TileKey>,
    batches: HashMap<(TileKey, String), Batch>,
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
    pub(crate) fn restore_poses(&mut self) {
        self.motions.clear();
    }
    pub(crate) fn transition(&mut self, cell: [i32; 3], edge: Option<(PackBlock, u8, u8, f64)>) {
        let previous = self.motions.remove(&cell);
        let Some((block, from, to, duration)) = edge else {
            return;
        };
        let states = block.states.as_ref().unwrap();
        let pose = |code| {
            states
                .poses
                .iter()
                .find(|p| p.code == code)
                .unwrap()
                .values
                .clone()
        };
        let start = previous.map_or_else(|| pose(from), |m| m.shown);
        let end = pose(to);
        self.motions.insert(
            cell,
            Motion {
                block,
                start: start.clone(),
                end,
                shown: start,
                elapsed: 0.,
                duration,
                parts: Vec::new(),
            },
        );
    }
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
            .flat_map(|batch| batch.models.keys().copied())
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

fn room_at(
    interior: &ashfox_bevy_foundation::regional::RegionalInterior,
    cell: [i32; 3],
) -> Option<&ashfox_bevy_foundation::regional::StructureRoomRecord> {
    interior.rooms.iter().find(|r| {
        cell.into_iter()
            .enumerate()
            .all(|(i, n)| n * 16 >= r.clear[i] && n * 16 < r.clear[i + 3])
    })
}

fn committed_batches(
    cells: &Cells,
    cover: Option<&Cover>,
    header: &RegionalHeader,
) -> HashMap<(TileKey, String), Batch> {
    let live = cells.live.load();
    let world = live.snapshot();
    let linked = live.borrow_linked();
    let mut out = HashMap::new();
    // Shell-only edits have no model page. Check the same cells as the
    // caster binding once per edited placement, including on a fresh cover.
    let edited: BTreeSet<_> = world
        .changes()
        .map(|e| e.cell.0)
        .filter(|&id| id != 0)
        .collect();
    for id in edited {
        let Some((key, name, _)) = linked.owners.get(&id) else {
            continue;
        };
        let Some(&(at, _)) = cover.and_then(|c| c.parts.get(name)) else {
            continue;
        };
        let removed: HashSet<_> = header.archetypes[at]
            .lights
            .iter()
            .flat_map(|l| &l.members)
            .filter_map(|m| {
                let cell = Cell(id, super::lamps::member_cell(&m.id)?);
                let base = world.base(cell).ok()?;
                (world.cell(cell) != Ok(base)).then_some(m.target)
            })
            .collect();
        if !removed.is_empty() {
            out.insert(
                (*key, name.clone()),
                Batch {
                    removed,
                    ..Default::default()
                },
            );
        }
    }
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
        let interior = cover
            .and_then(|c| c.parts.get(&key.1))
            .and_then(|&(at, _)| header.archetypes[at].interior.as_ref());
        let batch = out.entry(key).or_default();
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
            let local = [a + (i & 15), b + (i >> 8), c + ((i >> 4) & 15)];
            if frame.id != 0 {
                for part in 0..2 {
                    let Some(shape) = world.cell_box(Cell(frame.id, local), part).unwrap() else {
                        break;
                    };
                    batch.bounds.push(std::array::from_fn(|n| {
                        let j = n % 3;
                        (f64::from(local[j]) + if n < 3 { shape.min[j] } else { shape.max[j] })
                            * 16.
                    }));
                }
            }
            let emits = !header.archetypes[at].lights.is_empty();
            let enclosed = emits && interior.and_then(|r| room_at(r, local)).is_some();
            if enclosed {
                let [x, y, z] = local;
                batch.enclosed.entry(at).or_default().push([
                    x,
                    y,
                    z,
                    i32::from(v.facing) | if switch && v.state == 0 { 64 } else { 0 },
                ]);
            }
            let [x, y, z] = frame.world_cell(local).unwrap();
            let bits = (v.facing + frame.yaw()) & 3 | (v.state << 2) | (u8::from(switch) << 6);
            let light = live
                .with(|r| {
                    r.state
                        .projection
                        .lock()
                        .ok()?
                        .as_ref()?
                        .model_light(Cell(frame.id, local))
                        .ok()
                })
                .unwrap_or_default();
            let outdoor = emits && !enclosed && (!switch || v.state != 0);
            batch.models.entry(at).or_default().push([
                x,
                y,
                z,
                i32::from(bits) | (i32::from(outdoor) << 7) | (i32::from(light) << 8),
            ]);
        }
    }
    out
}

fn room_lights(
    header: &RegionalHeader,
    at: usize,
    batch: Option<&Batch>,
) -> (Vec<RegionalLight>, Vec<usize>) {
    let base = &header.archetypes[at];
    let mut lights: Vec<_> = base
        .lights
        .iter()
        .filter(|l| l.room.is_some())
        .filter_map(|l| super::lamps::installed(l, batch.map(|b| &b.removed)))
        .map(|l| l.into_owned())
        .collect();
    let mut off = Vec::new();
    let interior = base.interior.as_ref().unwrap();
    for (&key, rows) in batch.into_iter().flat_map(|b| &b.enclosed) {
        for &[x, y, z, bits] in rows {
            let Some(room) = room_at(interior, [x, y, z]) else {
                continue;
            };
            for lamp in &header.archetypes[key].lights {
                let mut light = lamp.clone();
                let [mut dx, dy, mut dz] = light.position;
                for _ in 0..(bits & 3) {
                    (dx, dz) = (-dz, dx);
                }
                let [ox, oy, oz] = interior.origin;
                light.position = [
                    ox + f64::from(x) + 0.5 + dx,
                    oy + f64::from(y) + dy,
                    oz + f64::from(z) + 0.5 + dz,
                ];
                light.id = format!("{x}/{y}/{z}/{}", lamp.id);
                light.members.clear();
                light.room = Some(room.id.clone());
                if bits & 64 != 0 {
                    off.push(lights.len());
                }
                lights.push(light);
            }
        }
    }
    (lights, off)
}

/// Furnishes the buildings near the eye of each open world.
pub(crate) fn furnish(
    mut commands: Commands,
    scenes: Scenes,
    ground: bevy::prelude::Res<crate::regional::AshfoxRegionalGround>,
    mut state: ResMut<AshfoxRegionalState>,
    mut assets: ClusterAssets,
    look: bevy::prelude::Res<super::look::AshfoxRegionalLook>,
    origin: super::spawn::Origin,
) {
    let state = &mut *state;
    for (i, state) in state.slots.iter_mut().enumerate() {
        let ground = if i == 0 { &*ground } else { &state.ground };
        for (world, staged) in [(&mut state.open, false), (&mut state.next, true)] {
            let Some(open) = world else { continue };
            for (key, message) in furnish_world(
                open,
                staged,
                &mut commands,
                (&scenes, ground),
                &mut assets,
                &look.key,
                &origin,
            ) {
                if staged {
                    open.failure = Some(message.clone());
                }
                commands.trigger(AshfoxTileFailed {
                    placement: open.source.key.clone(),
                    generation: open.base.generation,
                    key,
                    message,
                });
            }
        }
    }
}

fn furnish_world(
    open: &mut OpenWorld,
    staged: bool,
    commands: &mut Commands,
    (scenes, ground): (&Scenes, &crate::regional::AshfoxRegionalGround),
    assets: &mut ClusterAssets,
    look: &ashfox_bevy_foundation::AssetKey,
    anchor: &super::spawn::Origin,
) -> Vec<(TileKey, String)> {
    let index = &open.index;
    let source = &open.source;
    let header = &index.header;
    let ready = open.draw_ready();
    let inside = &mut open.picture.interiors;
    let clusters = &mut open.picture.clusters;
    if ready
        && let Some(cells) = open.voxels.as_deref()
        && (inside.revision != Some(open.base.revision) || inside.cover != open.cover)
    {
        if !staged && inside.revision != Some(open.base.revision) {
            // Include the tiles whose last edit has just been reverted.
            open.picture.lamp_updates.extend(inside.edited.drain());
            inside.edited.extend(ground.edited_tiles());
            open.picture.lamp_updates.extend(&inside.edited);
        }
        inside.revision = Some(open.base.revision);
        inside.cover.clone_from(&open.cover);
        let next = committed_batches(cells, open.cover.as_ref(), header);
        for key in inside.batches.keys().chain(next.keys()) {
            if inside.batches.get(key) != next.get(key) {
                open.picture.lamp_updates.insert(key.0);
            }
        }
        for ((_, name), room) in &mut inside.rooms {
            let key = (room.key, name.clone());
            if inside.batches.get(&key) != next.get(&key) {
                room.backing = None;
            }
        }
        for id in inside
            .rows
            .iter()
            .filter(|(id, rows)| {
                rows.animated
                    .iter()
                    .any(|row| !inside.motions.contains_key(&row.0))
                    || inside.rooms.get(*id).is_some_and(|r| {
                        let key = (r.key, id.1.clone());
                        inside.batches.get(&key).map(|b| &b.models)
                            != next.get(&key).map(|b| &b.models)
                    })
            })
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>()
        {
            clusters.release(inside.rows.remove(&id), &assets.changes, commands);
        }
        inside.batches = next;
    }
    // Uploads can precede publication. Sample ground only when the tile is
    // shown, including on first entry and after a staged replacement.
    for key in &open.step.release {
        open.picture.lamp_updates.remove(key);
    }
    let shown = &open.picture.shown;
    for key in open
        .picture
        .lamp_updates
        .extract_if(|key| !staged && shown.contains(key))
    {
        let Some((tile, resident)) = open
            .tiles
            .get(&key)
            .zip(open.picture.resident.get_mut(&key))
        else {
            continue;
        };
        let terrain = inside.batches.get(&(key, String::new()));
        if resident.root.is_none() && terrain.is_some() {
            let Some(placed) = super::spawn::place(
                resident.origin,
                (open.placement, header.block_meters),
                anchor.config(),
                anchor.anchor_cell(),
            ) else {
                return vec![(key, "tile outside the floating origin grid".into())];
            };
            let visible = if open.picture.visible.contains(&key) {
                Visibility::Inherited
            } else {
                Visibility::Hidden
            };
            resident.root = Some(
                commands
                    .spawn((placed, visible, ashfox_bevy_foundation::FloatingOriginRoot))
                    .id(),
            );
        }
        let Some(root) = resident.root else { continue };
        let mut sources = super::lamps::Sources {
            header,
            ground,
            catalog: &mut open.picture.lamps,
            origin: resident.origin,
            root,
            tile: ashfox_bevy_look::impact_lights::RegionalLamps {
                key: look.clone(),
                heads: Vec::new(),
            },
        };
        if let Some(batch) = terrain {
            sources.cells(&batch.models);
        }
        for p in &tile.ground.placements {
            if open.picture.lost.contains(&p.id) {
                continue;
            }
            let batch = inside.batches.get(&(key, p.id.clone()));
            sources.placement(p, open.base.generation, batch.map(|b| &b.removed));
            if let Some(batch) = batch {
                sources.cells(&batch.models);
            }
        }
        if sources.tile.heads.is_empty() {
            commands
                .entity(root)
                .remove::<ashfox_bevy_look::impact_lights::RegionalLamps>();
        } else {
            commands.entity(root).insert(sources.tile);
        }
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
            if inside.batches.contains_key(&(key, String::new())) {
                let id = (root, String::new());
                inside.pending |= !inside.rows.contains_key(&id);
                near.push((0., key, root, origin, None, id));
            }
            for p in &tile.ground.placements {
                if open.picture.lost.contains(&p.id) {
                    continue;
                }
                let archetype = &header.archetypes[p.archetype];
                if archetype.interior.as_ref().is_none_or(|i| {
                    i.rooms.is_empty()
                        && !i.shell
                        && !inside.batches.contains_key(&(key, p.id.clone()))
                }) {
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
                    near.push((metres, key, root, origin, Some(p), id));
                }
            }
        }
    }
    near.sort_by(|a, b| a.0.total_cmp(&b.0));
    let ids: HashSet<&str> = near.iter().map(|n| n.5.1.as_str()).collect();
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
        let name = &id.1;
        if inside.failed.contains_key(name) {
            continue;
        }
        let batch = inside.batches.get(&(key, name.clone()));
        if let Some(batch) = batch {
            let need = batch
                .models
                .keys()
                .copied()
                .filter(|part| !inside.held.contains_key(part));
            let need: HashSet<usize> = need.collect();
            let bytes = need.iter().map(|&part| weight(header, part)).sum();
            if bytes > 0 && !stream.hold(bytes) {
                if inside.crowded.insert(name.clone()) {
                    let why = "the memory budget has no room for it";
                    failed.push((key, format!("interior of {}: {why}", name)));
                }
                continue;
            }
            let need = need.into_iter().map(|part| (part, weight(header, part)));
            inside.held.extend(need);
        }
        inside.crowded.remove(name);
        let room = inside.rooms.entry(id.clone()).or_insert(Room {
            key,
            progress: None,
            backing: None,
        });
        if let Some(batch) = batch
            && !batch.models.is_empty()
            && !inside.rows.contains_key(&id)
        {
            let mut ready = true;
            for &part in batch.models.keys() {
                models.request(source, &header.archetypes, part);
                ready &= clusters.contains(part) && models.dressed.contains(&part);
                if let Some(Err(why)) = models.settled(part) {
                    let message = format!("interior of {}: {why}", name);
                    inside.failed.insert(name.clone(), message.clone());
                    failed.push((key, message));
                    break;
                }
            }
            if !ready {
                continue;
            }
            let Some(rows) = clusters.prepare(
                Submission::Cells(root, &batch.models, header.block_meters, &inside.motions),
                commands,
                origin,
                (open.placement, header.block_meters),
                assets,
                None,
                false,
            ) else {
                continue;
            };
            inside.rows.insert(id.clone(), rows);
        }
        if let Some(p) = p {
            let Some((building, pane)) = room.backing.or_else(|| scenes.backing(root, &p.id))
            else {
                continue;
            };
            if room.backing.is_none() {
                room.backing = Some((building, pane));
                let boxes = batch.map(|b| b.bounds.clone()).unwrap_or_default();
                let (lamps, off) = room_lights(header, p.archetype, batch);
                commands
                    .entity(building)
                    .entry::<RoomLighting>()
                    .and_modify(move |mut light| {
                        light.furnished = true;
                        light.install_lights(lamps, &off);
                        light.update_openings(&boxes);
                    });
            }
            room.reveal(commands, building, pane, metres);
        } else {
            room.progress = Some(1.);
        }
        clusters.visibility(
            inside.rows.get_mut(&id),
            room.progress.is_some_and(|t| t > 0.),
            commands,
            models,
            &assets.changes,
        );
    }
    if !inside.motions.is_empty() {
        for m in inside.motions.values_mut() {
            m.step(assets.time.delta_secs_f64());
        }
        for tile in inside.rows.values_mut() {
            clusters.animate(tile, &inside.motions, &assets.changes);
        }
        inside.motions.retain(|_, m| !m.finished());
    }
    if !failed.is_empty() {
        inside.release(stream);
    }
    failed
}
