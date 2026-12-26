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

pub(super) struct Edits {
    pub(super) overlay: RegionalEdits,
    published: RegionalRevision,
    limit: usize,
}

pub(super) struct Pending {
    dirty: Vec<TileKey>,
    pub(super) tiles: HashMap<TileKey, RegionalTile>,
    pub(super) waiting: HashSet<TileKey>,
}

impl AshfoxRegionalState {
    /// Enable bounded edits of the displayed index. The generation changes on reopen.
    pub fn enable_edits(&mut self, index: &str, tiles: usize, bytes: usize) -> Result<(), String> {
        let open = self.open.as_mut().ok_or("no open generation")?;
        if open.edits.is_some() {
            return Err("edits already enabled".into());
        }
        let overlay = RegionalEdits::open(&open.world, open.serial, index, tiles, bytes)
            .map_err(|e| e.to_string())?;
        let published = overlay.revision().clone();
        if published.base_digest != open.source.generation {
            return Err("different base generation".into());
        }
        open.edits = Some(Edits {
            overlay,
            published,
            limit: bytes,
        });
        Ok(())
    }

    /// The revision shared by the query and render worlds.
    pub fn revision(&self) -> Option<&RegionalRevision> {
        Some(&self.open.as_ref()?.edits.as_ref()?.published)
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
        let open = self.open.as_ref().ok_or("no open generation")?;
        let edits = open.edits.as_ref().ok_or("edits disabled")?;
        edits
            .overlay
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
        let edits = open.edits.as_mut().ok_or("edits disabled")?;
        if open.pending.is_some() {
            return Err("revision in flight".into());
        }
        let mut remaining = edits.limit;
        let mut packs = HashMap::new();
        for result in &completed {
            remaining = remaining
                .checked_sub(result.bytes.len())
                .ok_or("oversized completion")?;
            packs.insert(&result.key, &result.bytes);
        }
        let draw = !open.stream.query_only;
        let mut tiles = HashMap::new();
        let mut changed = HashSet::new();
        for record in &records {
            let key = record.key();
            let id = key.chunk_key(&ticket.world);
            let before = edits.overlay.tile(&id).ok_or("unknown chunk")?;
            if before == record {
                continue;
            }
            changed.insert(key);
            let bytes = packs.get(&id).ok_or("missing completion")?;
            let sections = RegionalSections::read(record, &wanted_sections(draw), bytes.to_vec())?;
            let tile = decode(&open.index.header, record, sections, draw)?;
            if open.tiles.contains_key(&key) {
                tiles.insert(key, tile);
            }
        }
        if !open.stream.fits(&tiles) {
            return Err("resident budget exceeded or upload in progress".into());
        }
        let ranges = edits
            .overlay
            .swap(ticket, columns, records, completed)
            .map_err(|e| e.to_string())?;
        let dirty = ranges
            .into_iter()
            .filter_map(|range| {
                let key = edits.overlay.tile(&range.key)?.key();
                changed.contains(&key).then_some(key)
            })
            .collect();
        let waiting = tiles
            .keys()
            .copied()
            .filter(|k| draw && open.entities.contains_key(k))
            .collect();
        open.pending = Some(Pending {
            dirty,
            tiles,
            waiting,
        });
        Ok(())
    }
}

impl OpenWorld {
    /// While the GPU prepares replacement pages, keep the previous cover intact.
    pub(super) fn publish(&mut self) {
        let Some(pending) = self.pending.take() else {
            return;
        };
        let edits = self.edits.as_mut().unwrap();
        if !pending.waiting.is_empty() {
            self.pending = Some(pending);
            return;
        }
        for key in pending.dirty {
            let record = edits.overlay.tile(&key.chunk_key(&self.world)).unwrap();
            self.reads.remove(&key);
            self.stream
                .replace(record, pending.tiles.get(&key).map(|t| t.bytes));
        }
        for (key, tile) in pending.tiles {
            self.tiles.insert(key, tile);
            if self.entities.contains_key(&key) {
                self.replaced.push(key);
            }
        }
        edits.published = edits.overlay.revision().clone();
    }
}
