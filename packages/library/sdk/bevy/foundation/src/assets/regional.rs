//! Owner of the load of a published regional world: its `current.json`, the index of the
//! generation that names and the scene file of that generation. Guarantees: the index is the
//! bytes whose digest is the generation and the scene the bytes the index names; anything else
//! fails the load with its reason.

use super::game::{AshfoxGameManifest, parse_game_manifest};
use super::sha256_hex;
use super::{AshfoxManifestError, invalid, resolve_manifest_relative};
use crate::regional::{REGIONAL_INDEX_FILE, RegionalIndex};
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::reflect::TypePath;

use std::sync::Arc;
use std::task::Poll;

use ashfox_spatial::{RegionalDirectory, RegionalError, verify_regional_bytes};
async fn read(
    current: &AssetPath<'_>,
    generation: &str,
    path: &str,
    context: &mut LoadContext<'_>,
) -> Result<(AssetPath<'static>, Vec<u8>), RegionalError> {
    let at = regional_file_path(current, generation, path)
        .map_err(|e| RegionalError::Invalid(e.to_string()))?;
    let bytes = context
        .read_asset_bytes(at.clone())
        .await
        .map_err(|e| RegionalError::Unavailable(format!("{at}: {e}")))?;
    Ok((at, bytes))
}
async fn open(
    named: &RegionalDirectory,
    current: &AssetPath<'_>,
    context: &LoadContext<'_>,
) -> Result<RegionalIndex, AshfoxManifestError> {
    // Coalesce adjacent pages of one physical file. Each part has its own
    // reader and all are polled concurrently, including on single-threaded hosts.
    let count = named.index_parts.as_ref().map_or(1, Vec::len);
    let mut reads = (0..count)
        .map(|i| {
            let mut child = context.begin_labeled_asset();
            Box::pin(async move {
                let mut path = REGIONAL_INDEX_FILE.to_owned();
                if named.index_parts.is_some() {
                    path.push_str(&format!(".part-{i:03}.bin"));
                }
                let at = regional_file_path(current, &named.generation, &path)?;
                let bytes = child
                    .read_asset_bytes(at.clone())
                    .await
                    .map_err(|e| invalid(format!("{at}: {e}")))?;
                if let Some(parts) = &named.index_parts {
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
    Ok(named.decode(&bytes)?)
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

/// Loads [`AshfoxRegionalGeneration`] from a `current.json`.
#[derive(Default, TypePath)]
pub struct AshfoxRegionalGenerationLoader;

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
        let named = RegionalDirectory::open_index(&pointer)?;
        let name = &named.generation;
        let index = open(&named, &current, load_context).await?;
        let file = &index.header.scene;
        let at = regional_file_path(&current, name, &file.path)?;
        let scene = load_context
            .read_asset_bytes(at.clone())
            .await
            .map_err(|e| invalid(format!("{at}: {e}")))?;
        verify_regional_bytes(&scene, &file.sha256, &file.path)?;
        let world = ashfox_spatial::scene_id(&scene)?;
        let manifest = match index.header.game_manifest()? {
            Some(file) => Some(read(&current, name, &file.path, load_context).await?),
            None => None,
        };
        let blocks = index
            .header
            .read_blocks(|file| {
                let context = load_context.begin_labeled_asset();
                let (current, manifest) = (&current, &manifest);
                async move {
                    match manifest {
                        Some((_, bytes)) if file.role == "game-assets/manifest.json" => {
                            Ok(bytes.clone())
                        }
                        _ => Ok(read(current, name, &file.path, &mut { context }).await?.1),
                    }
                }
            })
            .await?;
        let pack = if let Some((at, bytes)) = manifest {
            let mut pack = parse_game_manifest(&bytes, &at)?;
            pack.set_blocks(blocks.clone());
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
}
