//! Reads a published regional world through a Bevy asset source.
//!
//! Every byte handed out matched its digest: every whole file and every section of a tile pack.
//! A missing, short or changed file is an error.

use ashfox_bevy_foundation::regional::{RegionalFileRef, RegionalTileRecord};
use ashfox_bevy_foundation::{regional_file_path, verify_regional_bytes};
use bevy::asset::{AssetPath, AssetServer, AsyncReadExt};
use std::collections::BTreeMap;
use std::ops::Range;

/// The wanted sections of one tile.
pub(crate) struct RegionalSections {
    bytes: Vec<u8>,
    ranges: BTreeMap<String, Range<usize>>,
}

impl RegionalSections {
    /// Snapshot only the requested ranges of a pack verified by RegionalEdits::swap.
    pub(crate) fn committed(tile: &RegionalTileRecord, pack: &[u8], names: &[&str]) -> Self {
        let mut bytes = Vec::new();
        let mut ranges = BTreeMap::new();
        for &name in names {
            if let Some(range) = tile.sections.get(name) {
                let start = bytes.len();
                bytes.extend_from_slice(
                    &pack[range.offset as usize..(range.offset + range.length) as usize],
                );
                ranges.insert(name.to_owned(), start..bytes.len());
            }
        }
        Self { bytes, ranges }
    }
    pub(crate) fn read(
        tile: &RegionalTileRecord,
        names: &[&str],
        bytes: Vec<u8>,
    ) -> Result<Self, String> {
        let mut ranges = BTreeMap::new();
        for name in names {
            let Some(range) = tile.sections.get(*name) else {
                continue;
            };
            let start = range.offset as usize;
            let span = start
                ..start
                    .checked_add(range.length as usize)
                    .ok_or("invalid pack range")?;
            let section = bytes.get(span.clone()).ok_or("section past its read")?;
            verify_regional_bytes(
                section,
                &range.sha256,
                &format!("{} {name}", tile.pack.path),
            )
            .map_err(|e| e.to_string())?;
            ranges.insert((*name).to_owned(), span);
        }
        Ok(RegionalSections { bytes, ranges })
    }

    pub(crate) fn get(&self, name: &str) -> Option<&[u8]> {
        self.bytes.get(self.ranges.get(name)?.clone())
    }
}

/// Bytes from the start of its pack that reading `names` of a tile takes.
pub(crate) fn prefix_bytes(tile: &RegionalTileRecord, names: &[&str]) -> u64 {
    let held = names.iter().filter_map(|name| tile.sections.get(*name));
    held.map(|r| r.offset + r.length).max().unwrap_or(0)
}

/// One generation of a world.
#[derive(Clone)]
pub(crate) struct RegionalSource {
    server: AssetServer,
    current: AssetPath<'static>,
    pub(crate) generation: String,
}

impl RegionalSource {
    pub(crate) fn new(
        server: AssetServer,
        current: AssetPath<'static>,
        generation: String,
    ) -> Self {
        Self {
            server,
            current,
            generation,
        }
    }

    /// Whether this is that generation of the world at `current`.
    pub(crate) fn is(&self, current: &AssetPath<'_>, generation: &str) -> bool {
        self.current == *current && self.generation == generation
    }

    /// The asset path of a file of the generation.
    pub(crate) fn path(&self, path: &str) -> Result<AssetPath<'static>, String> {
        regional_file_path(&self.current, &self.generation, path).map_err(|e| e.to_string())
    }

    /// The whole file, or its first `limit` bytes.
    async fn read(&self, path: &AssetPath<'_>, limit: Option<u64>) -> Result<Vec<u8>, String> {
        let fail = |e: &dyn std::fmt::Display| format!("{path}: {e}");
        let source = self
            .server
            .get_source(path.source())
            .map_err(|e| fail(&e))?;
        let mut reader = source
            .reader()
            .read(path.path())
            .await
            .map_err(|e| fail(&e))?;
        let mut bytes = Vec::new();
        match limit {
            Some(limit) => {
                bytes.resize(usize::try_from(limit).map_err(|e| fail(&e))?, 0);
                reader.read_exact(&mut bytes).await.map_err(|e| fail(&e))?;
            }
            None => {
                reader.read_to_end(&mut bytes).await.map_err(|e| fail(&e))?;
            }
        }
        Ok(bytes)
    }

    /// Those of the named sections that the tile holds, from one read of the front of its pack.
    pub(crate) async fn sections(
        &self,
        tile: &RegionalTileRecord,
        names: &[&str],
    ) -> Result<RegionalSections, String> {
        let path = self.path(&tile.pack.path)?;
        let bytes = self.read(&path, Some(prefix_bytes(tile, names))).await?;
        RegionalSections::read(tile, names, bytes)
    }

    /// A whole file of the generation, verified.
    pub(crate) async fn file(&self, file: &RegionalFileRef) -> Result<Vec<u8>, String> {
        let bytes = self.read(&self.path(&file.path)?, None).await?;
        verify_regional_bytes(&bytes, &file.sha256, &file.path).map_err(|e| e.to_string())?;
        Ok(bytes)
    }
}
