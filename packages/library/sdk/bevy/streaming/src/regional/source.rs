//! Reads a published regional world through a Bevy asset source.
//!
//! Every byte handed out matched its digest: the index, whose digest names the generation, every
//! whole file and every section of a tile pack. A missing, short or changed file is an error.

use ashfox_bevy_foundation::delivery::sha256_hex;
use ashfox_bevy_foundation::regional::{
    REGIONAL_INDEX_FILE, RegionalFileRef, RegionalIndex, RegionalTileRecord, read_regional_index,
};
use ashfox_bevy_foundation::resolve_manifest_relative;
use bevy::asset::{AssetPath, AssetServer, AsyncReadExt};
use std::collections::BTreeMap;
use std::ops::Range;

fn verified(bytes: &[u8], sha256: &str, label: &str) -> Result<(), String> {
    if sha256.strip_prefix("sha256:") == Some(sha256_hex(bytes).as_str()) {
        Ok(())
    } else {
        Err(format!("{label} is not the bytes that its index names"))
    }
}

/// The wanted sections of one tile.
pub(crate) struct RegionalSections {
    bytes: Vec<u8>,
    ranges: BTreeMap<String, Range<usize>>,
}

impl RegionalSections {
    pub(crate) fn get(&self, name: &str) -> Option<&[u8]> {
        self.bytes.get(self.ranges.get(name)?.clone())
    }
}

/// Bytes from the start of its pack that reading `names` of a tile takes.
pub(crate) fn prefix_bytes(tile: &RegionalTileRecord, names: &[&str]) -> u64 {
    let held = names.iter().filter_map(|name| tile.sections.get(*name));
    held.map(|r| r.offset + r.length).max().unwrap_or(0)
}

/// What opening a world brings in: its source, its index and its scene file.
pub(crate) struct Opened {
    pub(crate) source: RegionalSource,
    pub(crate) index: RegionalIndex,
    pub(crate) scene: Vec<u8>,
}

/// One generation of a world.
#[derive(Clone)]
pub(crate) struct RegionalSource {
    server: AssetServer,
    current: AssetPath<'static>,
    pub(crate) generation: String,
}

impl RegionalSource {
    /// Reads `current.json`, then the index and the scene of the generation it names.
    pub(crate) async fn open(
        server: AssetServer,
        current: AssetPath<'static>,
    ) -> Result<Opened, String> {
        let mut source = Self {
            server,
            current: current.clone(),
            generation: String::new(),
        };
        let pointer = source.read(&current, None).await?;
        let pointer: serde_json::Value =
            serde_json::from_slice(&pointer).map_err(|e| format!("{current}: {e}"))?;
        let generation = pointer["generation"].as_str().unwrap_or_default();
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        if generation.len() != 64 || !generation.bytes().all(hex) {
            return Err(format!("{current} names no generation"));
        }
        source.generation = generation.to_owned();
        let at = source.path(REGIONAL_INDEX_FILE)?;
        let bytes = source.read(&at, None).await?;
        let digest = format!("sha256:{}", source.generation);
        verified(&bytes, &digest, REGIONAL_INDEX_FILE)?;
        let text = String::from_utf8(bytes).map_err(|e| format!("{at}: {e}"))?;
        let index = read_regional_index(&text).map_err(|e| e.to_string())?;
        let scene = source.file(&index.header.scene).await?;
        Ok(Opened {
            source,
            index,
            scene,
        })
    }

    /// The asset path of a file of the generation.
    pub(crate) fn path(&self, path: &str) -> Result<AssetPath<'static>, String> {
        let relative = format!("generations/{}/{path}", self.generation);
        resolve_manifest_relative(&self.current, &relative).map_err(|e| e.to_string())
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
        let mut ranges = BTreeMap::new();
        for name in names {
            let Some(range) = tile.sections.get(*name) else {
                continue;
            };
            let start = range.offset as usize;
            let span = start..start + range.length as usize;
            let section = bytes.get(span.clone()).ok_or("section past its read")?;
            verified(section, &range.sha256, &format!("{path} {name}"))?;
            ranges.insert((*name).to_owned(), span);
        }
        Ok(RegionalSections { bytes, ranges })
    }

    /// A whole file of the generation, verified.
    pub(crate) async fn file(&self, file: &RegionalFileRef) -> Result<Vec<u8>, String> {
        let bytes = self.read(&self.path(&file.path)?, None).await?;
        verified(&bytes, &file.sha256, &file.path)?;
        Ok(bytes)
    }
}
