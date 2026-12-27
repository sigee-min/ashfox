//! A swap is private until all replacement slots can become visible together.
use super::{
    plugin::AshfoxRegionalState,
    source::RegionalSections,
    tile::RegionalTile,
    world::{OpenWorld, decode, wanted_sections},
};
use ashfox_bevy_foundation::regional::{
    RegionalCompletion, RegionalEdits, RegionalRevision, RegionalTileRecord, TileKey,
};
use bevy::tasks::{AsyncComputeTaskPool, block_on, poll_once};
use std::collections::{HashMap, HashSet};

pub(super) struct Pending {
    overlay: RegionalEdits,
    collision: super::spatial::Collision,
    dirty: Vec<TileKey>,
    #[cfg(feature = "render")]
    pub(super) same_models: HashSet<TileKey>,
    pub(super) tiles: HashMap<TileKey, RegionalTile>,
    pub(super) waiting: HashSet<TileKey>,
}

impl Pending {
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

    /// Why the last background preparation failed, cleared by a new request.
    pub fn revision_error(&self) -> Option<&str> {
        self.open.as_ref()?.edit_error.as_deref()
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
        let index = open.index.clone();
        let draw = !open.stream.query_only;
        let columns = columns.to_vec();
        open.edit_error = None;
        open.preparing = Some(AsyncComputeTaskPool::get().spawn(async move {
            let ranges = overlay
                .stage(ticket, &columns, records, completed)
                .map_err(|e| e.to_string())?;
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
                        if before == record {
                            continue;
                        }
                        dirty.push(key);
                        #[cfg(feature = "render")]
                        if ["placements", "decoration"].iter().all(|&name| {
                            range.before.get(name).map(|s| &s.sha256)
                                == range.after.get(name).map(|s| &s.sha256)
                        }) {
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
            Ok(Pending {
                collision: Default::default(),
                overlay,
                dirty,
                #[cfg(feature = "render")]
                same_models,
                tiles,
                waiting: HashSet::new(),
            })
        }));
        Ok(())
    }
}

impl OpenWorld {
    pub(super) fn collect_revision(&mut self) {
        let Some(result) = self.preparing.as_mut().and_then(|t| block_on(poll_once(t))) else {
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
        if self.installed
            && let Err(why) = pending
                .collision
                .advance(self, at, None, Some(&pending.overlay))
        {
            self.edit_error = Some(why);
            return;
        }
        if !pending.waiting.is_empty() || self.installed && !pending.collision.ready {
            self.pending = Some(pending);
            return;
        }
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
