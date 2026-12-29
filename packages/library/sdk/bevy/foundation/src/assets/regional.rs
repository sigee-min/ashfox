//! Owner of the load of a published regional world: its `current.json`, the index of the
//! generation that names and the scene file of that generation. Guarantees: the index is the
//! bytes whose digest is the generation and the scene the bytes the index names; anything else
//! fails the load with its reason.

use super::game::{AshfoxGameManifest, load_bound_pack};
use super::sha256::sha256_hex;
use super::{AshfoxManifestError, invalid, resolve_manifest_relative};
use crate::regional::{REGIONAL_INDEX_FILE, RegionalIndex, read_regional_index};
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::reflect::TypePath;
use serde::Deserialize;
use std::sync::Arc;
use std::task::Poll;

/// The small root of one published index.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionalDirectory {
    /// Immutable generation named by this root.
    pub generation: String,
    /// Physical splits of the logical index, in byte order.
    pub index_parts: Option<Vec<String>>,
    /// Size of each physical part except the last.
    pub part_bytes: Option<usize>,
    /// Contiguous, independently verified ranges of the JSONL stream.
    pub pages: Vec<IndexPage>,
}

/// One logical range. Catalog ordinals are half open, leaf bounds inclusive.
#[derive(Deserialize)]
pub struct IndexPage {
    /// Record family in this range.
    pub kind: String,
    /// First catalog ordinal, if this is a catalog page.
    pub first: Option<usize>,
    /// One past the last catalog ordinal.
    pub end: Option<usize>,
    /// Minimum x,z and maximum x,z for the authored leaves on this page.
    pub leaves: Option<[i32; 4]>,
    offset: usize,
    length: usize,
    sha256: String,
}

impl IndexPage {
    /// Logical bytes to seek, crossing physical parts if necessary.
    pub fn range(&self) -> std::ops::Range<usize> {
        self.offset..self.offset + self.length
    }
    /// Accept exactly this page from a range source or a coalesced read.
    pub fn verify<'a>(&self, bytes: &'a [u8]) -> Result<&'a str, AshfoxManifestError> {
        if bytes.len() != self.length {
            return Err(invalid("short regional page"));
        }
        verify_regional_bytes(bytes, &self.sha256, REGIONAL_INDEX_FILE)?;
        std::str::from_utf8(bytes).map_err(|e| invalid(e.to_string()))
    }
}

impl RegionalDirectory {
    async fn open(
        &self,
        current: &AssetPath<'_>,
        context: &LoadContext<'_>,
    ) -> Result<RegionalIndex, AshfoxManifestError> {
        // Coalesce adjacent pages of one physical file. Each part has its own
        // reader and all are polled concurrently, including on single-threaded hosts.
        let count = self.index_parts.as_ref().map_or(1, Vec::len);
        let mut reads = (0..count)
            .map(|i| {
                let mut child = context.begin_labeled_asset();
                Box::pin(async move {
                    let mut path = REGIONAL_INDEX_FILE.to_owned();
                    if self.index_parts.is_some() {
                        path.push_str(&format!(".part-{i:03}.bin"));
                    }
                    let at = regional_file_path(current, &self.generation, &path)?;
                    let bytes = child
                        .read_asset_bytes(at.clone())
                        .await
                        .map_err(|e| invalid(format!("{at}: {e}")))?;
                    if let Some(parts) = &self.index_parts {
                        verify_regional_bytes(&bytes, &parts[i], &path)?;
                    }
                    Ok::<_, AshfoxManifestError>(bytes)
                })
            })
            .collect::<Vec<_>>();
        let mut parts = vec![None; count];
        std::future::poll_fn(|cx| {
            let mut waiting = false;
            for (read, part) in reads.iter_mut().zip(&mut parts) {
                if part.is_none() {
                    match read.as_mut().poll(cx) {
                        Poll::Ready(bytes) => *part = Some(bytes?),
                        Poll::Pending => waiting = true,
                    }
                }
            }
            if waiting {
                Poll::Pending
            } else {
                Poll::Ready(Ok::<_, AshfoxManifestError>(()))
            }
        })
        .await?;
        let mut chunks = parts.into_iter().flatten();
        let mut bytes = chunks
            .next()
            .ok_or_else(|| invalid("empty regional index"))?;
        for chunk in chunks {
            bytes.extend(chunk);
        }
        verify_regional_bytes(
            &bytes,
            &format!("sha256:{}", self.generation),
            REGIONAL_INDEX_FILE,
        )?;
        for page in &self.pages {
            page.verify(
                bytes
                    .get(page.range())
                    .ok_or_else(|| invalid("short regional index"))?,
            )?;
        }
        if self.pages.last().map(|p| p.range().end) != Some(bytes.len()) {
            return Err(invalid("incomplete regional index"));
        }
        let text = std::str::from_utf8(&bytes).map_err(|e| invalid(e.to_string()))?;
        read_regional_index(text).map_err(|e| invalid(e.to_string()))
    }
}

/// One published generation of a regional world, loaded by the path of its `current.json`.
#[derive(Asset, TypePath, Debug)]
pub struct AshfoxRegionalGeneration {
    /// Published scene identity used by edits and saves independently of the host asset key.
    pub world: String,
    /// The digest of the index, which names the generation.
    pub name: String,
    /// Digest of the `current.json` that named it.
    pub current_sha256: String,
    /// Pack delivered by this generation, with paths rooted beside its manifest.
    pub pack: Option<(
        bevy::asset::Handle<AshfoxGameManifest>,
        super::game::PackBlocks,
    )>,
    /// The index of the generation.
    pub index: Arc<RegionalIndex>,
    /// The scene file of the generation.
    pub scene: Arc<[u8]>,
}

/// The asset path of a file of a generation of the world published at `current`.
pub fn regional_file_path(
    current: &AssetPath<'_>,
    generation: &str,
    path: &str,
) -> Result<AssetPath<'static>, AshfoxManifestError> {
    resolve_manifest_relative(current, &format!("generations/{generation}/{path}"))
}

/// Fails unless `bytes` are those a `sha256:` reference of an index names.
pub fn verify_regional_bytes(
    bytes: &[u8],
    sha256: &str,
    label: &str,
) -> Result<(), AshfoxManifestError> {
    if sha256.strip_prefix("sha256:") == Some(sha256_hex(bytes).as_str()) {
        Ok(())
    } else {
        Err(invalid(format!(
            "{label} is not the bytes that its index names"
        )))
    }
}

/// Loads [`AshfoxRegionalGeneration`] from a `current.json`.
#[derive(Default, TypePath)]
pub struct AshfoxRegionalGenerationLoader;

impl AshfoxRegionalGenerationLoader {
    /// Open the range directory before requesting any root, model or tile.
    pub fn open_index(pointer: &[u8]) -> Result<RegionalDirectory, AshfoxManifestError> {
        let named: RegionalDirectory = serde_json::from_slice(pointer)?;
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        if named.generation.len() != 64 || !named.generation.bytes().all(hex) {
            return Err(invalid("current.json names no generation"));
        }
        let mut start = 0;
        for page in &named.pages {
            if page.offset != start || page.length == 0 {
                return Err(invalid("invalid regional page"));
            }
            start = start
                .checked_add(page.length)
                .ok_or_else(|| invalid("regional page overflow"))?;
        }
        let valid = match (&named.index_parts, named.part_bytes) {
            (None, None) => true,
            (Some(parts), Some(size)) if size > 0 => {
                parts.len() > 1 && parts.len() == start.div_ceil(size)
            }
            _ => false,
        };
        if !valid || named.pages.first().is_none_or(|p| p.kind != "metadata") {
            return Err(invalid("invalid regional index directory"));
        }
        Ok(named)
    }
}

impl AssetLoader for AshfoxRegionalGenerationLoader {
    type Asset = AshfoxRegionalGeneration;
    type Settings = ();
    type Error = AshfoxManifestError;

    async fn load(
        &self,
        reader: &mut dyn Reader,
        _settings: &Self::Settings,
        load_context: &mut LoadContext<'_>,
    ) -> Result<Self::Asset, Self::Error> {
        let mut pointer = Vec::new();
        reader.read_to_end(&mut pointer).await?;
        let current = load_context.path().clone_owned();
        let named = Self::open_index(&pointer)?;
        let name = &named.generation;
        let index = named.open(&current, load_context).await?;
        let file = &index.header.scene;
        let at = regional_file_path(&current, name, &file.path)?;
        let scene = load_context
            .read_asset_bytes(at.clone())
            .await
            .map_err(|e| invalid(format!("{at}: {e}")))?;
        verify_regional_bytes(&scene, &file.sha256, &file.path)?;
        #[derive(Deserialize)]
        struct Scene {
            id: String,
        }
        let Scene { id: world } = serde_json::from_slice(&scene)?;
        super::check_non_empty(&world, "regional world")?;
        let mut manifests = index
            .header
            .archetypes
            .iter()
            .flat_map(|a| &a.files)
            .filter(|f| f.role == "game-assets/manifest.json");
        let pack = if let Some(file) = manifests.next() {
            if manifests.next().is_some() || file.path != file.role {
                return Err(invalid("ambiguous regional game manifest"));
            }
            let at = regional_file_path(&current, name, &file.path)?;
            let bytes = load_context
                .read_asset_bytes(at.clone())
                .await
                .map_err(|e| invalid(format!("{at}: {e}")))?;
            verify_regional_bytes(&bytes, &file.sha256, &file.path)?;
            if bytes.len() as u64 != file.bytes {
                return Err(invalid("game manifest length"));
            }
            let pack = load_bound_pack(&bytes, &at, load_context).await?;
            let files = index
                .header
                .archetypes
                .iter()
                .flat_map(|a| &a.files)
                .map(|file| (file.path.as_str(), file))
                .collect::<std::collections::HashMap<_, _>>();
            for record in pack.assets.iter().flat_map(|entry| entry.files()) {
                let path = format!("game-assets/{}", record.path);
                if files.get(path.as_str()).is_none_or(|file| {
                    file.bytes != record.byte_length
                        || file.sha256.strip_prefix("sha256:") != Some(&record.sha256)
                }) {
                    return Err(invalid(format!("invalid regional game file {path}")));
                }
            }
            let blocks = pack.blocks.clone();
            Some((load_context.add_labeled_asset("blocks", pack), blocks))
        } else {
            None
        };
        Ok(AshfoxRegionalGeneration {
            world,
            pack,
            name: name.to_owned(),
            current_sha256: sha256_hex(&pointer),
            index: Arc::new(index),
            scene: scene.into(),
        })
    }

    fn extensions(&self) -> &[&str] {
        &[]
    }
}
