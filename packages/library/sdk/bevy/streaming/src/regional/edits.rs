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
use std::collections::{HashMap, HashSet};

pub(super) struct Pending {
    dirty: Vec<TileKey>,
    pub(super) tiles: HashMap<TileKey, RegionalTile>,
    pub(super) waiting: HashSet<TileKey>,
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
                &open.world,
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
        Some(self.edits()?.revision())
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

    /// Admit one complete change. Until the frame that publishes it, queries,
    /// coverage, and the displayed slots all refer to the previous revision.
    pub fn stage_revision(
        &mut self,
        ticket: RegionalRevision,
        columns: &[[i32; 2]],
        records: Vec<RegionalTileRecord>,
        completed: Vec<RegionalCompletion>,
    ) -> Result<(), String> {
        let open = self.open.as_mut().ok_or("no open generation")?;
        let edits = open.stream.edits.as_mut().ok_or("edits disabled")?;
        let ranges = edits
            .stage(ticket, columns, records, completed)
            .map_err(|e| e.to_string())?;
        let result = open.prepare_revision(ranges);
        if result.is_err() {
            open.stream.edits.as_mut().unwrap().discard();
        }
        result
    }
}

impl OpenWorld {
    fn prepare_revision(
        &mut self,
        ranges: Vec<ashfox_bevy_foundation::regional::RegionalDirty>,
    ) -> Result<(), String> {
        let edits = self.stream.edits.as_ref().unwrap();
        let draw = !self.stream.query_only;
        let names = wanted_sections(draw);
        let mut tiles = HashMap::new();
        let mut dirty = Vec::new();
        for range in ranges {
            let before = edits.tile(&range.key).unwrap();
            let key = before.key();
            let (record, bytes) = edits.staged(key).unwrap();
            if before == record {
                continue;
            }
            dirty.push(key);
            let sections = RegionalSections::committed(record, bytes, &names);
            let tile = decode(&self.index.header, record, sections, draw)?;
            if self.tiles.contains_key(&key) {
                tiles.insert(key, tile);
            }
        }
        if !self.stream.fits(&tiles) {
            return Err("resident budget exceeded or upload in progress".into());
        }
        let waiting = tiles
            .keys()
            .copied()
            .filter(|k| draw && self.entities.contains_key(k))
            .collect();
        self.pending = Some(Pending {
            dirty,
            tiles,
            waiting,
        });
        Ok(())
    }

    /// While the GPU prepares replacement pages, keep the previous cover intact.
    pub(super) fn publish(&mut self) {
        let Some(pending) = self.pending.take() else {
            return;
        };
        if !pending.waiting.is_empty() {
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
        self.stream.edits.as_mut().unwrap().publish();
    }
}
