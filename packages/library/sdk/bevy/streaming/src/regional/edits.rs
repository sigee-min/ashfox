//! A swap is private until all replacement slots can become visible together.
use super::{
    plugin::AshfoxRegionalState,
    source::RegionalSections,
    tile::RegionalTile,
    world::{OpenWorld, decode, wanted_sections},
};
use ashfox_bevy_foundation::regional::{
    RegionalArchetype, RegionalCompletion, RegionalEdits, RegionalIndex, RegionalRevision,
    RegionalTileRecord, TileKey,
};
use bevy::tasks::{AsyncComputeTaskPool, block_on, poll_once};
use std::collections::{HashMap, HashSet};

use super::source::RegionalSource;
use ashfox_bevy_foundation::regional::spatial::read_spatial;
use ashfox_bevy_foundation::verify_regional_bytes;

use std::sync::Arc;

/// One compiler-built placement, including its interior and spatial file.
pub struct BlockPlacement {
    /// The same ticket as every dependent tile.
    pub ticket: RegionalRevision,
    /// The originating command.
    pub command_id: String,
    /// Immutable base archetype.
    pub source: usize,
    /// Staged in-memory archetype slot.
    pub slot: usize,
    /// Instance ID.
    pub placement: String,
    /// Replacement geometry and rooms.
    pub design: RegionalArchetype,
    /// File data in design order. Empty entries reuse the exact authored file.
    pub files: Vec<Vec<u8>>,
}

/// Callback scheduled at the same boundary as collision publication.
pub type Committed = Box<dyn FnOnce(&mut bevy::ecs::world::World) + Send + Sync>;

/// A single checked publication, including the last live occupancy check.
pub struct RegionalChange {
    /// Host correlation.
    pub command_id: String,
    /// Placement-local files bound to the same ticket as the packs.
    pub placements: Vec<BlockPlacement>,
    /// Called once after upload and collision preparation, before publication.
    pub authorize: Box<dyn FnOnce() -> Result<(), String> + Send + Sync>,
    /// Run with the committed collision resource before downstream systems.
    pub committed: Committed,
    /// Resolve a withdrawn host command even if its background task is still running.
    pub cancelled: Arc<dyn Fn() + Send + Sync>,
}

// Hold the receipt until the main world has cleared its preparation slot.
// An early worker error must not let a caller retry into a still busy slot.
pub(super) struct Preparing {
    task: bevy::tasks::Task<Result<Pending, String>>,
    cancelled: Option<Arc<dyn Fn() + Send + Sync>>,
}

pub(super) struct Pending {
    pub(super) index: Arc<RegionalIndex>,
    pub(super) source: RegionalSource,
    tickets: Vec<(TileKey, Option<u64>)>,
    change: Option<RegionalChange>,
    overlay: RegionalEdits,
    collision: super::spatial::Collision,
    dirty: Vec<TileKey>,
    #[cfg(feature = "render")]
    pub(super) same_models: HashSet<TileKey>,
    pub(super) tiles: HashMap<TileKey, RegionalTile>,
    pub(super) waiting: HashSet<TileKey>,
    pub(super) rooms_waiting: bool,
    pub(super) geometry_waiting: bool,
    pub(super) failure: Option<String>,
}

impl Pending {
    fn current(&self, open: &OpenWorld) -> bool {
        self.tickets
            .iter()
            .all(|(key, ticket)| open.stream.ticket(*key) == *ticket)
    }

    #[cfg(feature = "render")]
    pub(crate) fn record(&self, key: TileKey) -> Option<&RegionalTileRecord> {
        self.overlay.record(key)
    }
}

impl AshfoxRegionalState {
    /// Enable bounded edits of the displayed index. The generation changes on reopen.
    pub fn enable_edits(&mut self, tiles: usize, bytes: usize) -> Result<(), String> {
        let open = self.open.as_mut().ok_or("no open generation")?;
        if open.stream.edits.is_some() {
            return Err("edits already enabled".into());
        }
        open.edit_limits = (tiles, bytes, open.index.header.archetypes.len());
        open.stream.edits = Some(
            RegionalEdits::from_index(
                &open.base.world,
                open.serial,
                open.index.clone(),
                open.source.generation.clone(),
                tiles,
                bytes,
            )
            .map_err(|e| e.to_string())?,
        );
        Ok(())
    }

    pub(super) fn edits(&self) -> Option<&RegionalEdits> {
        self.open.as_ref()?.stream.edits.as_ref()
    }

    /// The revision shared by the query and render worlds.
    pub fn revision(&self) -> Option<&RegionalRevision> {
        Some(
            self.edits()
                .map_or(&self.open.as_ref()?.base, RegionalEdits::revision),
        )
    }

    /// Current metadata, including committed changes to the immutable base index.
    pub fn tile_record(&self, key: TileKey) -> Option<&RegionalTileRecord> {
        let open = self.open.as_ref()?;
        open.index
            .tiles
            .contains_key(&key)
            .then(|| open.stream.record(key))
    }

    /// Plan the next revision over the union of the affected columns.
    pub fn dependencies(&self, columns: &[[i32; 2]]) -> Result<Vec<String>, String> {
        self.edits()
            .ok_or("edits disabled")?
            .dependencies(columns)
            .map_err(|e| e.to_string())
    }

    /// GPU pool slots submitted for fenced retirement in this generation.
    #[cfg(feature = "render")]
    pub fn retired_slots(&self) -> u64 {
        self.open.as_ref().map_or(0, |o| o.picture.retired_slots)
    }

    /// Why the last background preparation failed, cleared by a new request.
    pub fn revision_error(&self) -> Option<&str> {
        self.open.as_ref()?.edit_error.as_deref()
    }

    /// Drop uncommitted work. A stale owner cannot withdraw a newer generation.
    pub fn cancel_revision(&mut self, expected: &RegionalRevision) -> bool {
        if self.revision() != Some(expected) {
            return false;
        }
        let Some(open) = self.open.as_mut() else {
            return false;
        };
        let cancelled = if let Some(job) = open.preparing.take() {
            job.cancelled
        } else if let Some(pending) = open.pending.take() {
            pending.change.map(|c| c.cancelled)
        } else {
            return false;
        };
        if let Some(cancel) = cancelled {
            cancel();
        }
        open.edit_error = Some("cancelled".into());
        true
    }

    /// Queue one bounded change. Poll revision or revision_error for completion.
    /// Only the committed revision is visible while the worker validates packs.
    pub fn stage_revision(
        &mut self,
        ticket: RegionalRevision,
        columns: &[[i32; 2]],
        records: Vec<RegionalTileRecord>,
        completed: Vec<RegionalCompletion>,
    ) -> Result<(), String> {
        self.stage_change(ticket, columns, records, completed, None)
    }

    /// Stage one atomic batch. The background job owns all replacement bytes.
    pub fn stage_change(
        &mut self,
        ticket: RegionalRevision,
        columns: &[[i32; 2]],
        records: Vec<RegionalTileRecord>,
        completed: Vec<RegionalCompletion>,
        mut change: Option<RegionalChange>,
    ) -> Result<(), String> {
        let open = self.open.as_mut().ok_or("no open generation")?;
        if open.pending.is_some() || open.preparing.is_some() {
            return Err("revision in flight".into());
        }
        let mut overlay = open
            .stream
            .edits
            .as_ref()
            .ok_or("edits disabled")?
            .snapshot();
        let mut index = open.index.clone();
        let mut source = open.source.clone();
        let active = source.active.clone();
        let tickets = records
            .iter()
            .map(|r| (r.key(), open.stream.ticket(r.key())))
            .collect();
        let limits = open.edit_limits;
        let draw = !open.stream.query_only;
        let columns = columns.to_vec();
        open.edit_error = None;
        let cancelled = change.as_ref().map(|c| c.cancelled.clone());
        let task = AsyncComputeTaskPool::get().spawn(async move {
            let transferred = completed.iter().map(|c| c.bytes.len()).sum::<usize>();
            if let Some(change) = &mut change {
                install(
                    change,
                    &ticket,
                    &mut index,
                    &mut source,
                    limits,
                    transferred,
                )?;
            }
            let ranges = overlay
                .stage(ticket, &columns, records, completed)
                .map_err(|e| e.to_string())?;
            if let Some(change) = &change {
                verify_placements(
                    &source,
                    &overlay,
                    &ranges,
                    &active,
                    &change.placements,
                    index.header.root_level,
                )
                .await?;
            }
            let names = &wanted_sections(draw);
            let header = &index.header;
            let mut dirty = Vec::new();
            #[cfg(feature = "render")]
            let mut same_models = HashSet::new();
            let tiles = AsyncComputeTaskPool::get()
                .scope(|scope| {
                    for range in ranges {
                        let before = overlay.tile(&range.key).unwrap();
                        let key = before.key();
                        let (record, bytes) = overlay.staged(key).unwrap();
                        let unchanged = |&name: &&str| {
                            range.before.get(name).map(|s| &s.sha256)
                                == range.after.get(name).map(|s| &s.sha256)
                        };
                        // Publish the verified overlay even when only sections
                        // outside this native consumer changed (e.g. a GI halo).
                        if before.closing == record.closing
                            && before.terrain_layers == record.terrain_layers
                            && before.placements == record.placements
                            && names.iter().all(unchanged)
                        {
                            continue;
                        }
                        dirty.push(key);
                        #[cfg(feature = "render")]
                        if unchanged(&"decoration")
                            && (change.is_some() || unchanged(&"placements"))
                        {
                            same_models.insert(key);
                        }
                        scope.spawn(async move {
                            let sections = RegionalSections::committed(record, bytes, names);
                            decode(header, record, sections, draw).map(|tile| (key, tile))
                        });
                    }
                })
                .into_iter()
                .collect::<Result<HashMap<_, _>, _>>()?;
            // The snapshot is private until both native consumers can commit it.
            overlay.publish();
            let geometry_waiting =
                draw && change.as_ref().is_some_and(|c| !c.placements.is_empty());
            Ok(Pending {
                geometry_waiting,
                index,
                source,
                tickets,
                change,
                collision: Default::default(),
                overlay,
                dirty,
                #[cfg(feature = "render")]
                same_models,
                tiles,
                waiting: HashSet::new(),
                rooms_waiting: false,
                failure: None,
            })
        });
        open.preparing = Some(Preparing { task, cancelled });
        Ok(())
    }
}

impl OpenWorld {
    pub(super) fn collect_revision(&mut self) {
        // Drain cancelled uploads and their notifications before admitting a
        // retry for the same generation and tile coordinates.
        #[cfg(feature = "render")]
        if self.picture.has_staging() {
            return;
        }

        let Some(result) = self
            .preparing
            .as_mut()
            .and_then(|t| block_on(poll_once(&mut t.task)))
        else {
            return;
        };
        self.preparing = None;
        let mut pending = match result {
            Ok(pending) => pending,
            Err(error) => {
                self.edit_error = Some(error);
                return;
            }
        };
        if !pending.current(self) {
            self.edit_error = Some("stale regional slot".into());
            return;
        }
        pending.tiles.retain(|key, _| self.tiles.contains_key(key));
        if !self.stream.fits(&pending.tiles) {
            self.edit_error = Some("resident budget exceeded or upload in progress".into());
            return;
        }
        if !self.stream.query_only {
            pending.waiting.extend(
                pending
                    .tiles
                    .keys()
                    .filter(|key| self.entities.contains_key(key))
                    .copied(),
            );
        }
        self.pending = Some(pending);
    }

    /// While the GPU prepares replacement pages, keep the previous cover intact.
    pub(super) fn publish(&mut self, at: bevy::math::DVec3) {
        let Some(mut pending) = self.pending.take() else {
            return;
        };
        if let Some(why) = pending.failure.take() {
            self.edit_error = Some(why);
            return;
        }
        if self.installed
            && let Err(why) = pending.collision.advance(
                self,
                at,
                None,
                Some(&pending.overlay),
                (&pending.index, &pending.source),
            )
        {
            self.edit_error = Some(why);
            return;
        }
        if pending.geometry_waiting
            || pending.rooms_waiting
            || !pending.waiting.is_empty()
            || self.installed && !pending.collision.ready
        {
            self.pending = Some(pending);
            return;
        }
        if !pending.current(self) || !self.stream.fits(&pending.tiles) {
            self.edit_error = Some("edit lost its reservation".into());
            return;
        }
        if let Some(change) = pending.change {
            if let Err(why) = (change.authorize)() {
                self.edit_error = Some(why);
                return;
            }
            self.committed = Some(change.committed);
        }
        self.index = pending.index;
        self.source = pending.source;
        for key in pending.dirty {
            self.reads.remove(&key);
            self.stream
                .replace(key, pending.tiles.get(&key).map(|t| t.bytes));
        }
        for (key, tile) in pending.tiles {
            self.tiles.insert(key, tile);
            if self.entities.contains_key(&key) {
                self.replaced.push(key);
            }
        }
        self.stream.edits = Some(pending.overlay);
        self.collision = pending.collision;
    }
}

fn install(
    change: &mut RegionalChange,
    ticket: &RegionalRevision,
    index: &mut Arc<RegionalIndex>,
    source: &mut RegionalSource,
    (_, bytes, base): (usize, usize, usize),
    transferred: usize,
) -> Result<(), String> {
    if change.placements.is_empty() {
        return Ok(());
    }
    let mut remaining = bytes.checked_sub(transferred).ok_or("oversized edit")?;
    let kinds = &mut Arc::make_mut(index).header.archetypes;
    let mut occupied: HashSet<_> = source.active.values().copied().collect();
    let mut seen = HashSet::new();
    for entry in &mut change.placements {
        let slot = entry.slot;
        let original = kinds.get(entry.source).ok_or("missing authored design")?;
        let live = super::quads::take(entry, original, ticket)?;
        let design = &entry.design;
        if entry.ticket != *ticket
            || entry.command_id != change.command_id
            || entry.source >= base
            || slot < base
            || slot > kinds.len()
            || entry.placement.is_empty()
            || !occupied.insert(slot)
            || !seen.insert(&entry.placement)
            || kinds[entry.source].id != design.id
            || kinds[entry.source].leaves != design.leaves
            || kinds[entry.source].pivot != design.pivot
            || !kinds[entry.source]
                .interior
                .as_ref()
                .zip(design.interior.as_ref())
                .is_some_and(|(a, b)| {
                    a.props == b.props
                        && a.origin == b.origin
                        && a.rooms.len() == b.rooms.len()
                        && a.rooms
                            .iter()
                            .zip(&b.rooms)
                            .all(|(r, s)| r.id == s.id && r.clear == s.clear && r.slab == s.slab)
                })
            || design.batch.is_some()
            || design.behaviour.is_some()
            || design.files.len() != entry.files.len()
        {
            return Err("invalid placement identity".into());
        }
        design
            .check_rooms_and_targets(kinds, true)
            .map_err(|e| e.to_string())?;
        if let Some(old) = source.active.insert(entry.placement.clone(), slot) {
            source.live.remove(&old);
            for file in &kinds[old].files {
                source.files.remove(&file.path);
            }
        }
        source.live.insert(slot, Arc::new(live));
        let mut roles = HashSet::from(["exterior.glb", "spatial.json"]);
        if design.interior.as_ref().is_some_and(|r| r.shell) {
            roles.insert("interior.glb");
        }
        for (file, data) in design.files.iter().zip(entry.files.drain(..)) {
            if !roles.remove(file.role.as_str()) {
                return Err("unexpected placement file".into());
            }
            if data.is_empty() && kinds[entry.source].files.contains(file) {
                continue;
            }
            if file.role != "spatial.json"
                || file.bytes != data.len() as u64
                || file.path != format!("edits/{}/{slot}/{}", ticket.revision, file.role)
            {
                return Err("invalid placement file".into());
            }
            verify_regional_bytes(&data, &file.sha256, &file.path).map_err(|e| e.to_string())?;
            if file.role == "spatial.json" {
                read_spatial(&data).map_err(|e| e.to_string())?;
            }
            source.files.insert(file.path.clone(), Arc::new(data));
        }
        if !roles.is_empty() {
            return Err("missing placement dependency".into());
        }
        if slot == kinds.len() {
            kinds.push(design.clone());
        } else {
            kinds[slot] = design.clone();
        }
    }
    if kinds.len() - base > source.active.len().saturating_mul(2) {
        return Err("too many edit slots".into());
    }
    for data in source.live.values() {
        remaining = remaining
            .checked_sub(data.bytes.len())
            .ok_or("oversized placement edit")?;
    }
    for data in source.files.values() {
        remaining = remaining
            .checked_sub(data.len())
            .ok_or("oversized placement edit")?;
    }
    Ok(())
}

async fn verify_placements(
    source: &RegionalSource,
    overlay: &RegionalEdits,
    ranges: &[ashfox_bevy_foundation::regional::RegionalDirty],
    active: &HashMap<String, usize>,
    edits: &[BlockPlacement],
    root_level: u32,
) -> Result<(), String> {
    use super::tile::read_list;
    use ashfox_bevy_foundation::regional::RegionalPlacement;
    let planned: HashMap<_, _> = edits.iter().map(|e| (e.placement.as_str(), e)).collect();
    let mut found = HashSet::new();
    let names = &["placements"];
    for range in ranges {
        let before = overlay.tile(&range.key).ok_or("missing original")?;
        let (record, bytes) = overlay.staged(before.key()).ok_or("missing replacement")?;
        if record.placements != before.placements {
            return Err("changed placement count".into());
        }
        if record.placements == 0 {
            continue;
        }
        let original = if let Some(bytes) = overlay.payload(&range.key) {
            RegionalSections::committed(before, bytes, names)
        } else {
            source.sections(before, names).await?
        };
        let old = read_list::<RegionalPlacement>(original.get("placements"))?;
        let next = RegionalSections::committed(record, bytes, names);
        let rows = read_list::<RegionalPlacement>(next.get("placements"))?;
        if rows.len() != old.len() || rows.len() != record.placements as usize {
            return Err("missing placement".into());
        }
        for (mut was, now) in old.into_iter().zip(rows) {
            if let Some(change) = planned.get(now.id.as_str()) {
                if was.archetype != active.get(&now.id).copied().unwrap_or(change.source) {
                    return Err("wrong placement source".into());
                }
                was.archetype = change.slot;
                found.insert((record.level, &change.placement));
            }
            if was != now {
                return Err("mismatched placement".into());
            }
        }
    }
    if found.len() != edits.len() * (root_level as usize + 1) {
        return Err("missing placement owner".into());
    }
    Ok(())
}
