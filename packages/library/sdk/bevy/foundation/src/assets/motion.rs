//! Mesh-free motion assets. Bevy owns the request, cancellation and last-handle release.
use super::game::{GameAssetEntry, GameFileRecord, GameModelClip, parse_game_manifest};
use super::{AshfoxManifestError, invalid, resolve_manifest_relative, sha256_hex};
use crate::AssetKey;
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
pub(super) fn validate(
    sets: &[GameMotionSet],
    assets: &[GameAssetEntry],
    owner: &AssetPath<'_>,
    shared: &[GameFileRecord],
) -> Result<(), AshfoxManifestError> {
    let by_id: HashMap<_, _> = assets.iter().map(|a| (a.id().as_str(), a)).collect();
    let mut paths: HashSet<_> = assets
        .iter()
        .flat_map(GameAssetEntry::files)
        .chain(shared)
        .map(|f| f.path.to_lowercase())
        .collect();
    for m in sets {
        let file = &m.file;
        if !m.id.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || m.id.len() > 64
            || !m
                .id
                .bytes()
                .all(|b| b == b'_' || b.is_ascii_lowercase() || b.is_ascii_digit())
            || file.path != format!("motions/{}.glb", m.id)
            || !paths.insert(file.path.clone())
            || !(1..=512 * 1024).contains(&file.byte_length)
            || file.sha256.len() != 64
            || !file
                .sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || m.models.is_empty()
            || m.clips.is_empty()
            || m.clips
                .iter()
                .any(|c| c.name.is_empty() || c.clip_id.is_empty() || c.duration_seconds < 0.)
            || m.clips
                .iter()
                .map(|c| &c.name)
                .collect::<HashSet<_>>()
                .len()
                != m.clips.len()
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

#[derive(Default, TypePath)]
pub(super) struct MotionLoader(Arc<AtomicUsize>);
struct Permit(Arc<AtomicUsize>);
impl Drop for Permit {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}
/// Request with `AssetServer::load::<MotionSet>` on the raw motion GLB path.
/// Drop the handle to cancel a pending load or release a completed one.
/// Each asset server admits six pending or resident sets, up to 512 KiB each on disk
/// and 2 MiB each in decoded samples. Hot reload reserves a new slot while staging.
#[derive(Asset, TypePath, Clone)]
pub struct MotionSet {
    /// Resolved record from this file's owning pack.
    pub record: Arc<GameMotionSet>,
    /// Shared samples validated by the same evaluator as base animations.
    pub rig: Arc<ashfox_pose::Rig>,
    scenes: Arc<HashMap<PathBuf, Option<AssetKey>>>,
    _permit: Arc<Permit>,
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
        self.0
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < 6).then_some(n + 1)
            })
            .map_err(|_| invalid("motion loading capacity"))?;
        let permit = Permit(self.0.clone());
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
        Ok(MotionSet {
            scenes: Arc::new(scenes),
            record: Arc::new(record),
            rig: Arc::new(rig),
            _permit: Arc::new(permit),
        })
    }
}
