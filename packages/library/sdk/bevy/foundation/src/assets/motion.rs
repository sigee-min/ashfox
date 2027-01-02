//! Mesh-free motion assets. Bevy owns the request, cancellation and last-handle release.
use super::game::{
    GameAssetEntry, GameFileRecord, GameModelClip, parse_game_manifest, valid_digest,
};
use super::{AshfoxManifestError, invalid, resolve_manifest_relative, sha256_hex};
use crate::AssetKey;
use async_lock::Semaphore;
use bevy::asset::{Asset, AssetLoader, AssetPath, AsyncReadExt, LoadContext, io::Reader};
use bevy::reflect::TypePath;
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

/// Loads that may read and decode at once; later ones wait their turn.
const DECODING: usize = 6;
/// Bytes the kept sets of one asset server may hold: six of the largest legal set,
/// each its file plus its expanded samples.
const RESIDENT_BYTES: usize = 6 * (512 * 1024 + 2 * 1024 * 1024);

/// Independently addressable clip set and its lazy dependencies.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GameMotionSet {
    /// Source set identifier.
    pub id: String,
    /// Compatible pack appearances.
    pub models: Vec<String>,
    /// Selected actions.
    pub clips: Vec<GameModelClip>,
    /// Cued sound IDs.
    pub sounds: Vec<String>,
    /// Cued effect IDs.
    pub effects: Vec<String>,
    /// Mesh-free GLB, relative to the manifest.
    pub file: GameFileRecord,
}
pub(super) fn validate<'a>(
    sets: &[GameMotionSet],
    assets: &[GameAssetEntry],
    owner: &AssetPath<'_>,
    owned: impl Iterator<Item = &'a GameFileRecord>,
) -> Result<(), AshfoxManifestError> {
    if sets.is_empty() {
        return Err(invalid("empty motion table"));
    }
    let by_id: HashMap<_, _> = assets.iter().map(|a| (a.id().as_str(), a)).collect();
    let mut paths: HashSet<_> = owned.map(|f| f.path.to_lowercase()).collect();
    for m in sets {
        let file = &m.file;
        let mut clip_names = HashSet::new();
        if !m.id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || m.id.len() > 64
            || !m
                .id
                .bytes()
                .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
            || file.path != format!("motions/{}.glb", m.id)
            || !paths.insert(file.path.clone())
            || !(1..=512 * 1024).contains(&file.byte_length)
            || !valid_digest(&file.sha256)
            || m.models.is_empty()
            || m.clips.is_empty()
            || !m
                .clips
                .iter()
                .all(|c| c.valid() && clip_names.insert(&c.name))
        {
            return Err(invalid("invalid motion record"));
        }
        resolve_manifest_relative(owner, &file.path)?;
        for ids in [&m.models, &m.sounds, &m.effects] {
            if ids.iter().collect::<HashSet<_>>().len() != ids.len() {
                return Err(invalid("duplicate motion dependency"));
            }
        }
        if m.models
            .iter()
            .any(|id| !matches!(by_id.get(id.as_str()), Some(GameAssetEntry::Model { .. })))
            || m.sounds
                .iter()
                .any(|id| !matches!(by_id.get(id.as_str()), Some(GameAssetEntry::Sound { .. })))
            || m.effects
                .iter()
                .any(|id| !matches!(by_id.get(id.as_str()), Some(GameAssetEntry::Vfx { .. })))
        {
            return Err(invalid("invalid motion dependency"));
        }
    }
    Ok(())
}

#[derive(TypePath)]
pub(super) struct MotionLoader {
    decoding: Semaphore,
    resident: Arc<AtomicUsize>,
}
impl Default for MotionLoader {
    fn default() -> Self {
        Self {
            decoding: Semaphore::new(DECODING),
            resident: Default::default(),
        }
    }
}
/// The resident bytes of one kept set, returned when its last clone drops.
struct Charge(Arc<AtomicUsize>, usize);
impl Drop for Charge {
    fn drop(&mut self) {
        self.0.fetch_sub(self.1, Ordering::Relaxed);
    }
}
/// Request with `AssetServer::load::<MotionSet>` on the raw motion GLB path.
/// Drop the handle to cancel a pending load or release a completed one.
/// A set is up to 512 KiB on disk and 2 MiB in decoded samples. Each asset server reads
/// and decodes six at once and later requests wait. Kept sets share 15 MiB, charged as
/// file plus sample bytes: a load over it fails until handles are released, and a hot
/// reload needs room for both versions or keeps the old one.
#[derive(Asset, TypePath, Clone)]
pub struct MotionSet {
    /// Resolved record from this file's owning pack.
    pub record: Arc<GameMotionSet>,
    /// Shared samples validated by the same evaluator as base animations.
    pub rig: Arc<ashfox_pose::Rig>,
    scenes: Arc<HashMap<PathBuf, Option<AssetKey>>>,
    _charge: Arc<Charge>,
}
impl MotionSet {
    /// Raw motions and normalized scenes use separate sources with the same pack paths.
    pub fn accepts_scene(&self, path: &Path) -> bool {
        self.scenes
            .get(path)
            .and_then(Option::as_ref)
            .is_some_and(|id| self.record.models.iter().any(|m| m == id.as_str()))
    }
}

/// Read a lazy pack file to its declared length, probe for excess and verify before decoding.
pub async fn read_verified(
    reader: &mut dyn Reader,
    length: u64,
    digest: &str,
) -> std::io::Result<Vec<u8>> {
    if length > ashfox_spatial::glb::MAX_INPUT_BYTES as u64 {
        return Err(std::io::Error::other("GLB input limit"));
    }
    let mut bytes = vec![0; length as usize];
    reader.read_exact(&mut bytes).await?;
    if reader.read(&mut [0]).await? != 0 || sha256_hex(&bytes) != digest {
        return Err(std::io::Error::other("pack file integrity"));
    }
    Ok(bytes)
}

impl AssetLoader for MotionLoader {
    type Asset = MotionSet;
    type Settings = ();
    type Error = AshfoxManifestError;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        context: &mut LoadContext<'_>,
    ) -> Result<MotionSet, Self::Error> {
        let _slot = self.decoding.acquire().await;
        let path = context.path().clone_owned();
        let owner = path
            .parent()
            .and_then(|p| p.parent())
            .ok_or_else(|| invalid("missing motion root"))?
            .resolve_str("manifest.json")
            .map_err(|e| invalid(e.to_string()))?;
        let bytes = context
            .read_asset_bytes(owner.clone_owned())
            .await
            .map_err(|e| invalid(e.to_string()))?;
        let pack = parse_game_manifest(&bytes, &owner)?;
        let mut scenes = HashMap::new();
        for entry in &pack.assets {
            if let GameAssetEntry::Model { id, model, .. } = entry
                && let Some(path) = pack.file(entry, model)
            {
                scenes
                    .entry(path.path().to_owned())
                    .and_modify(|id| *id = None)
                    .or_insert_with(|| Some(id.clone()));
            }
        }
        let record = pack
            .motions
            .into_iter()
            .find(|m| {
                resolve_manifest_relative(&owner, &m.file.path)
                    .as_ref()
                    .ok()
                    == Some(&path)
            })
            .ok_or_else(|| invalid("unknown motion file"))?;
        let bytes = read_verified(reader, record.file.byte_length, &record.file.sha256).await?;
        let rig = ashfox_pose::read_motion(&bytes).map_err(invalid)?;
        let dependency = |name: &str, prefixes: &[&str]| {
            let mut matches = pack.assets.iter().map(|a| a.id().as_str()).filter(|id| {
                *id == name
                    || prefixes
                        .iter()
                        .any(|prefix| id.strip_prefix(prefix) == Some(name))
            });
            let id = matches
                .next()
                .ok_or_else(|| invalid("missing motion dependency"))?;
            if matches.next().is_some() {
                return Err(invalid("ambiguous motion dependency"));
            }
            Ok(id)
        };
        let mut rows = record.clips.iter();
        let mut sounds = HashSet::new();
        let mut effects = HashSet::new();
        for c in &rig.clips {
            for name in &c.actions {
                if !rows.next().is_some_and(|r| {
                    r.name == *name && r.clip_id == c.name && r.duration_seconds == c.duration
                }) {
                    return Err(invalid("motion metadata mismatch"));
                }
            }
            for cue in c.extras["ashfoxCues"].as_array().into_iter().flatten() {
                let name = cue["name"].as_str().ok_or_else(|| invalid("motion cue"))?;
                match cue["kind"].as_str() {
                    Some("sound") => {
                        sounds.insert(dependency(
                            name,
                            if name.contains('.') {
                                &[]
                            } else {
                                &["sfx.", "sound."]
                            },
                        )?);
                    }
                    Some("vfx") => {
                        effects.insert(dependency(name, &["vfx."])?);
                    }
                    Some("event") => {}
                    _ => return Err(invalid("motion cue kind")),
                }
            }
        }
        if rows.next().is_some()
            || sounds != record.sounds.iter().map(String::as_str).collect()
            || effects != record.effects.iter().map(String::as_str).collect()
        {
            return Err(invalid("motion dependency mismatch"));
        }
        let cost = record.file.byte_length as usize + rig.sample_bytes();
        self.resident
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |held| {
                Some(held + cost).filter(|total| *total <= RESIDENT_BYTES)
            })
            .map_err(|_| invalid("resident motion budget exhausted"))?;
        Ok(MotionSet {
            scenes: Arc::new(scenes),
            record: Arc::new(record),
            rig: Arc::new(rig),
            _charge: Arc::new(Charge(self.resident.clone(), cost)),
        })
    }
}
