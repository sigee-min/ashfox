//! Owner of the load of a published regional world: its `current.json`, the index of the
//! generation that names and the scene file of that generation. Guarantees: the index is the
//! bytes whose digest is the generation and the scene the bytes the index names; anything else
//! fails the load with its reason.

use super::{AshfoxManifestError, invalid, resolve_manifest_relative};
use crate::delivery::sha256_hex;
use crate::regional::{REGIONAL_INDEX_FILE, RegionalIndex, read_regional_index};
use bevy::asset::io::Reader;
use bevy::asset::{Asset, AssetLoader, AssetPath, LoadContext};
use bevy::reflect::TypePath;
use std::sync::Arc;

/// One published generation of a regional world, loaded by the path of its `current.json`.
#[derive(Asset, TypePath, Debug)]
pub struct AshfoxRegionalGeneration {
    /// The digest of the index, which names the generation.
    pub name: String,
    /// Digest of the `current.json` that named it.
    pub current_sha256: String,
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
        let named: serde_json::Value = serde_json::from_slice(&pointer)?;
        let name = named["generation"].as_str().unwrap_or_default();
        let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
        if name.len() != 64 || !name.bytes().all(hex) {
            return Err(invalid(format!("{current} names no generation")));
        }
        let mut read = async |path: &str| {
            let at = regional_file_path(&current, name, path)?;
            let read = load_context.read_asset_bytes(at.clone()).await;
            read.map_err(|e| invalid(format!("{at}: {e}")))
        };
        let bytes = read(REGIONAL_INDEX_FILE).await?;
        verify_regional_bytes(&bytes, &format!("sha256:{name}"), REGIONAL_INDEX_FILE)?;
        let text = std::str::from_utf8(&bytes).map_err(|e| invalid(e.to_string()))?;
        let index = read_regional_index(text).map_err(|e| invalid(e.to_string()))?;
        let file = &index.header.scene;
        let scene = read(&file.path).await?;
        verify_regional_bytes(&scene, &file.sha256, &file.path)?;
        Ok(AshfoxRegionalGeneration {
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
