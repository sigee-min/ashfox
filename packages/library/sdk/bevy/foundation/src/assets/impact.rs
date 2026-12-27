//! Lazy native projection of the shared impact contract.
use super::{AshfoxGameManifest, GameAssetEntry, parse_game_manifest};
use crate::assets::{AshfoxManifestError, invalid, resolve_manifest_relative, sha256_hex};
use bevy::asset::{Asset, AssetLoader, LoadContext, io::Reader};
use bevy::reflect::TypePath;
use serde::{Deserialize, Deserializer};
use std::collections::{BTreeMap, BTreeSet};

type Result<T> = std::result::Result<T, AshfoxManifestError>;
const SAFE: u64 = (1 << 53) - 1;

fn nullable<'de, T: Deserialize<'de>, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

/// Validated response matrix. Load by manifest path on demand.
#[derive(Asset, TypePath, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ImpactMatrix {
    /// Maximum voices by mixer category.
    pub budgets: BTreeMap<Category, u64>,
    /// One row per weapon and surface.
    pub bindings: Vec<Binding>,
    /// Policy for sound-bearing foot contacts.
    #[serde(default, deserialize_with = "super::sprite::present")]
    pub footsteps: Option<Footsteps>,
}
/// Posed contact selection from the game pack.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Footsteps {
    /// Action key in this matrix.
    pub action: String,
    /// Surface key for submerged support.
    pub water: String,
    /// Sole tolerance in metres.
    pub reach: f64,
    /// Linear strength.
    pub intensity: f64,
    /// Variation sequence.
    pub seed: u32,
    /// Inclusive load allowance in fixed ticks.
    pub slack: u64,
}
/// Mixer category.
#[derive(Debug, Deserialize, Ord, PartialOrd, Eq, PartialEq, Clone, Copy)]
pub enum Category {
    /// General effects.
    #[serde(rename = "SFX")]
    Sfx,
    /// Contact transients.
    Impact,
    /// Movement.
    Foley,
    /// Interface.
    #[serde(rename = "UI")]
    Ui,
    /// Environment.
    Ambience,
}
/// One authored pairing.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Binding {
    /// Host weapon key.
    pub weapon: String,
    /// Host material key.
    pub surface: String,
    /// Increasing speed knots.
    pub bands: Vec<Band>,
}
/// Response at one speed.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Band {
    /// Metres per second.
    pub speed: f64,
    /// Explicit silence or ordered voices.
    #[serde(deserialize_with = "nullable")]
    pub sounds: Option<Vec<Layer>>,
    /// Catalog VFX key.
    #[serde(deserialize_with = "nullable")]
    pub effect: Option<String>,
    /// Light pulse.
    #[serde(deserialize_with = "nullable")]
    pub flash: Option<Flash>,
    /// Host pause.
    pub hitstop_ticks: u64,
    /// Camera impulse.
    #[serde(deserialize_with = "nullable")]
    pub shake: Option<Shake>,
}
/// One voice.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Layer {
    /// Catalog sound key.
    pub sound: String,
    /// Explicit pick, otherwise use the seeded bag.
    #[serde(default, deserialize_with = "super::sprite::present")]
    pub variant: Option<String>,
    /// Mixer bus.
    pub category: Category,
    /// Linear amplitude.
    pub gain: f64,
    /// Pitch offset.
    pub cents: f64,
    /// Minimum interval per emitter.
    pub cooldown_ticks: u64,
    /// Voice admission priority.
    pub priority: u64,
    /// Per-emitter voice limit.
    pub concurrency: u64,
}
/// Point light pulse.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Flash {
    /// Linear RGB.
    pub color: [f64; 3],
    /// Luminous flux.
    pub lumens: f64,
    /// Duration.
    pub ticks: u64,
}
/// Camera impulse.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shake {
    /// Peak amplitude.
    pub amplitude: f64,
    /// Duration.
    pub ticks: u64,
}
impl AshfoxGameManifest {
    /// Verify bytes and references without opening sound or effect files.
    pub fn read_impacts(&self, bytes: &[u8]) -> Result<ImpactMatrix> {
        let file = self
            .impacts
            .as_ref()
            .ok_or_else(|| invalid("missing impacts"))?;
        if file.byte_length != bytes.len() as u64 || file.sha256 != sha256_hex(bytes) {
            return Err(invalid("impact integrity mismatch"));
        }
        let matrix: ImpactMatrix = serde_json::from_slice(bytes)?;
        if matrix.bindings.is_empty()
            || matrix.budgets.iter().any(|(bus, v)| {
                let limit = match bus {
                    Category::Sfx | Category::Impact => 24,
                    Category::Foley => 12,
                    Category::Ui => 8,
                    Category::Ambience => 48,
                };
                !(1..=limit).contains(v)
            })
        {
            return Err(invalid("invalid impact matrix"));
        }
        let assets: BTreeMap<_, _> = self.assets.iter().map(|a| (a.id().as_str(), a)).collect();
        let mut seen = BTreeSet::new();
        for row in &matrix.bindings {
            if row.weapon.is_empty()
                || row.surface.is_empty()
                || row.bands.is_empty()
                || !seen.insert((&row.weapon, &row.surface))
            {
                return Err(invalid("duplicate or empty impact row"));
            }
            let mut prev: Option<&Band> = None;
            for band in &row.bands {
                if band.speed < 0.
                    || prev.is_some_and(|b| b.speed >= band.speed)
                    || band.hitstop_ticks > SAFE
                    || band.sounds.as_ref().is_some_and(Vec::is_empty)
                    || band.effect.as_ref().is_some_and(|id| {
                        !matches!(assets.get(id.as_str()), Some(GameAssetEntry::Vfx { .. }))
                    })
                    || band.flash.as_ref().is_some_and(|f| {
                        f.lumens <= 0.
                            || f.color.iter().any(|c| *c < 0.)
                            || !(1..=SAFE).contains(&f.ticks)
                    })
                    || band
                        .shake
                        .as_ref()
                        .is_some_and(|s| s.amplitude < 0. || !(1..=SAFE).contains(&s.ticks))
                {
                    return Err(invalid("invalid impact band"));
                }
                let mut counts = BTreeMap::new();
                for layer in prev
                    .and_then(|b| b.sounds.as_ref())
                    .into_iter()
                    .chain(&band.sounds)
                    .flatten()
                {
                    let Some(GameAssetEntry::Sound { variants, .. }) =
                        assets.get(layer.sound.as_str())
                    else {
                        return Err(invalid("missing impact sound"));
                    };
                    let count = counts.entry(layer.category).or_insert(0u64);
                    *count += 1;
                    if layer.gain < 0.
                        || layer.priority > SAFE
                        || layer.cooldown_ticks > SAFE
                        || layer.concurrency == 0
                        || layer.concurrency.max(*count)
                            > *matrix.budgets.get(&layer.category).unwrap_or(&0)
                        || layer
                            .variant
                            .as_ref()
                            .is_some_and(|id| !variants.iter().any(|v| v["id"] == *id))
                    {
                        return Err(invalid("invalid impact layer"));
                    }
                }
                prev = Some(band);
            }
        }
        if matrix.footsteps.as_ref().is_some_and(|p| {
            p.reach <= 0.
                || !(0. ..=1.).contains(&p.intensity)
                || p.slack > SAFE
                || !seen.contains(&(&p.action, &p.water))
        }) {
            return Err(invalid("invalid footsteps or missing water response"));
        }
        Ok(matrix)
    }
}
/// Bevy tracks the sidecar as a dependency of the requested matrix only.
#[derive(Default, TypePath)]
pub struct ImpactMatrixLoader;
impl AssetLoader for ImpactMatrixLoader {
    type Asset = ImpactMatrix;
    type Settings = ();
    type Error = AshfoxManifestError;
    async fn load(
        &self,
        reader: &mut dyn Reader,
        _: &(),
        context: &mut LoadContext<'_>,
    ) -> Result<ImpactMatrix> {
        let mut bytes = Vec::new();
        reader.read_to_end(&mut bytes).await?;
        let path = context.path().clone_owned();
        let game = parse_game_manifest(&bytes, &path)?;
        let file = game
            .impacts
            .as_ref()
            .ok_or_else(|| invalid("missing impacts"))?;
        let at = resolve_manifest_relative(&path, &file.path)?;
        let bytes = context
            .read_asset_bytes(at)
            .await
            .map_err(|e| invalid(e.to_string()))?;
        game.read_impacts(&bytes)
    }
    fn extensions(&self) -> &[&str] {
        &[]
    }
}
